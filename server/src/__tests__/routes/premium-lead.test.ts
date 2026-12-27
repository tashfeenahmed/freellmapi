import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../../app.js';
import { initDb, setSetting } from '../../db/index.js';
import { createSession, createUser } from '../../services/auth.js';
import { SETTING_LICENSE_STATUS, getCatalogLead } from '../../services/catalog-sync.js';

let server: http.Server;
let session: string;
let test = 0;
const realFetch = globalThis.fetch;
const upstream = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

const meta = (newModels: unknown) => async () => new Response(JSON.stringify({ lead: { newModels } }));
const getLead = async (auth = true) => {
  const res = await realFetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/premium/lead`, {
    headers: auth ? { Authorization: `Bearer ${session}` } : {},
  });
  return { status: res.status, body: await res.json() };
};

describe('GET /api/premium/lead', () => {
  beforeAll(async () => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    session = createSession(createUser('admin@example.com', 'supersecret').userId);
    server = http.createServer(createApp());
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  });
  afterAll(() => { server.close(); });
  beforeEach(() => {
    // A new base URL per test: the count is cached per catalog service.
    vi.stubEnv('CATALOG_BASE_URL', `https://catalog-${++test}.test`);
    vi.stubEnv('CATALOG_SYNC_DISABLED', '');
    upstream.mockReset();
    vi.stubGlobal('fetch', upstream);
    setSetting(SETTING_LICENSE_STATUS, '');
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it('needs a signed-in session', async () => {
    expect((await getLead(false)).status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('returns the count from the public metadata, sends nothing about the install, and caches it for an hour', async () => {
    upstream.mockImplementation(meta(42));
    expect(await getLead()).toEqual({ status: 200, body: { newModels: 42 } });
    await getLead();
    expect(upstream).toHaveBeenCalledTimes(1);
    const [url, init] = upstream.mock.calls[0];
    expect(url).toBe(`https://catalog-${test}.test/v1/meta`);
    expect(Object.keys(init ?? {})).toEqual(['signal']);

    upstream.mockImplementation(meta(43));
    expect(await getCatalogLead(Date.now() + 61 * 60 * 1000)).toBe(43);
  });

  it.each([['text', '42'], ['a negative number', -1], ['a fraction', 1.5], ['nothing', undefined]])(
    'returns null for %s, and asks again next time', async (_name, value) => {
      upstream.mockImplementation(meta(value));
      expect((await getLead()).body).toEqual({ newModels: null });
      upstream.mockImplementation(meta(7));
      expect((await getLead()).body).toEqual({ newModels: 7 });
    });

  it('returns null when the service is down or answers with an error', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    upstream.mockRejectedValue(new TypeError('fetch failed'));
    expect((await getLead()).body).toEqual({ newModels: null });
    upstream.mockReset().mockImplementation(async () => new Response('x', { status: 503 }));
    expect((await getLead()).body).toEqual({ newModels: null });
  });

  it('asks nothing with a valid license or with catalog sync disabled', async () => {
    setSetting(SETTING_LICENSE_STATUS, JSON.stringify({ valid: true }));
    expect((await getLead()).body).toEqual({ newModels: null });
    setSetting(SETTING_LICENSE_STATUS, JSON.stringify({ valid: false }));
    vi.stubEnv('CATALOG_SYNC_DISABLED', '1');
    expect((await getLead()).body).toEqual({ newModels: null });
    expect(upstream).not.toHaveBeenCalled();
  });
});
