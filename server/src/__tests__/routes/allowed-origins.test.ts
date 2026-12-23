import { beforeAll, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb } from '../../db/index.js';
import { mintDashboardToken } from '../helpers/auth.js';

const SITE = 'https://app.example.com';

describe('allowed websites (#2502)', () => {
  let app: Express;
  let token: string;

  async function call(method: string, path: string, headers: Record<string, string> = {}, body?: unknown) {
    const server = app.listen(0, '127.0.0.1');
    if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
    const { port } = server.address() as { port: number };
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { ...headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await res.json().catch(() => null);
    server.close();
    return { status: res.status, allow: res.headers.get('access-control-allow-origin'), json };
  }
  const preflight = (path: string, origin = SITE, method = 'POST') =>
    call('OPTIONS', path, { Origin: origin, 'Access-Control-Request-Method': method });
  const save = (origins: string[]) =>
    call('PUT', '/api/settings/allowed-origins', { Authorization: `Bearer ${token}` }, { origins });

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    token = mintDashboardToken();
  });

  it('opens /v1 to a saved website at once, and closes it when removed', async () => {
    expect((await preflight('/v1/chat/completions')).allow).toBeNull();
    expect((await save([`${SITE}/path`, SITE])).json).toEqual({ origins: [SITE] });
    expect((await preflight('/v1/chat/completions')).allow).toBe(SITE);
    expect((await preflight('/v1beta/models')).allow).toBe(SITE);
    expect((await preflight('/v1/chat/completions', 'https://other.example.com')).allow).toBeNull();
    await save([]);
    expect((await preflight('/v1/chat/completions')).allow).toBeNull();
  });

  it('also answers a website that left /v1 out of the address', async () => {
    await save([SITE]);
    expect((await preflight('/chat/completions')).allow).toBe(SITE);
    expect((await preflight('/models', SITE, 'GET')).allow).toBe(SITE);
    expect((await preflight('/models')).allow).toBeNull();
    expect((await preflight('/chat/completions', 'https://other.example.com')).allow).toBeNull();
    const refused = await call('POST', '/chat/completions', { Origin: SITE }, { messages: [] });
    expect(refused).toMatchObject({ status: 401, allow: SITE });
  });

  it('never opens the dashboard API', async () => {
    await save([SITE]);
    for (const path of ['/api/keys', '/api/settings/api-key', '/api/auth/login', '/v1x']) {
      expect((await preflight(path)).allow, path).toBeNull();
    }
  });

  it('refuses anything that is not one website, and needs a dashboard session', async () => {
    for (const bad of ['*', 'app.example.com', 'javascript:alert(1)', 'null', '', 'https://*.example.com', 'https://a.com,https://b.com']) {
      expect((await save([bad])).status, bad).toBe(400);
    }
    expect((await call('GET', '/api/settings/allowed-origins')).status).toBe(401);
  });
});
