import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import https from 'https';
import {
  applyProxyUrl,
  applyProxyMode,
  applyProxyEnabled,
  applyProxyBypass,
  proxyFetch,
  withKeyProxy,
  withModelEgress,
} from '../../lib/proxy.js';

// Per-model network route (#1947). A model's route is explicit: `direct`
// never proxies, `proxy` always proxies (own URL, or the global address), and
// neither falls back to the other path.

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  execFileSync: () => '',
}));

const PROXY_ENV_VARS = [
  'PROXY_URL', 'PROXY_MODE', 'ALL_PROXY', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY',
  'PROXY_REQUIRED_PLATFORMS', 'FREEAPI_PROXY_LOCAL_DESTINATIONS', 'FREEAPI_BLOCK_PRIVATE_PROVIDER_URLS',
];

function clearProxyEnv(): void {
  for (const name of PROXY_ENV_VARS) {
    delete process.env[name];
    delete process.env[name.toLowerCase()];
  }
}

beforeEach(() => {
  clearProxyEnv();
  applyProxyEnabled(true);
  applyProxyBypass('');
  applyProxyUrl('');
  applyProxyMode('forward');
});

afterEach(() => {
  vi.restoreAllMocks();
  clearProxyEnv();
  applyProxyEnabled(true);
});

const okResponse = () => ({ ok: true, status: 200 }) as Response;

// The SOCKS path issues the request through https.request with the agent.
const fakeRequest = ((_opts: any, cb: any) => {
  const req = new EventEmitter() as any;
  req.write = () => {};
  req.destroy = () => {};
  req.end = () => {
    const res = new EventEmitter() as any;
    res.statusCode = 200;
    res.statusMessage = 'OK';
    res.headers = {};
    res.destroy = () => {};
    cb(res);
    setImmediate(() => res.emit('end'));
  };
  return req;
}) as any;

const URL_ = 'https://api.example.com/v1/chat/completions';

/** Which path a request took, and which agent it used when proxied. */
async function routeOf(run: () => Promise<Response>): Promise<{ path: 'direct' | 'proxied'; agentProxy?: string }> {
  const fetchSpy = vi.spyOn(global, 'fetch').mockResolvedValue(okResponse());
  const reqSpy = vi.spyOn(https, 'request').mockImplementation(fakeRequest);
  await run();
  if (reqSpy.mock.calls.length > 0) {
    const opts = reqSpy.mock.calls[0][0] as any;
    const agent = opts?.agent;
    const proxy = agent?.proxy ? `${agent.proxy.host}:${agent.proxy.port}` : undefined;
    return { path: 'proxied', agentProxy: proxy };
  }
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  expect((fetchSpy.mock.calls[0][1] as any)?.dispatcher).toBeUndefined();
  return { path: 'direct' };
}

describe('per-model network route (#1947)', () => {
  it('inherits the global proxy when the model has no route', async () => {
    applyProxyUrl('socks5h://127.0.0.1:9050');
    const route = await routeOf(() => withModelEgress(undefined, () => proxyFetch(URL_, { method: 'GET' }, 'groq')));
    expect(route).toEqual({ path: 'proxied', agentProxy: '127.0.0.1:9050' });
  });

  it('sends a direct model direct while the global proxy is on', async () => {
    applyProxyUrl('socks5h://127.0.0.1:9050');
    const route = await routeOf(() => withModelEgress({ mode: 'direct', proxyUrl: '' }, () => proxyFetch(URL_, { method: 'GET' }, 'groq')));
    expect(route.path).toBe('direct');
  });

  it('sends a direct model direct even when its key has a proxy', async () => {
    const route = await routeOf(() => withModelEgress({ mode: 'direct', proxyUrl: '' }, () =>
      withKeyProxy('socks5h://127.0.0.1:9051', () => proxyFetch(URL_, { method: 'GET' }, 'groq'))));
    expect(route.path).toBe('direct');
  });

  it('uses the model proxy while the global proxy is off', async () => {
    applyProxyEnabled(false);
    const route = await routeOf(() => withModelEgress({ mode: 'proxy', proxyUrl: 'socks5h://127.0.0.1:7890' }, () =>
      proxyFetch(URL_, { method: 'GET' }, 'groq')));
    expect(route).toEqual({ path: 'proxied', agentProxy: '127.0.0.1:7890' });
  });

  it('uses the model proxy over the key proxy and the platform bypass', async () => {
    applyProxyUrl('socks5h://127.0.0.1:9050');
    applyProxyBypass('groq');
    const route = await routeOf(() => withModelEgress({ mode: 'proxy', proxyUrl: 'socks5h://127.0.0.1:7890' }, () =>
      withKeyProxy('socks5h://127.0.0.1:9051', () => proxyFetch(URL_, { method: 'GET' }, 'groq'))));
    expect(route).toEqual({ path: 'proxied', agentProxy: '127.0.0.1:7890' });
  });

  it('uses the global proxy address for a proxy route without its own URL, even with the switch off', async () => {
    applyProxyUrl('socks5h://127.0.0.1:9050');
    applyProxyEnabled(false);
    const route = await routeOf(() => withModelEgress({ mode: 'proxy', proxyUrl: '' }, () => proxyFetch(URL_, { method: 'GET' }, 'groq')));
    expect(route).toEqual({ path: 'proxied', agentProxy: '127.0.0.1:9050' });
  });

  it('fails a proxy route with no address at all instead of going direct', async () => {
    const fetchSpy = vi.spyOn(global, 'fetch').mockResolvedValue(okResponse());
    await expect(withModelEgress({ mode: 'proxy', proxyUrl: '' }, () => proxyFetch(URL_, { method: 'GET' }, 'groq')))
      .rejects.toThrow(/no proxy address/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('fails a proxy route whose proxy cannot be opened instead of going direct', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchSpy = vi.spyOn(global, 'fetch').mockResolvedValue(okResponse());
    await expect(withModelEgress({ mode: 'proxy', proxyUrl: 'socks5h://127.0.0.1:not-a-port' }, () =>
      proxyFetch(URL_, { method: 'GET' }, 'groq'))).rejects.toThrow(/could not open the proxy/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('still refuses a direct route on a platform that requires a proxy', async () => {
    process.env.PROXY_REQUIRED_PLATFORMS = 'google';
    applyProxyUrl('socks5h://127.0.0.1:9050');
    const fetchSpy = vi.spyOn(global, 'fetch').mockResolvedValue(okResponse());
    await expect(withModelEgress({ mode: 'direct', proxyUrl: '' }, () =>
      proxyFetch('https://generativelanguage.googleapis.com/v1beta/models', { method: 'GET' }, 'google')))
      .rejects.toThrow(/Outbound proxy required/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('does not leak the route outside its scope', async () => {
    applyProxyUrl('socks5h://127.0.0.1:9050');
    await routeOf(() => withModelEgress({ mode: 'direct', proxyUrl: '' }, () => proxyFetch(URL_, { method: 'GET' }, 'groq')));
    vi.restoreAllMocks();
    const after = await routeOf(() => proxyFetch(URL_, { method: 'GET' }, 'groq'));
    expect(after.path).toBe('proxied');
  });
});
