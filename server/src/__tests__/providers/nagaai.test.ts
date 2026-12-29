import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { parseKeysFromFile } from '../../lib/key-parser.js';
import { getProvider } from '../../providers/index.js';
import { runSpeech } from '../../services/media.js';
import { inferPoolForPlatform } from '../../services/provider-quota.js';
import { getProviderDailyRequestCap, getProviderMinuteRequestCap } from '../../services/ratelimit.js';

const provider = getProvider('nagaai')!;
const route = 'prime-intellect/intellect-4:free';
const messages = [{ role: 'user' as const, content: 'Hi' }];
const reply = (model: string, cost: string) => Response.json({ model, choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }], usage: { charge: { cost } } });
const mp3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(24)]);
const wav = Buffer.alloc(48); wav.write('RIFF', 0); wav.write('WAVE', 8);

beforeEach(() => { process.env.ENCRYPTION_KEY = '0'.repeat(64); initDb(':memory:'); });
afterEach(() => { vi.restoreAllMocks(); getDb().close(); });

describe('NagaAI keys and limits', () => {
  it('reads the verdict from an empty chat body, which runs no model', async () => {
    expect(JSON.stringify(parseKeysFromFile('NAGA_API_KEY=ng-1234567890abcdef1234567890', '.env'))).toContain('"nagaai"');
    const f = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({}, { status: 400 }));
    expect(await provider.validateKey('k')).toBe(true);
    expect(f.mock.calls[0]![0]).toBe('https://api.naga.ac/v1/chat/completions');
    expect(f.mock.calls[0]![1]).toMatchObject({ method: 'POST', body: '{}', redirect: 'error' });
    f.mockResolvedValueOnce(Response.json({}, { status: 401 }));
    expect(await provider.validateKey('k')).toMatchObject({ valid: false });
    f.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    await expect(provider.validateKey('k')).rejects.toThrow('inconclusive');
    expect(provider.supportsKeyPolling).toBe(false);
  });

  it('shares one daily pool and one per-minute limit across its models', () => {
    expect(inferPoolForPlatform('nagaai', 'a')).toBe(inferPoolForPlatform('nagaai', 'b'));
    expect(getProviderMinuteRequestCap('nagaai')).toBe(10);
    expect(getProviderDailyRequestCap('nagaai')).toBe(90);
  });
});

describe('NagaAI chat', () => {
  it('sends only :free models and refuses an answer with a cost', async () => {
    const f = vi.spyOn(globalThis, 'fetch');
    await expect(provider.chatCompletion('k', messages, 'prime-intellect/intellect-4')).rejects.toMatchObject({ status: 400 });
    expect(f).not.toHaveBeenCalled();
    f.mockResolvedValueOnce(reply(route, '0')).mockResolvedValueOnce(reply(route, '0.0004')).mockResolvedValueOnce(reply('prime-intellect/intellect-4', '0'));
    await expect(provider.chatCompletion('k', messages, route)).resolves.toBeTruthy();
    await expect(provider.chatCompletion('k', messages, route)).rejects.toThrow('cost');
    await expect(provider.chatCompletion('k', messages, route)).rejects.toThrow('unexpected model');
  });
});

describe('NagaAI speech', () => {
  const seed = (model: string) => {
    const e = encrypt('k');
    getDb().prepare("INSERT INTO api_keys (platform,label,encrypted_key,iv,auth_tag,status,enabled) VALUES ('nagaai','t',?,?,?,'healthy',1)").run(e.encrypted, e.iv, e.authTag);
    getDb().prepare("INSERT INTO media_models (platform,model_id,display_name,modality,priority,enabled) VALUES ('nagaai',?,?,'audio',1,1)").run(model, model);
  };
  it.each([
    ['fish-audio/s3-pro:free', 'alloy', 'default', mp3, 'audio/mpeg'],
    ['google/gemini-3.8-flash-tts:free', 'nova', 'Arlo', wav, 'audio/wav'],
    ['heygen/heygen-voice-1-turbo:free', undefined, 'gareth', wav, 'audio/wav'],
    ['heygen/heygen-voice-1-turbo:free', 'nadine', 'nadine', mp3, 'audio/mpeg'],
  ])('%s with voice %s sends %s and labels the real format', async (model, asked, sent, audio, contentType) => {
    seed(model);
    const f = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(audio, { headers: { 'content-type': 'audio/mpeg' } }));
    expect(await runSpeech(model, { input: 'Hello', voice: asked })).toMatchObject({ platform: 'nagaai', contentType });
    expect(JSON.parse(String(f.mock.calls[0]![1]?.body))).toEqual({ model, input: 'Hello', voice: sent, response_format: 'mp3' });
  });
  it('never sends a paid speech model, an unsupported format or a non-audio answer', async () => {
    seed('fish-audio/s3-pro');
    const f = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ error: 'busy' }));
    await expect(runSpeech('fish-audio/s3-pro', { input: 'Hello' })).rejects.toThrow();
    expect(f).not.toHaveBeenCalled();
    getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
    getDb().prepare("UPDATE media_models SET model_id='fish-audio/s3-pro:free' WHERE platform='nagaai'").run();
    await expect(runSpeech('fish-audio/s3-pro:free', { input: 'Hello', format: 'flac' })).rejects.toThrow();
    expect(f).not.toHaveBeenCalled();
    getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
    await expect(runSpeech('fish-audio/s3-pro:free', { input: 'Hello' })).rejects.toThrow();
    expect(f).toHaveBeenCalledTimes(1);
  });
});
