import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ModelScopeIntlProvider, ModelScopeProvider } from '../../providers/modelscope.js';
import { getProvider, resolveProvider } from '../../providers/index.js';
import { isKeyAuthError, isModelAccessForbiddenError } from '../../lib/error-classify.js';
import { detectPlatform } from '../../lib/key-parser.js';
import { getProviderDailyRequestCap } from '../../services/ratelimit.js';
import { inferQuotaPoolKey } from '../../services/provider-quota.js';

// Fake tokens only. The error texts are the ones reported from a real
// international account in #2325 and seen live with a bad token on 2026-12-27.
const BAD_TOKEN = 'Authentication failed, please make sure that a valid ModelScope token is supplied.';
const NOT_BOUND = 'please bind your alibaba cloud account before use';
const NO_ACCESS_403 = 'your current account does not have access to this model';
const NO_ACCESS_401 = 'The model does not exist or you do not have access to it.';
const NOT_SERVED = 'Model id: a has no provider supported';

type Answer = { status: number; message?: string };
const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Serves a model list and one scripted answer per model id. */
function mockSite(answers: Record<string, Answer>) {
  const probed: string[] = [];
  const urls: string[] = [];
  vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    urls.push(String(url));
    if (String(url).endsWith('/models')) return reply(200, { data: Object.keys(answers).map(id => ({ id })) });
    const { model } = JSON.parse(String(init?.body)) as { model: string };
    probed.push(model);
    const { status, message } = answers[model]!;
    return reply(status, message ? { error: { message } } : {
      id: 'c', object: 'chat.completion', created: 1, model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  });
  return { probed, urls };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('ModelScope International wiring (#2325)', () => {
  it('is its own platform on the international host', () => {
    const provider = getProvider('modelscopeintl');
    expect(provider).toBeInstanceOf(ModelScopeIntlProvider);
    expect(provider?.name).toBe('ModelScope International');
    expect(provider?.apiBaseUrl).toBe('https://api-inference.modelscope.ai/v1');
    expect(resolveProvider('modelscopeintl')).toBe(provider);
    expect(getProvider('modelscope')?.apiBaseUrl).toBe('https://api-inference.modelscope.cn/v1');
  });

  it('sorts key names to the right site', () => {
    expect(detectPlatform('MODELSCOPE_INTL_')).toBe('modelscopeintl');
    expect(detectPlatform('MODELSCOPEINTL_')).toBe('modelscopeintl');
    expect(detectPlatform('MODELSCOPE_')).toBe('modelscope');
  });

  it('shares one capped allowance across the account, apart from modelscope', () => {
    expect(getProviderDailyRequestCap('modelscopeintl')).toBe(100);
    expect(inferQuotaPoolKey('modelscopeintl', 'a')).toBe('modelscopeintl::account');
  });
});

describe.each([
  ['international', () => new ModelScopeIntlProvider(), 'https://api-inference.modelscope.ai/v1'],
  ['Chinese', () => new ModelScopeProvider(), 'https://api-inference.modelscope.cn/v1'],
] as const)('ModelScope key check on the %s site', (_site, make, base) => {
  let provider: ModelScopeProvider;
  beforeEach(() => { provider = make(); });

  it('rejects a bad token on the first model, on its own host', async () => {
    const { probed, urls } = mockSite({ a: { status: 401, message: BAD_TOKEN }, b: { status: 200 } });
    await expect(provider.validateKey('ms-bad')).resolves.toMatchObject({ valid: false, error: expect.stringContaining(BAD_TOKEN) });
    expect(probed).toEqual(['a']);
    expect(urls).toEqual([`${base}/models`, `${base}/chat/completions`]);
  });

  it.each([
    ['403 no access', { status: 403, message: NO_ACCESS_403 }],
    ['401 no access', { status: 401, message: NO_ACCESS_401 }],
    ['400 not served', { status: 400, message: NOT_SERVED }],
    ['404', { status: 404, message: 'not found' }],
  ])('keeps a good key when the first model answers %s', async (_name, first) => {
    const { probed } = mockSite({ a: first, b: { status: 200 }, c: { status: 200 } });
    await expect(provider.validateKey('ms-good')).resolves.toBe(true);
    expect(probed).toEqual(['a', 'b']);
  });

  it('still reports a missing Alibaba Cloud link behind a model nobody serves', async () => {
    mockSite({ a: { status: 400, message: NOT_SERVED }, b: { status: 401, message: NOT_BOUND } });
    await expect(provider.validateKey('ms-unbound')).resolves.toMatchObject({ valid: false, error: expect.stringContaining(NOT_BOUND) });
  });

  it('stops after five refused models and keeps the key', async () => {
    const { probed } = mockSite(Object.fromEntries('abcdefg'.split('').map(id => [id, { status: 403, message: NO_ACCESS_403 }])));
    await expect(provider.validateKey('ms-good')).resolves.toBe(true);
    expect(probed).toHaveLength(5);
  });

  it('checks a good key once a day, and a bad key every time', async () => {
    const good = mockSite({ a: { status: 200 } });
    await provider.validateKey('ms-good');
    await provider.validateKey('ms-good');
    expect(good.probed).toHaveLength(1);
    vi.restoreAllMocks();
    const bad = mockSite({ a: { status: 401, message: BAD_TOKEN } });
    await provider.validateKey('ms-bad');
    await provider.validateKey('ms-bad');
    expect(bad.probed).toHaveLength(2);
  });

  const ask = async (stream: boolean) => {
    const messages = [{ role: 'user' as const, content: 'hi' }];
    if (!stream) return provider.chatCompletion('ms-good', messages, 'a');
    for await (const _ of provider.streamChatCompletion('ms-good', messages, 'a')) { /* drain */ }
  };

  it.each([['plain', false], ['streamed', true]])('a %s 401 about one model does not count against the key', async (_n, stream) => {
    mockSite({ a: { status: 401, message: NO_ACCESS_401 } });
    const err = await ask(stream as boolean).then(() => null, (e: unknown) => e);
    expect(isKeyAuthError(err)).toBe(false);
    expect(isModelAccessForbiddenError(err)).toBe(true);
  });

  it.each([['plain', false], ['streamed', true]])('a %s 401 about the token still does', async (_n, stream) => {
    mockSite({ a: { status: 401, message: BAD_TOKEN } });
    const err = await ask(stream as boolean).then(() => null, (e: unknown) => e);
    expect(isKeyAuthError(err)).toBe(true);
  });
});
