import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NexRouteProvider } from '../../providers/nexroute.js';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { getProvider } from '../../providers/index.js';
import { detectPlatform, parseKeysFromFile } from '../../lib/key-parser.js';
import { isBuiltinDiscoveryEligible } from '../../services/builtin-model-discovery.js';
import { applyCatalog } from '../../services/catalog-sync.js';
import { runEmbeddings } from '../../services/embeddings.js';
import { inferPoolForPlatform } from '../../services/provider-quota.js';
import { getProviderDailyRequestCap, getProviderDailyTokenCap } from '../../services/ratelimit.js';

const model = 'granite-4.0-h-micro';
const embeddingModel = 'bge-base-en-v1.5';
const json = (body: unknown, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });
const completion = (returned = model, content: string | null = 'OK', usage?: unknown) => ({
  id: 'test', object: 'chat.completion', created: 1, model: returned, usage,
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
});
const frame = (content: string, returned = model, finish: string | null = null) => ({
  id: 'test', object: 'chat.completion.chunk', created: 1, model: returned,
  choices: [{ index: 0, delta: { content }, finish_reason: finish }],
});
const stream = (...events: unknown[]) =>
  new Response(events.map(x => `data: ${JSON.stringify(x)}\n\n`).join('') + 'data: [DONE]\n\n');
beforeEach(() => { process.env.ENCRYPTION_KEY = '0'.repeat(64); initDb(':memory:'); });
afterEach(() => { vi.restoreAllMocks(); getDb().close(); });

