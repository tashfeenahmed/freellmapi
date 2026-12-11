import { describe, it, expect, beforeAll } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getSetting } from '../../db/index.js';
import { mintDashboardToken } from '../helpers/auth.js';

async function request(app: Express, method: string, path: string, body: unknown, token?: string) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const raw = await res.text();
  server.close();
  let json: any = null;
  try { json = JSON.parse(raw); } catch {}
  return { status: res.status, body: json };
}

describe('/api/settings/enable-agent', () => {
  let app: Express;
  let token: string;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    token = mintDashboardToken();
  });

  it('is off on a fresh install', async () => {
    const { status, body } = await request(app, 'GET', '/api/settings/enable-agent', undefined, token);
    expect(status).toBe(200);
    expect(body).toEqual({ enabled: false });
    expect(getSetting('agent_enabled')).toBeUndefined();
  });

  it('stores 1 when enabled and 0 when disabled', async () => {
    const on = await request(app, 'PUT', '/api/settings/enable-agent', { enabled: true }, token);
    expect(on.status).toBe(200);
    expect(on.body).toEqual({ enabled: true });
    expect(getSetting('agent_enabled')).toBe('1');
    expect((await request(app, 'GET', '/api/settings/enable-agent', undefined, token)).body).toEqual({ enabled: true });

    const off = await request(app, 'PUT', '/api/settings/enable-agent', { enabled: false }, token);
    expect(off.status).toBe(200);
    expect(off.body).toEqual({ enabled: false });
    expect(getSetting('agent_enabled')).toBe('0');
  });

  for (const [label, payload] of [['a string', { enabled: 'yes' }], ['null', { enabled: null }], ['nothing', {}]] as const) {
    it(`rejects ${label} with a 400`, async () => {
      const { status, body } = await request(app, 'PUT', '/api/settings/enable-agent', payload, token);
      expect(status).toBe(400);
      expect(body.error.type).toBe('invalid_request_error');
    });
  }

  it('needs a dashboard session', async () => {
    expect((await request(app, 'GET', '/api/settings/enable-agent', undefined)).status).toBe(401);
    expect((await request(app, 'PUT', '/api/settings/enable-agent', { enabled: true })).status).toBe(401);
  });
});
