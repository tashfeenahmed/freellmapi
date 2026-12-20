import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getProvider } from '../../providers/index.js';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { clearAllCooldowns } from '../../services/ratelimit.js';
import { runSpeech, runTranscription } from '../../services/media.js';

const provider = getProvider('60db');
const messages = [{ role: 'user' as const, content: 'Hello' }];
const plan = (slug = 'free', remaining = 20) => Response.json({
  data: { plan: { slug, next_payment_usd: null }, credits: { remaining_credits: remaining } },
});

afterEach(() => vi.restoreAllMocks());

describe('60db chat', () => {
  it('only validates a Free workspace, without consuming credits', async () => {
    const f = vi.spyOn(global, 'fetch').mockResolvedValueOnce(plan('free', 0)).mockResolvedValueOnce(plan('pro'));
    expect(await provider.validateKey('test')).toBe(true);
    expect(await provider.validateKey('test')).toBe(false);
    expect(f.mock.calls.every(([url]) => url === 'https://api.60db.ai/billing/current-plan')).toBe(true);
  });

  it('never sends prompts for paid or empty plans, or non-chat routes', async () => {
    const f = vi.spyOn(global, 'fetch').mockResolvedValueOnce(plan('pro')).mockResolvedValueOnce(plan('free', 0));
    await expect(provider.chatCompletion('test', messages, 'Garuda')).rejects.toMatchObject({ status: 400 });
    await expect(provider.chatCompletion('test', messages, 'vyas')).rejects.toMatchObject({ status: 403 });
    await expect(provider.chatCompletion('test', messages, 'vyas')).rejects.toMatchObject({ status: 429 });
    expect(f).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])('normalizes only completed Vyas streams: done=%s', async done => {
    const frame = { id: 'id', model: 'vyas', choices: [{ index: 0, delta: { content: 'Hello' } }] };
    const sse = 'data: ' + JSON.stringify(frame) + '\n\ndata: {"type":"done"}\n\n' + (done ? 'data: [DONE]\n\n' : '');
    vi.spyOn(global, 'fetch').mockResolvedValueOnce(plan()).mockResolvedValueOnce(new Response(sse));
    const collect = async () => {
      const out = [];
      for await (const chunk of provider.streamChatCompletion('test', messages, 'vyas')) out.push(chunk);
      return out;
    };
    if (done) expect((await collect()).at(-1)?.choices[0].finish_reason).toBe('stop');
    else await expect(collect()).rejects.toThrow();
  });
});

describe('60db speech', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    clearAllCooldowns(Number.MAX_SAFE_INTEGER);
    const k = encrypt('test');
    getDb().prepare("INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled) VALUES ('60db','test',?,?,?,'healthy',1)").run(k.encrypted, k.iv, k.authTag);
  });
  afterEach(() => getDb().close());
  function seed(model: string, type: string) {
    getDb().prepare("INSERT INTO media_models (platform, model_id, display_name, modality, priority, enabled) VALUES ('60db',?,?,?,1,1)").run(model, model, type);
  }

  it.each(['Fast', 'Quality'])('selects a stock voice from the requested %s tier', async tier => {
    const model = '60db ' + tier;
    seed(model, 'audio');
    const audio = Buffer.alloc(96);
    audio.write('RIFF'); audio.writeUInt32LE(audio.length - 8, 4); audio.write('WAVE', 8);
    const f = vi.spyOn(global, 'fetch').mockResolvedValueOnce(plan())
      .mockResolvedValueOnce(Response.json({ data: [
        { voice_id: 'clone', labels: { language: 'en' }, model, is_cloned: true },
        { voice_id: 'stock', labels: { language: 'en' }, model },
      ] }))
      .mockResolvedValueOnce(Response.json({ success: true, audio_base64: audio.toString('base64') }));
    expect(await runSpeech(model, { input: 'Hi', voice: 'alloy', format: 'wav' })).toMatchObject({ audio, contentType: 'audio/wav' });
    expect(f.mock.calls[1][0]).toBe('https://api.60db.ai/voices?model=' + tier.toLowerCase());
    expect(JSON.parse(String(f.mock.calls[2][1]?.body)).voice_id).toBe('stock');
    expect(f.mock.calls.every(([, init]) => init?.redirect === 'error')).toBe(true);
  });

  it('uses the Garuda file endpoint and does not send the catalog name as a native selector', async () => {
    seed('Garuda', 'transcription');
    const f = vi.spyOn(global, 'fetch').mockResolvedValueOnce(plan())
      .mockResolvedValueOnce(Response.json({ text: 'Hello', duration_sec: 1.5, language: 'en' }));
    expect(await runTranscription('Garuda', { filename: 'audio.wav', file: Buffer.from('wav'), responseFormat: 'json' }))
      .toMatchObject({ text: 'Hello', language: 'en', duration: 1.5 });
    const [url, init] = f.mock.calls[1];
    expect(url).toBe('https://api.60db.ai/stt');
    const form = init?.body as FormData;
    expect(form.has('file')).toBe(true);
    expect(form.has('model')).toBe(false);
  });
});
