import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { parseKeysFromFile } from '../../lib/key-parser.js';
import { getProvider } from '../../providers/index.js';
import { isBuiltinDiscoveryEligible } from '../../services/builtin-model-discovery.js';
import { runSpeech, runTranscription } from '../../services/media.js';
import { inferPoolForPlatform } from '../../services/provider-quota.js';
import { clearAllCooldowns } from '../../services/ratelimit.js';

function wav(rate = 16000, channels = 1) {
  const dataBytes = rate * channels * 2 / 10, out = Buffer.alloc(44 + dataBytes);
  out.write('RIFF'); out.writeUInt32LE(out.length - 8, 4); out.write('WAVEfmt ', 8); out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20); out.writeUInt16LE(channels, 22); out.writeUInt32LE(rate, 24); out.writeUInt32LE(rate * channels * 2, 28);
  out.writeUInt16LE(channels * 2, 32); out.writeUInt16LE(16, 34); out.write('data', 36); out.writeUInt32LE(dataBytes, 40);
  return out;
}

const balance = (remaining = 100, plan = '') => Response.json({
  remaining_credits: remaining, allocated_credits: 20000, billing_period: '12-2026', plan_name: plan,
});
const input = { file: wav(), filename: 'clip.wav', language: 'en', responseFormat: 'json' };
const word = '{"type":"text","text":"Hello"}\n{"type":"end_text"}\n';
const final = '{"type":"end_of_stream"}\n';

beforeEach(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  clearAllCooldowns(Number.MAX_SAFE_INTEGER);
  const k = encrypt('example');
  getDb().prepare("INSERT INTO api_keys (platform,label,encrypted_key,iv,auth_tag,status,enabled) VALUES ('gradium','test',?,?,?,'healthy',1)")
    .run(k.encrypted, k.iv, k.authTag);
});
afterEach(() => { vi.restoreAllMocks(); getDb().close(); });
function seed(model: string, modality: string) {
  getDb().prepare("INSERT INTO media_models (platform,model_id,display_name,modality,priority,enabled) VALUES ('gradium',?,?,?,1,1)")
    .run(model, model, modality);
}

describe('Gradium voice adapter', () => {
  it('keeps catalog-only speech out of chat and validates without generation', async () => {
    const provider = getProvider('gradium')!;
    expect(provider.supportsChat).toBe(false);
    expect(isBuiltinDiscoveryEligible(getDb(), 'gradium')).toBe(false);
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM media_models WHERE platform='gradium'").get()).toEqual({ n: 0 });
    for (const id of ['gradium-tts', 'gradium-stt']) expect(inferPoolForPlatform('gradium', id)).toBe('gradium::monthly-credit');
    expect(parseKeysFromFile('GRADIUM_API_KEY=gsk_1234567890abcdefghijklmnop', '.env').keys[0].platform).toBe('gradium');
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValueOnce(balance(0)).mockResolvedValueOnce(balance(100, 'Pro'));
    expect(await provider.validateKey('example')).toBe(true);
    expect(await provider.validateKey('example')).toBe(false);
    for (const [url, opts] of fetch.mock.calls) {
      expect(url).toBe('https://api.gradium.ai/api/usages/credits');
      expect(opts).toMatchObject({ headers: { 'x-api-key': 'example' }, redirect: 'error' });
    }
  });

  it('returns actual 48k mono WAV using a stock voice', async () => {
    seed('gradium-tts', 'audio');
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValueOnce(balance()).mockResolvedValueOnce(new Response(wav(48000)));
    const result = await runSpeech('gradium-tts', { input: 'Hello', voice: 'alloy', format: 'wav' });
    expect(result.audio.equals(wav(48000))).toBe(true);
    expect(result.contentType).toBe('audio/wav');
    expect(fetch.mock.calls[1][0]).toBe('https://api.gradium.ai/api/speech/tts');
    const opts = fetch.mock.calls[1][1]!;
    expect(opts.redirect).toBe('error');
    expect(JSON.parse(String(opts.body))).toMatchObject({ text: 'Hello', only_audio: true, model_name: 'default', output_format: 'wav' });
  });

  it('rejects paid, unverified or insufficient balances before synthesis', async () => {
    seed('gradium-tts', 'audio');
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValueOnce(balance(100, 'paid'))
      .mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(balance(2));
    const speech = () => runSpeech('gradium-tts', { input: 'Hello' });
    // The router masks upstream plan/credential failures as 502, not a
    // rejection of the caller's unified API key.
    for (const status of [502, 502, 429]) await expect(speech()).rejects.toMatchObject({ status });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls.every(([url]) => String(url).endsWith('/credits'))).toBe(true);
  });

  it('rejects unrecognized audio and honors provider backoff without leaking bodies', async () => {
    seed('gradium-tts', 'audio');
    vi.spyOn(global, 'fetch').mockResolvedValueOnce(balance()).mockResolvedValueOnce(new Response('RIFF'))
      .mockResolvedValueOnce(balance()).mockResolvedValueOnce(new Response('SENSITIVE', { status: 429, headers: { 'Retry-After': '8' } }));
    await expect(runSpeech('gradium-tts', { input: 'Hello' })).rejects.toMatchObject({ status: 502 });
    await expect(runSpeech('gradium-tts', { input: 'Hello' })).rejects.toMatchObject({
      status: 429, retryAfterMs: 8000, message: expect.not.stringContaining('SENSITIVE'),
    });
  });

  it('posts raw WAV and reads the complete transcript, not the word boundaries', async () => {
    seed('gradium-stt', 'transcription');
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValueOnce(balance()).mockResolvedValueOnce(
      new Response(word + '{"type":"text","text":"world"}\n' + final));
    await expect(runTranscription('gradium-stt', input)).resolves.toMatchObject({ text: 'Hello world', duration: 0.1 });
    const [url, opts] = fetch.mock.calls[1];
    expect(new URL(String(url)).searchParams.get('json_config')).toBe('{"language":"en"}');
    expect(opts).toMatchObject({ redirect: 'error', headers: { 'Content-Type': 'audio/wav', 'x-api-key': 'example' } });
    expect(Buffer.from(opts!.body as Uint8Array).equals(input.file)).toBe(true);
  });

  it.each([word, final, word + 'bad', word + '{"type":"error"}\n' + final, word + final + word])('rejects incomplete or erroneous STT frames: %s', async data => {
    seed('gradium-stt', 'transcription');
    vi.spyOn(global, 'fetch').mockResolvedValueOnce(balance()).mockResolvedValueOnce(new Response(data));
    await expect(runTranscription('gradium-stt', input)).rejects.toMatchObject({ status: 502 });
  });

  it('rejects invalid media before connecting', async () => {
    seed('gradium-stt', 'transcription');
    seed('gradium-tts', 'audio');
    const fetch = vi.spyOn(global, 'fetch');
    await expect(runTranscription('gradium-stt', { ...input, file: Buffer.from('not WAV') })).rejects.toMatchObject({ status: 400 });
    await expect(runSpeech('gradium-tts', { input: 'Hello', format: 'mp3' })).rejects.toMatchObject({ status: 400 });
    expect(fetch).not.toHaveBeenCalled();
  });
});
