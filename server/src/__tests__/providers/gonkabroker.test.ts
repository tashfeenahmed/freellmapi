import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { parseKeysFromFile } from '../../lib/key-parser.js';
import { getProvider } from '../../providers/index.js';
import { applyCatalog } from '../../services/catalog-sync.js';
import { runEmbeddings } from '../../services/embeddings.js';
import { inferPoolForPlatform } from '../../services/provider-quota.js';
import { getProviderMinuteRequestCap } from '../../services/ratelimit.js';

const provider = getProvider('gonkabroker')!;
const BGE = 'BAAI/bge-m3';
const reply = (model: string, width: number) => Response.json({ model, data: [{ index: 0, embedding: Array(width).fill(0.1) }], usage: { prompt_tokens: 3 } });
beforeEach(() => { process.env.ENCRYPTION_KEY = '0'.repeat(64); initDb(':memory:'); });
afterEach(() => { vi.restoreAllMocks(); getDb().close(); });

describe('Gonka Broker', () => {
  it('checks the key on test-auth, because the model list accepts any key', async () => {
    expect(JSON.stringify(parseKeysFromFile('GONKABROKER_API_KEY=gnk-prx-1234567890abcdef1234567890', '.env'))).toContain('"gonkabroker"');
    const f = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ settings: { maxRpm: 6 } })).mockResolvedValueOnce(Response.json({}, { status: 401 }));
    expect(await provider.validateKey('k')).toBe(true);
    expect(String(f.mock.calls[0]![0])).toBe('https://proxy.gonkabroker.com/test-auth');
    expect(await provider.validateKey('k')).not.toBe(true);
  });

  it('shares one monthly pool and one per-minute limit across its models', () => {
    expect(inferPoolForPlatform('gonkabroker', 'a')).toBe(inferPoolForPlatform('gonkabroker', 'b'));
    expect(getProviderMinuteRequestCap('gonkabroker')).toBe(6);
  });

  it('turns the stated rate into a Retry-After, and leaves other 429s alone', async () => {
    const f = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ error: { message: 'Free tier rate limit (6 RPM). Top up for full speed' } }, { status: 429 }));
    const chat = () => provider.chatCompletion('k', [{ role: 'user', content: 'hi' }], 'deepseek-ai/DeepSeek-V4-Flash-0731');
    await expect(chat()).rejects.toMatchObject({ status: 429, retryAfterMs: 10_000, message: expect.stringContaining('6 RPM') });
    f.mockResolvedValueOnce(Response.json({ error: { message: 'Monthly grant used' } }, { status: 429 }));
    const err = await chat().catch(e => e);
    expect(err).toMatchObject({ status: 429, message: expect.stringContaining('Monthly grant used') });
    expect(err.retryAfterMs).toBeUndefined();
  });

  it('serves bge-m3 at its own width and refuses a substitute', async () => {
    const e = encrypt('k');
    getDb().prepare("INSERT INTO api_keys (platform,label,encrypted_key,iv,auth_tag,status,enabled) VALUES ('gonkabroker','t',?,?,?,'healthy',1)").run(e.encrypted, e.iv, e.authTag);
    applyCatalog(getDb(), { version: '2099.01.01', generatedAt: '2099-01-01T00:00:00Z', tier: 'live', models: [], quirks: [],
      embeddings: [{ family: 'bge-m3', platform: 'gonkabroker', modelId: BGE, displayName: 'BGE M3', dimensions: 1024, maxInputTokens: 8192, priority: 1, enabled: true, quotaLabel: 'x' }] });
    const f = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(reply(BGE, 1024));
    await expect(runEmbeddings(BGE, ['a'], 256)).rejects.toThrow('dimension override');
    expect(f).not.toHaveBeenCalled();
    getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
    expect((await runEmbeddings(BGE, ['a'])).dimensions).toBe(1024);
    expect(String(f.mock.calls[0]![0])).toBe('https://proxy.gonkabroker.com/v1/embeddings');
    f.mockResolvedValueOnce(reply('other', 1024));
    await expect(runEmbeddings(BGE, ['a'])).rejects.toThrow('Gonka Broker');
  });
});
