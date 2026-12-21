import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { getProvider } from '../../providers/index.js';
import { Synap402Provider, SYNAP402_BASE_URL, SYNAP402_FREE_MODEL } from '../../providers/synap402.js';
import { AUTH_JSON_PROVIDER_MAP, detectPlatform, parseKeysFromFile } from '../../lib/key-parser.js';
import { inferPoolForPlatform, inferQuotaPoolKey } from '../../services/provider-quota.js';

const model = SYNAP402_FREE_MODEL;
const messages = [{ role: 'user' as const, content: 'Hi' }];
const completion = (returned = model) => ({
  id: 'test', object: 'chat.completion', created: 1, model: returned,
  choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
});
const sse = (returned: string | null = model) => new Response(
  `data: ${JSON.stringify({ id: 'test', object: 'chat.completion.chunk', created: 1,
    ...(returned ? { model: returned } : {}), choices: [{ index: 0, delta: { content: 'OK' }, finish_reason: 'stop' }] })}\n\n` +
  'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });

beforeEach(() => { process.env.ENCRYPTION_KEY = '0'.repeat(64); initDb(':memory:'); });
afterEach(() => { vi.restoreAllMocks(); getDb().close(); });

describe('Synap402 registration and health', () => {
  it('registers the pinned adapter without seeding paid catalog rows', () => {
    expect(getProvider('synap402')).toBeInstanceOf(Synap402Provider);
    expect(getProvider('synap402')!.keyless).toBe(false);
    expect(parseKeysFromFile('SYNAP402_API_KEY=test-key', 'keys.env').keys[0].platform).toBe('synap402');
    expect(AUTH_JSON_PROVIDER_MAP['synap402.com']).toBe('synap402');
    expect(inferQuotaPoolKey('synap402', model)).toBe('synap402::free');
    expect(inferPoolForPlatform('synap402', model)).toBe('synap402::free');
    for (const table of ['models', 'embedding_models']) {
      expect(getDb().prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE platform='synap402'`).get()).toEqual({ n: 0 });
    }
  });

  it('validates through /usage with the bearer key, not the public /models list', async () => {
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(Response.json({}, { status: 200 }));
    await expect(getProvider('synap402')!.validateKey('sk-pool-test')).resolves.toBe(true);
    expect(fetch.mock.calls[0][0]).toBe(`${SYNAP402_BASE_URL}/usage`);
    expect(new Headers(fetch.mock.calls[0][1]?.headers).get('authorization')).toBe('Bearer sk-pool-test');
  });

  it('reads 401 from /usage as an invalid key', async () => {
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(
      Response.json({ error: { message: 'This API key was not recognised.' } }, { status: 401 }));
    await expect(getProvider('synap402')!.validateKey('sk-pool-bad')).resolves.toMatchObject({ valid: false });
    expect(fetch.mock.calls[0][0]).toBe(`${SYNAP402_BASE_URL}/usage`);
  });
});

describe('Synap402 pinned chat', () => {
  it('posts the free id with bearer auth and normalizes the response', async () => {
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(Response.json(completion()));
    const result = await getProvider('synap402')!.chatCompletion('test-key', messages, model, { max_tokens: 128 });
    expect(fetch.mock.calls[0][0]).toBe(`${SYNAP402_BASE_URL}/chat/completions`);
    expect(new Headers(fetch.mock.calls[0][1]?.headers).get('authorization')).toBe('Bearer test-key');
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({ model, messages, max_tokens: 128 });
    expect(result.choices[0].message.content).toBe('OK');
    expect(result._routed_via).toEqual({ platform: 'synap402', model });
  });

  it('streams the free id and keeps its identity', async () => {
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(sse());
    const chunks = [];
    for await (const chunk of getProvider('synap402')!.streamChatCompletion('test-key', messages, model)) chunks.push(chunk);
    expect(chunks[0].choices[0].delta.content).toBe('OK');
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({ model, stream: true });
  });

  it.each(['synap-v1', 'synap-v1-pro', 'deepseek/deepseek-v4-pro', 'qwen3-coder-30b:paid', 'QWEN3-CODER-30B'])(
    'rejects non-free model %s before any request', async id => {
      const fetch = vi.spyOn(global, 'fetch');
      const provider = new Synap402Provider();
      await expect(provider.chatCompletion('test-key', messages, id)).rejects.toMatchObject({ status: 400 });
      await expect(provider.streamChatCompletion('test-key', messages, id).next()).rejects.toMatchObject({ status: 400 });
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it.each(['', 'no-key'])('requires a real configured key: %s', async key => {
    const fetch = vi.spyOn(global, 'fetch');
    await expect(new Synap402Provider().chatCompletion(key, messages, model)).rejects.toMatchObject({ status: 401 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['different-model', ''])('rejects substituted or missing completion identity: %s', async returned => {
    vi.spyOn(global, 'fetch').mockResolvedValue(Response.json(completion(returned)));
    await expect(new Synap402Provider().chatCompletion('test-key', messages, model)).rejects.toMatchObject({ status: 502 });
  });

  it.each(['different-model', null])('rejects wrong streaming identity before emitting content: %s', async returned => {
    vi.spyOn(global, 'fetch').mockResolvedValue(sse(returned));
    await expect(new Synap402Provider().streamChatCompletion('test-key', messages, model).next()).rejects.toMatchObject({ status: 502 });
  });
});

describe('Synap402 key import aliases', () => {
  it('resolves .env prefixes', () => {
    expect(detectPlatform('SYNAP402_')).toBe('synap402');
    expect(detectPlatform('SYNAP_402_')).toBe('synap402');
  });

  it('resolves auth.json aliases', () => {
    expect(AUTH_JSON_PROVIDER_MAP.synap402).toBe('synap402');
    expect(AUTH_JSON_PROVIDER_MAP['synap-402']).toBe('synap402');
  });
});
