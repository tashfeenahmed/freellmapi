import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb } from '../../db/index.js';
import { mintDashboardToken } from '../helpers/auth.js';

describe('request limit set in the dashboard (#2575)', () => {
  let app: Express;
  let token: string;

  async function call(method: string, path: string, body?: unknown) {
    const server = app.listen(0, '127.0.0.1');
    if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
    const { port } = server.address() as { port: number };
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await res.json().catch(() => null);
    server.close();
    return { status: res.status, limit: res.headers.get('x-ratelimit-limit'), json };
  }
  const save = (rpm: unknown) => call('PUT', '/api/settings/rate-limit', { rpm });

  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    vi.stubEnv('PROXY_RATE_LIMIT_RPM', '50');
    initDb(':memory:');
    app = createApp();
    token = mintDashboardToken();
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('uses the environment value until one is saved, then the saved one at once', async () => {
    expect((await call('GET', '/api/settings/rate-limit')).json).toEqual({ rpm: null, defaultRpm: 50 });
    expect((await call('GET', '/v1/models')).limit).toBe('50');
    expect((await save(2)).json).toEqual({ rpm: 2, defaultRpm: 50 });
    expect((await call('GET', '/v1/models')).limit).toBe('2');
    expect((await call('GET', '/v1/models')).status).toBe(429);
    await save(3);
    expect((await call('GET', '/v1/models')).status).toBe(429);
    await save(10);
    expect((await call('GET', '/v1/models')).status).not.toBe(429);
  });

  it('0 turns the limit off, and null goes back to the default', async () => {
    await save(0);
    expect((await call('GET', '/v1/models')).limit).toBeNull();
    await save(null);
    expect((await call('GET', '/v1/models')).limit).toBe('50');
  });

  it('refuses a value that is not a whole number', async () => {
    for (const bad of [-1, 1.5, '20', undefined]) expect((await save(bad)).status).toBe(400);
    expect((await call('GET', '/api/settings/rate-limit')).json.rpm).toBeNull();
  });
});
