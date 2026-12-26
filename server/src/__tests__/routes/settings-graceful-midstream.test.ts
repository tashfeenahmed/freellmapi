import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getSetting } from '../../db/index.js';
import { GRACEFUL_MIDSTREAM_CLOSE_SETTING } from '../../lib/graceful-midstream.js';
import { mintDashboardToken } from '../helpers/auth.js';

async function request(app: Express, method: string, path: string, body: any, token: string) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const raw = await res.text();
  server.close();
  let json: any = null;
  try { json = JSON.parse(raw); } catch {}
  return { status: res.status, body: json };
}

describe('/api/settings/graceful-midstream-close (#2370)', () => {
  let app: Express;
  let token: string;
  const ENV = 'FREELLMAPI_GRACEFUL_MIDSTREAM_CLOSE';

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    token = mintDashboardToken();
  });

  afterEach(() => {
    delete process.env[ENV];
    getDb().prepare('DELETE FROM settings WHERE key = ?').run(GRACEFUL_MIDSTREAM_CLOSE_SETTING);
  });

  it('is off on a fresh install', async () => {
    const { status, body } = await request(app, 'GET', '/api/settings/graceful-midstream-close', undefined, token);
    expect(status).toBe(200);
    expect(body).toEqual({ enabled: false });
  });

  it('reports the env var when nothing is stored', async () => {
    process.env[ENV] = 'true';
    const { body } = await request(app, 'GET', '/api/settings/graceful-midstream-close', undefined, token);
    expect(body).toEqual({ enabled: true });
  });

  it('stores the switch and the stored value wins over the env var', async () => {
    const on = await request(app, 'PUT', '/api/settings/graceful-midstream-close', { enabled: true }, token);
    expect(on.status).toBe(200);
    expect(on.body).toEqual({ enabled: true });
    expect(getSetting(GRACEFUL_MIDSTREAM_CLOSE_SETTING)).toBe('1');

    process.env[ENV] = '1';
    const off = await request(app, 'PUT', '/api/settings/graceful-midstream-close', { enabled: false }, token);
    expect(off.body).toEqual({ enabled: false });
  });

  it('rejects a body that is not { enabled: boolean }', async () => {
    const { status, body } = await request(app, 'PUT', '/api/settings/graceful-midstream-close', { enabled: 'yes' }, token);
    expect(status).toBe(400);
    expect(body.error.type).toBe('invalid_request_error');
  });

  it('requires dashboard auth', async () => {
    const { status } = await request(app, 'GET', '/api/settings/graceful-midstream-close', undefined, 'not-a-token');
    expect(status).toBe(401);
  });
});
