import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { specialistKeyError } from '../../providers/cloudinary-nyckel.js';
import { decisionsAvailable, runDecision } from '../../services/decision.js';
import { runImageGeneration } from '../../services/media.js';
import { clearAllCooldowns } from '../../services/ratelimit.js';

const moderation = 'omni-moderation-2024-09-26';
const question = { type: 'choice' as const, instructions: 'Moderate text', criteria: { flagged: null, unflagged: null } };
const request = { state: 'A green leaf', questions: { check: question } };
const image = () => runImageGeneration('toshiv-v1', { prompt: 'A green leaf', size: '256x256' }, undefined, 'b64_json', true);
const usage = () => Response.json({ plan: 'starter', credits_remaining: 2 });
const job = (url: string) => Response.json({ status: 'succeeded', model: 'toshiv-v1', credits_used: 1, url });

beforeEach(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  clearAllCooldowns(Number.MAX_SAFE_INTEGER);
  const db = getDb();
  db.prepare('UPDATE media_models SET enabled=0').run();
  for (const [platform, id, type] of [['toshiv', 'toshiv-v1', 'image'], ['electronhub', moderation, 'decision']]) {
    const e = encrypt('tsk_' + 'a'.repeat(32));
    db.prepare("INSERT INTO api_keys (platform,label,encrypted_key,iv,auth_tag,status,enabled) VALUES (?,'test',?,?,?,'healthy',1)")
      .run(platform, e.encrypted, e.iv, e.authTag);
    db.prepare('INSERT INTO media_models (platform,model_id,display_name,modality,priority,enabled) VALUES (?,?,?,?,1,1)')
      .run(platform, id, id, type);
  }
});
afterEach(() => { vi.restoreAllMocks(); getDb().close(); });

it('never selects Toshiv by default or on behalf of a shared client', async () => {
  const fetch = vi.spyOn(global, 'fetch');
  expect(specialistKeyError('toshiv', 'sk_other')).toBeTruthy();
  expect(specialistKeyError('toshiv', 'tsk_' + 'a'.repeat(32))).toBeNull();
  await expect(runImageGeneration('auto', { prompt: 'leaf' }, undefined, undefined, true)).rejects.toThrow();
  await expect(runImageGeneration('toshiv-v1', { prompt: 'leaf' })).rejects.toMatchObject({ status: 403 });
  expect(fetch).not.toHaveBeenCalled();
});
it('does not spend paid credit', async () => {
  const fetch = vi.spyOn(global, 'fetch').mockResolvedValueOnce(Response.json({ plan: 'pro', credits_remaining: 7 }));
  await expect(image()).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(1);
});
it('rejects unexpected asset hosts', async () => {
  const fetch = vi.spyOn(global, 'fetch').mockResolvedValueOnce(usage()).mockResolvedValueOnce(job('https://example.org/a.jpg'));
  await expect(image()).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(2);
});
it('decodes an image without forwarding the credential or the signed URL', async () => {
  const sharp = (await import('sharp')).default;
  const bytes = await sharp({ create: { width: 256, height: 256, channels: 3, background: 'blue' } }).jpeg().toBuffer();
  const fetch = vi.spyOn(global, 'fetch').mockResolvedValueOnce(usage())
    .mockResolvedValueOnce(job('https://test.supabase.co/storage/v1/object/sign/generations/a.jpg?token=private'))
    .mockResolvedValueOnce(new Response(new Uint8Array(bytes)));
  const result = await image();
  expect(result.images).toEqual([{ b64_json: bytes.toString('base64') }]);
  const init = fetch.mock.calls[2][1];
  expect(init?.redirect).toBe('error');
  expect(new Headers(init?.headers).has('authorization')).toBe(false);
});
it('excludes moderation from generic decisions and rejects arbitrary questions', async () => {
  const fetch = vi.spyOn(global, 'fetch');
  expect(decisionsAvailable()).toBe(false);
  await expect(runDecision(request)).rejects.toThrow();
  await expect(runDecision({ ...request, questions: { check: { ...question, instructions: 'Sentiment' } } }, { model: moderation })).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});
it.each([true, false])('maps the moderation flag %s to the explicit text choice', async flagged => {
  const fetch = vi.spyOn(global, 'fetch').mockResolvedValueOnce(Response.json({ model: moderation, results: [{ flagged }] }));
  const r = await runDecision(request, { model: moderation });
  expect(r.answers.check).toMatchObject({ choice: flagged ? 'flagged' : 'unflagged' });
  expect(fetch.mock.calls[0][0]).toBe('https://api.electronhub.ai/v1/moderations');
});
it('rejects a substituted moderation result', async () => {
  vi.spyOn(global, 'fetch').mockResolvedValueOnce(Response.json({ model: 'other', results: [{ flagged: false }] }));
  await expect(runDecision(request, { model: moderation })).rejects.toThrow();
});
