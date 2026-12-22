import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getSetting } from '../../db/index.js';
import { mintDashboardToken } from '../helpers/auth.js';
import { FALLBACK_MAX_ATTEMPTS_SETTING } from '../../lib/guardrails.js';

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

// GET/PUT /api/settings/guardrails carries the failover hop cap
// (fallbackMaxAttempts, #2494) alongside the two opt-in guardrails. Unlike
// those, the cap has no "disabled" state: it defaults to 20 and only
// accepts integers in [1, 100].
describe('/api/settings/guardrails fallbackMaxAttempts (#2494)', () => {
  let app: Express;
  let token: string;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    token = mintDashboardToken();
  });

  beforeEach(() => {
    getDb().prepare('DELETE FROM settings WHERE key = ?').run(FALLBACK_MAX_ATTEMPTS_SETTING);
    delete process.env.FALLBACK_MAX_ATTEMPTS;
  });

  it('reports the default cap of 20 before anything is configured', async () => {
    const { status, body } = await request(app, 'GET', '/api/settings/guardrails', undefined, token);
    expect(status).toBe(200);
    expect(body.fallbackMaxAttempts).toBe(20);
  });

  it('stores a valid cap and reports it back as a number', async () => {
    const put = await request(app, 'PUT', '/api/settings/guardrails', { fallbackMaxAttempts: 5 }, token);
    expect(put.status).toBe(200);
    expect(put.body.fallbackMaxAttempts).toBe(5);
    expect(getSetting(FALLBACK_MAX_ATTEMPTS_SETTING)).toBe('5');

    const get = await request(app, 'GET', '/api/settings/guardrails', undefined, token);
    expect(get.body.fallbackMaxAttempts).toBe(5);
  });

  it('accepts the bounds 1 and 100', async () => {
    for (const value of [1, 100]) {
      const put = await request(app, 'PUT', '/api/settings/guardrails', { fallbackMaxAttempts: value }, token);
      expect(put.status).toBe(200);
      expect(put.body.fallbackMaxAttempts).toBe(value);
    }
  });

  const rejected: Array<[string, any]> = [
    ['zero (no disabled state)', 0],
    ['a negative integer', -3],
    ['above the ceiling', 101],
    ['a fractional value', 2.5],
    ['a numeric string', '5'],
  ];
  for (const [label, value] of rejected) {
    it(`rejects ${label}`, async () => {
      const put = await request(app, 'PUT', '/api/settings/guardrails', { fallbackMaxAttempts: value }, token);
      expect(put.status).toBe(400);
      expect(getSetting(FALLBACK_MAX_ATTEMPTS_SETTING)).toBeUndefined();
    });
  }

  it('a partial update of another knob leaves the cap untouched', async () => {
    await request(app, 'PUT', '/api/settings/guardrails', { fallbackMaxAttempts: 7 }, token);
    const put = await request(app, 'PUT', '/api/settings/guardrails', { maxConsecutiveUpstreamFails: 3 }, token);
    expect(put.status).toBe(200);
    expect(put.body.fallbackMaxAttempts).toBe(7);
    expect(put.body.maxConsecutiveUpstreamFails).toBe(3);
  });
});