describe('NexRoute free routes', () => {
  it('registers without seeding or discovery and imports named keys', () => {
    expect(getProvider('nexroute')).toBeInstanceOf(NexRouteProvider);
    expect(getDb().prepare("SELECT COUNT(*) n FROM models WHERE platform='nexroute'").get()).toEqual({ n: 0 });
    expect(isBuiltinDiscoveryEligible(getDb(), 'nexroute')).toBe(false);
    expect(detectPlatform('NEXROUTE_')).toBe('nexroute');
    expect(JSON.stringify(parseKeysFromFile('NEXROUTE_API_KEY=test-key\n', '.env'))).toContain('nexroute');
  });

  it('does not burn quota or mistake the public roster for credential validation', async () => {
    const fetch = vi.spyOn(global, 'fetch');
    const p = new NexRouteProvider();
    expect(p.supportsKeyValidation).toBe(false);
    await expect(p.validateKey('test')).rejects.toThrow('unknown');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('shares one daily pool and provider-wide caps across chat and embeddings', () => {
    expect(inferPoolForPlatform('nexroute', model)).toBe(inferPoolForPlatform('nexroute', embeddingModel));
    expect(getProviderDailyRequestCap('nexroute')).toBe(180);
    expect(getProviderDailyTokenCap('nexroute')).toBe(100_000);
  });

  it('serves the pinned free chat model in both modes', async () => {
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValueOnce(json(completion()))
      .mockResolvedValueOnce(stream(frame('O'), frame('K', model, 'stop'), { choices: [], usage: { total_tokens: 2 } }));
    const p = new NexRouteProvider();
    expect((await p.chatCompletion('unit-test', [], model, { max_tokens: 32 })).model).toBe(model);
    const chunks = [];
    for await (const chunk of p.streamChatCompletion('unit-test', [], model)) chunks.push(chunk);
    expect(chunks).toHaveLength(3);
    expect(fetch.mock.calls[0][0]).toBe('https://nexroute.run/v1/chat/completions');
    expect(fetch.mock.calls[0][1]?.redirect).toBe('error');
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({ model, max_tokens: 32 });
  });

  it.each(['gpt-oss-120b', 'bge-base-en-v1.5', '', '__proto__'])('refuses non-free chat ids before fetching: %s', async paid => {
    const fetch = vi.spyOn(global, 'fetch');
    const p = new NexRouteProvider();
    await expect(p.chatCompletion('test', [], paid)).rejects.toMatchObject({ status: 400 });
    await expect(p.streamChatCompletion('test', [], paid).next()).rejects.toMatchObject({ status: 400 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['', 'gpt-oss-20b'])('rejects a missing or substituted model identity: %s', async returned => {
    vi.spyOn(global, 'fetch').mockResolvedValueOnce(json(completion(returned)))
      .mockResolvedValueOnce(stream(frame('OK', returned, 'stop')));
    const p = new NexRouteProvider();
    await expect(p.chatCompletion('test', [], model)).rejects.toMatchObject({ status: 502 });
    await expect(p.streamChatCompletion('test', [], model).next()).rejects.toMatchObject({ status: 502 });
  });

  it('rejects empty output and a reported cost, but permits tool calls', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValueOnce(json(completion(model, ' ')))
      .mockResolvedValueOnce(json(completion(model, 'OK', { cost: 0.01 })))
      .mockResolvedValueOnce(stream(frame(' ', model, 'stop')))
      .mockResolvedValueOnce(json({ ...completion(model, null), choices: [{ message: { tool_calls: [{ id: 'tool' }] } }] }));
    const p = new NexRouteProvider();
    await expect(p.chatCompletion('test', [], model)).rejects.toMatchObject({ status: 502 });
    await expect(p.chatCompletion('test', [], model)).rejects.toMatchObject({ status: 502 });
    await expect(p.streamChatCompletion('test', [], model).next()).rejects.toMatchObject({ status: 502 });
    await expect(p.chatCompletion('test', [], model)).resolves.toMatchObject({ model });
  });

  it.each([401, 402, 429, 503])('preserves HTTP %s for normal failover without a paid retry', async status => {
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(json({ error: 'quota' }, status, { 'Retry-After': '15' }));
    await expect(new NexRouteProvider().chatCompletion('test', [], model))
      .rejects.toMatchObject({ status, retryAfterMs: 15_000 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('serves only bge-base-en-v1.5 embeddings at 768 and refuses substitutes', async () => {
    const e = encrypt('k');
    getDb().prepare("INSERT INTO api_keys (platform,label,encrypted_key,iv,auth_tag,status,enabled) VALUES ('nexroute','t',?,?,?,'healthy',1)")
      .run(e.encrypted, e.iv, e.authTag);
    applyCatalog(getDb(), { version: '2099.01.01', generatedAt: '2099-01-01T00:00:00Z', tier: 'live', models: [], quirks: [],
      embeddings: [{ family: embeddingModel, platform: 'nexroute', modelId: embeddingModel, displayName: 'BGE Base', dimensions: 768, maxInputTokens: 8192, priority: 1, enabled: true, quotaLabel: 'x' }] });
    const reply = (returned: string, width: number) =>
      Response.json({ model: returned, data: [{ index: 0, embedding: Array(width).fill(0.1) }], usage: { prompt_tokens: 3 } });
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(reply(embeddingModel, 768));
    await expect(runEmbeddings(embeddingModel, ['a'], 256)).rejects.toThrow('768');
    expect(fetch).not.toHaveBeenCalled();
    getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
    expect((await runEmbeddings(embeddingModel, ['a'])).dimensions).toBe(768);
    expect(String(fetch.mock.calls[0]![0])).toBe('https://nexroute.run/v1/embeddings');
    expect(fetch.mock.calls[0]![1]?.redirect).toBe('error');
    expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).not.toHaveProperty('dimensions');
    getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
    fetch.mockResolvedValueOnce(reply('bge-large-en-v1.5', 768));
    await expect(runEmbeddings(embeddingModel, ['a'])).rejects.toThrow('NexRoute');
    getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
    fetch.mockResolvedValueOnce(reply(embeddingModel, 384));
    await expect(runEmbeddings(embeddingModel, ['a'])).rejects.toThrow('NexRoute');
  });
});
