import { afterEach, describe, expect, it, vi } from 'vitest';
import { getProvider } from '../../providers/index.js';
import { VaayaProvider } from '../../providers/vaaya.js';
import { AUTH_JSON_PROVIDER_MAP, detectPlatform } from '../../lib/key-parser.js';
import { inferQuotaPoolKey } from '../../services/provider-quota.js';
import { getProviderDailyTokenCap, getProviderMinuteRequestCap } from '../../services/ratelimit.js';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function respond(status: number, body: unknown = {}) {
  const fn = vi.fn(() => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })));
  globalThis.fetch = fn as unknown as typeof fetch;
  return fn;
}

describe('Vaaya provider', () => {
  it('registers at the documented base URL with the default 60s timeout', () => {
    const provider = getProvider('vaaya') as unknown as { platform: string; name: string; baseUrl: string; timeoutMs: number };
    expect(provider).toBeInstanceOf(VaayaProvider);
    expect(provider.platform).toBe('vaaya');
    expect(provider.name).toBe('Vaaya');
    expect(provider.baseUrl).toBe('https://vaaya.ai/api/llm/v1');
    expect(provider.timeoutMs).toBe(60_000);
  });

  it('sends chat to /chat/completions with a bearer key and the requested :free id', async () => {
    const fn = respond(200, {
      id: 'c1',
      object: 'chat.completion',
      created: 1,
      model: 'openai/gpt-oss-120b:free',
      choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    });
    await new VaayaProvider().chatCompletion('vk_test', [{ role: 'user', content: 'hi' }], 'openai/gpt-oss-120b:free');
    const [url, init] = (fn.mock.calls as unknown as [string, RequestInit][])[0];
    expect(url).toBe('https://vaaya.ai/api/llm/v1/chat/completions');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer vk_test');
    expect(JSON.parse(String(init.body)).model).toBe('openai/gpt-oss-120b:free');
  });

  it('checks a key with an empty chat request, never with the public /models list', async () => {
    const fn = respond(402, { error: { code: 'paid_credit_required' } });
    expect(await new VaayaProvider().validateKey(' vk_good ')).toBe(true);
    const [url, init] = (fn.mock.calls as unknown as [string, RequestInit][])[0];
    expect(url).toBe('https://vaaya.ai/api/llm/v1/chat/completions');
    expect(init.method).toBe('POST');
    expect(init.body).toBe('{}');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer vk_good');
  });

  it('reads 402 (free-tier account) and 400 (account with paid credit) as a good key', async () => {
    respond(402, { error: { code: 'paid_credit_required' } });
    expect(await new VaayaProvider().validateKey('vk_free')).toBe(true);
    respond(400, { error: { code: 'invalid_request_error', message: 'model is required' } });
    expect(await new VaayaProvider().validateKey('vk_paid')).toBe(true);
  });

  it('reads 401 invalid_api_key as an invalid key and keeps the reason', async () => {
    respond(401, { error: { type: 'authentication_error', code: 'invalid_api_key', message: 'This API key is not valid or has expired.' } });
    const result = await new VaayaProvider().validateKey('vk_bad');
    expect(result).toMatchObject({ valid: false });
    expect((result as { error: string }).error).toMatch(/HTTP 401.*not valid/);
  });

  it('refuses an empty key without a request (no bearer token takes a different Vaaya path)', async () => {
    const fn = respond(400);
    expect(await new VaayaProvider().validateKey('   ')).toMatchObject({ valid: false });
    expect(await new VaayaProvider().validateKey('no-key')).toMatchObject({ valid: false });
    expect(fn).not.toHaveBeenCalled();
  });

  it('throws on anything else, so health never disables a key it could not check', async () => {
    respond(503, { error: { code: 'free_models_unavailable' } });
    await expect(new VaayaProvider().validateKey('k')).rejects.toThrow(/inconclusive/i);
    respond(200, { choices: [] });
    await expect(new VaayaProvider().validateKey('k')).rejects.toThrow(/inconclusive/i);
  });

  it('sends the malformed check once per key, not on every health pass', () => {
    expect(new VaayaProvider().supportsKeyPolling).toBe(false);
  });

  it('shares one account pool across the free models', () => {
    for (const model of ['openai/gpt-oss-120b:free', 'deepseek/deepseek-v4.1-flash:free', 'google/gemma-4-26b-a4b-it:free', 'openai/gpt-oss-20b:free']) {
      expect(inferQuotaPoolKey('vaaya', model)).toBe('vaaya::free');
    }
  });

  it('caps the account at 30 requests a minute, env-overridable', () => {
    expect(getProviderMinuteRequestCap('vaaya')).toBe(30);
    vi.stubEnv('PROVIDER_MINUTE_REQUEST_CAP_VAAYA', '0');
    expect(getProviderMinuteRequestCap('vaaya')).toBeNull();
  });

  it("leaves the daily token limit to Vaaya's 429 and its Retry-After", () => {
    expect(getProviderDailyTokenCap('vaaya')).toBeNull();
  });
});

describe('Vaaya key import aliases', () => {
  it('resolves the .env prefix', () => {
    expect(detectPlatform('VAAYA_')).toBe('vaaya');
  });

  it('resolves auth.json aliases', () => {
    expect(AUTH_JSON_PROVIDER_MAP.vaaya).toBe('vaaya');
    expect(AUTH_JSON_PROVIDER_MAP['vaaya.ai']).toBe('vaaya');
  });
});
