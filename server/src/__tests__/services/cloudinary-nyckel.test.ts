import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { specialistKeyError } from '../../providers/cloudinary-nyckel.js';
import { decisionsAvailable, runDecision } from '../../services/decision.js';
import { runImageGeneration } from '../../services/media.js';
import { reserveMonthlyCalls } from '../../services/specialist-allowance.js';
import { clearAllCooldowns } from '../../services/ratelimit.js';

const sentiment = 'text-sentiment-analyzer';
const request = {
  state: 'This is fantastic!',
  questions: { sentiment: { type: 'choice' as const, instructions: 'Classify sentiment', criteria: { positive: null, negative: null, neutral: null } } },
};
function seed(platform: string, model: string, key: string, modality: string) {
  const enc = encrypt(key);
  getDb().prepare("INSERT INTO api_keys (platform,label,encrypted_key,iv,auth_tag,status,enabled) VALUES (?,'test',?,?,?,'healthy',1)").run(platform, enc.encrypted, enc.iv, enc.authTag);
  getDb().prepare("INSERT INTO media_models (platform,model_id,display_name,modality,priority,enabled,quota_label) VALUES (?,?,?,?,1,1,'shared allowance')").run(platform, model, model, modality);
}
beforeEach(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  clearAllCooldowns(Number.MAX_SAFE_INTEGER);
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); getDb().close(); });

describe('Cloudinary Image Generation', () => {
  const model = 'flux-2-klein-9b';
  const key = 'cloudinary://12345:unit-credential@demo';
  const path = 'https://upload-us-east-1.cloudinary.com/v2/demo/uploads/example/stream';
  const asset = (id = model, secure_url = path) => Response.json({
    data: { assets: [{ model: { id }, storage: { storage_type: 'temporary', secure_url } }] },
  });

  it.each(['flux-2-klein-9b', 'flux-2-flash', 'gpt-image-2.6-flare', 'recraft-v4.1-utility'])('pins %s and fetches without authorization', async id => {
    seed('cloudinary', id, key, 'image');
    const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValueOnce(asset(id)).mockResolvedValueOnce(new Response(Buffer.from(pixel, 'base64')));
    const result = await runImageGeneration(id, { prompt: 'A cup' }, undefined, 'b64_json');
    expect(result.images).toEqual([{ b64_json: pixel }]);
    expect(fetch.mock.calls[0][0]).toBe('https://api.cloudinary.com/v2/generate/demo/text_to_image');
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({ prompt: 'A cup', model: { id }, target: { target_type: 'temporary' } });
    expect(fetch.mock.calls[1][0]).toBe(path);
    expect(new Headers(fetch.mock.calls[1][1]?.headers).has('authorization')).toBe(false);
    expect(fetch.mock.calls[1][1]?.redirect).toBe('error');
  });

  it.each([[model, 'https://upload-us.cloudinary.com.evil.example/v2/a/uploads/b/stream'], ['different', path]])('rejects substitutions and untrusted downloads', async (id, location) => {
    seed('cloudinary', model, key, 'image');
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValueOnce(asset(id, location));
    await expect(runImageGeneration(model, { prompt: 'A cup' })).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('refuses arbitrary models and invalid credentials', async () => {
    expect(specialistKeyError('cloudinary', key + '/redirect')).toBeTruthy();
    seed('cloudinary', 'unlisted', key, 'image');
    const fetch = vi.spyOn(global, 'fetch');
    await expect(runImageGeneration('unlisted', { prompt: 'A cup' })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('Nyckel (sentiment only)', () => {
  beforeEach(() => seed('nyckel', sentiment, 'client:secret:abc123', 'decision'));
  it('never sends unrelated, automatic or extraction requests', async () => {
    const fetch = vi.spyOn(global, 'fetch');
    expect(decisionsAvailable()).toBe(false);
    expect(specialistKeyError('nyckel', 'a:b:../other')).toBeTruthy();
    await expect(runDecision(request, { model: 'auto' })).rejects.toThrow();
    await expect(runDecision({ state: 'text', fields: { name: { type: 'text' } } }, { model: sentiment })).rejects.toThrow();
    const question = request.questions.sentiment;
    for (const q of [{ ...question, instructions: 'Route this request' }, { ...question, criteria: { red: null, blue: null } }]) {
      await expect(runDecision({ state: 'test', questions: { answer: q } }, { model: sentiment })).rejects.toThrow();
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['Positive', 'Negative', 'Neutral'])('returns only the real label and confidence: %s', async labelName => {
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValueOnce(Response.json({ access_token: 'oauth' }))
      .mockResolvedValueOnce(Response.json({ labelName, confidence: 0.97 }));
    const result = await runDecision(request, { model: sentiment });
    expect(result.answers.sentiment).toEqual({ type: 'choice', choice: labelName.toLowerCase(), confidence: 0.97 });
    expect(fetch.mock.calls[0][0]).toBe('https://www.nyckel.com/connect/token');
    expect(fetch.mock.calls[1][0]).toBe('https://www.nyckel.com/v1/functions/abc123/invoke?capture=false');
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual({ data: request.state });
    expect(fetch.mock.calls[1][1]?.redirect).toBe('error');
  });

  it('rejects a response from the wrong classifier', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValueOnce(Response.json({ access_token: 'oauth' }))
      .mockResolvedValueOnce(Response.json({ labelName: 'invoice', confidence: 1 }));
    await expect(runDecision(request, { model: sentiment })).rejects.toThrow(/sentiment/);
  });
});

it('shares the local allowance by account and resets on a new UTC month', () => {
  vi.useFakeTimers().setSystemTime(new Date('2026-03-31T23:59:59Z'));
  expect(reserveMonthlyCalls('cloudinary', 'demo', 49)).toBe(true);
  expect(reserveMonthlyCalls('cloudinary', 'demo', 5)).toBe(false);
  expect(reserveMonthlyCalls('nyckel', 'demo', 100)).toBe(true);
  expect(reserveMonthlyCalls('nyckel', 'demo', 1)).toBe(false);
  vi.setSystemTime(new Date('2026-04-01T00:00:00Z'));
  expect(reserveMonthlyCalls('cloudinary', 'demo', 5)).toBe(true);
  expect(reserveMonthlyCalls('nyckel', 'demo', 1)).toBe(true);
});
