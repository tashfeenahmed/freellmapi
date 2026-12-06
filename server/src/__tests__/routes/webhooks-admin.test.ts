import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, setSetting } from '../../db/index.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';
import { WEBHOOK_ENDPOINTS_SETTING, __resetWebhooksForTests } from '../../services/webhooks.js';

let dashToken = '';

async function request(app: Express, method: string, path: string, body?: any, headers: Record<string, string> = {}) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(r => server.once('listening', () => r()));
  const addr = server.address() as any;
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(isGatedApiPath(path) && !('Authorization' in headers) ? { Authorization: `Bearer ${dashToken}` } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const raw = await res.text();
  server.close();
  let json: any = null;
  try { json = JSON.parse(raw); } catch { /* not json */ }
  return { status: res.status, body: json };
}

describe('webhook admin API', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
  });

  beforeEach(() => {
    __resetWebhooksForTests();
    setSetting(WEBHOOK_ENDPOINTS_SETTING, '[]');
  });

  afterEach(() => { vi.restoreAllMocks(); });

  it('lists endpoints with the event catalogue', async () => {
    const res = await request(app, 'GET', '/api/webhooks');
    expect(res.status).toBe(200);
    expect(res.body.endpoints).toEqual([]);
    expect(res.body.eventTypes).toContain('batch.completed');
    expect(res.body.stats).toEqual({ delivered: 0, failed: 0, queued: 0 });
  });

  it('creates an endpoint and rejects a non-http url', async () => {
    const bad = await request(app, 'POST', '/api/webhooks', { url: 'file:///etc/passwd' });
    expect(bad.status).toBe(400);

    const created = await request(app, 'POST', '/api/webhooks', {
      url: 'https://hooks.example.com/freellm',
      events: ['batch.completed'],
    });
    expect(created.status).toBe(201);
    expect(created.body.url).toBe('https://hooks.example.com/freellm');
    expect(created.body.events).toEqual(['batch.completed']);
    expect(created.body.id).toMatch(/^wh_/);

    const list = await request(app, 'GET', '/api/webhooks');
    expect(list.body.endpoints).toHaveLength(1);
  });

  it('rejects a non-array events field', async () => {
    const res = await request(app, 'POST', '/api/webhooks', { url: 'https://x.example/h', events: 'batch.completed' });
    expect(res.status).toBe(400);
  });

  it('deletes an endpoint, 404s on an unknown id and requires auth', async () => {
    const created = await request(app, 'POST', '/api/webhooks', { url: 'https://x.example/h' });
    const id = created.body.id;

    const del = await request(app, 'DELETE', `/api/webhooks/${id}`);
    expect(del.status).toBe(200);
    expect(del.body.deleted).toBe(true);

    const again = await request(app, 'DELETE', `/api/webhooks/${id}`);
    expect(again.status).toBe(404);

    const denied = await request(app, 'GET', '/api/webhooks', undefined, { Authorization: 'Bearer nope' });
    expect(denied.status).toBe(401);
  });
});
