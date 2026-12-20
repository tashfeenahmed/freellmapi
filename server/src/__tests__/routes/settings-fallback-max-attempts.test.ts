import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getSetting, setSetting } from '../../db/index.js';
import { mintDashboardToken } from '../helpers/auth.js';
import {
  FALLBACK_MAX_ATTEMPTS_SETTING,
  DEFAULT_FALLBACK_MAX_ATTEMPTS,
  getFallbackMaxAttempts,
} from '../../lib/fallback-loop.js';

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

// #2494: the failover hop cap is an operator setting (fallback_max_attempts),
// with env FALLBACK_MAX_ATTEMPTS as the fallback and 20 as the default. The
// GET/PUT pair is the only API a dashboard has for it, so pin its contract.
describe('/api/settings/fallback-max-attempts', () => {
  let app: Express;
  let token: string;
  const savedEnv = process.env.FALLBACK_MAX_ATTEMPTS;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    token = mintDashboardToken();
  });

  beforeEach(() => {
    delete process.env.FALLBACK_MAX_ATTEMPTS;
    getDb().prepare('DELETE FROM settings WHERE key = ?').run(FALLBACK_MAX_ATTEMPTS_SETTING);
  });

  afterAll(() => {
    if (savedEnv === undefined) delete process.env.FALLBACK_MAX_ATTEMPTS;
    else process.env.FALLBACK_MAX_ATTEMPTS = savedEnv;
  });

  it('defaults to 20 when nothing is configured', async () => {
    const { status, body } = await request(app, 'GET', '/api/settings/fallback-max-attempts', undefined, token);
    expect(status).toBe(200);
    expect(body).toEqual({ value: DEFAULT_FALLBACK_MAX_ATTEMPTS });
    expect(getFallbackMaxAttempts()).toBe(20);
  });

  it('falls back to the FALLBACK_MAX_ATTEMPTS env var', async () => {
    process.env.FALLBACK_MAX_ATTEMPTS = '7';
    const { body } = await request(app, 'GET', '/api/settings/fallback-max-attempts', undefined, token);
    expect(body).toEqual({ value: 7 });
  });

  it('ignores an unparseable env var instead of clamping to something surprising', async () => {
    for (const raw of ['banana', '0', '-3', '1.5', '']) {
      process.env.FALLBACK_MAX_ATTEMPTS = raw;
      expect(getFallbackMaxAttempts()).toBe(DEFAULT_FALLBACK_MAX_ATTEMPTS);
    }
  });

  it('stores a value that wins over the env var and round-trips through GET', async () => {
    process.env.FALLBACK_MAX_ATTEMPTS = '7';
    const put = await request(app, 'PUT', '/api/settings/fallback-max-attempts', { value: 5 }, token);
    expect(put.status).toBe(200);
    expect(put.body).toEqual({ value: 5 });
    expect(getSetting(FALLBACK_MAX_ATTEMPTS_SETTING)).toBe('5');

    const get = await request(app, 'GET', '/api/settings/fallback-max-attempts', undefined, token);
    expect(get.body).toEqual({ value: 5 });
  });

  it('falls through a stored value that cannot be parsed', async () => {
    setSetting(FALLBACK_MAX_ATTEMPTS_SETTING, 'banana');
    process.env.FALLBACK_MAX_ATTEMPTS = '9';
    expect(getFallbackMaxAttempts()).toBe(9);
    delete process.env.FALLBACK_MAX_ATTEMPTS;
    expect(getFallbackMaxAttempts()).toBe(DEFAULT_FALLBACK_MAX_ATTEMPTS);
  });

  const rejected: Array<[string, any]> = [
    ['zero', { value: 0 }],
    ['a negative integer', { value: -1 }],
    ['a fractional value', { value: 1.5 }],
    ['a numeric string', { value: '5' }],
    ['a missing value', {}],
    ['a null value', { value: null }],
    ['a value above the 1000 ceiling', { value: 1001 }],
  ];

  for (const [label, payload] of rejected) {
    it(`rejects ${label} with a 400 and leaves the setting untouched`, async () => {
      await request(app, 'PUT', '/api/settings/fallback-max-attempts', { value: 5 }, token);
      const { status, body } = await request(app, 'PUT', '/api/settings/fallback-max-attempts', payload, token);
      expect(status).toBe(400);
      expect(body.error.type).toBe('invalid_request_error');
      expect(body.error.message).toMatch(/Invalid fallback-max-attempts/);
      expect(getSetting(FALLBACK_MAX_ATTEMPTS_SETTING)).toBe('5');
    });
  }
});
