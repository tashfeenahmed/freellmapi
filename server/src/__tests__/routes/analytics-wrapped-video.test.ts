import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { getDb, initDb } from '../../db/index.js';
import { nodeSqliteFactory } from '../../db/node-sqlite.js';
import { mintDashboardToken } from '../helpers/auth.js';
import { buildWrappedVideoPayload, wrappedAvailability } from '../../lib/wrapped-video.js';

const SERVICE = 'https://wrapped.test';
let dashToken = '';
const realFetch = globalThis.fetch;

async function call(app: Express, path: string, init: RequestInit = {}) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const res = await realFetch(`http://127.0.0.1:${addr.port}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${dashToken}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  });
  const body = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body };
}

function insertRequest(platform: string, modelId: string, createdAt: string, status: 'success' | 'error' = 'success', baseUrlNote?: string) {
  const db = getDb();
  db.prepare(`
    INSERT INTO requests (platform, model_id, key_id, status, input_tokens, output_tokens, latency_ms, error, client_ip, created_at)
    VALUES (?, ?, NULL, ?, 100, 40, 10, ?, '10.1.2.3', ?)
  `).run(platform, modelId, status, baseUrlNote ?? null, createdAt);
  const hour = createdAt.slice(0, 13) + ':00:00';
  const ok = status === 'success' ? 1 : 0;
  db.prepare(`
    INSERT INTO request_hourly (hour, total_requests, success_count, error_count, input_tokens, output_tokens)
    VALUES (?, 1, ?, ?, 100, 40)
    ON CONFLICT(hour) DO UPDATE SET total_requests = total_requests + 1,
      success_count = success_count + ?, error_count = error_count + ?,
      input_tokens = input_tokens + 100, output_tokens = output_tokens + 40
  `).run(hour, ok, 1 - ok, ok, 1 - ok);
}

describe('wrappedAvailability', () => {
  const at = (iso: string) => new Date(iso);

  it('is on in December (UTC) only by default', () => {
    expect(wrappedAvailability({}, at('2026-12-01T00:00:00Z')).active).toBe(true);
    expect(wrappedAvailability({}, at('2026-12-31T23:59:59Z')).active).toBe(true);
    expect(wrappedAvailability({}, at('2026-11-30T23:59:59Z'))).toEqual({ active: false, reason: 'not_december' });
    expect(wrappedAvailability({}, at('2027-01-01T00:00:00Z'))).toEqual({ active: false, reason: 'not_december' });
  });

  it('WRAPPED_ENABLED=false turns it off, even in December', () => {
    for (const v of ['false', '0', 'no', 'OFF']) {
      expect(wrappedAvailability({ WRAPPED_ENABLED: v }, at('2026-12-08T12:00:00Z'))).toEqual({ active: false, reason: 'disabled' });
    }
  });

  it('a WRAPPED_START / WRAPPED_END window replaces December; bad dates keep it off', () => {
    const june = at('2026-06-15T12:00:00Z');
    expect(wrappedAvailability({ WRAPPED_START: '2026-06-01', WRAPPED_END: '2026-06-15' }, june).active).toBe(true);
    expect(wrappedAvailability({ WRAPPED_START: '2026-06-16' }, june)).toEqual({ active: false, reason: 'outside_window' });
    expect(wrappedAvailability({ WRAPPED_START: '2026-12-01' }, at('2026-12-08T00:00:00Z')).active).toBe(true);
    expect(wrappedAvailability({ WRAPPED_START: '2026-13-01' }, june)).toEqual({ active: false, reason: 'invalid_date' });
    expect(wrappedAvailability({ WRAPPED_START: '2026-06-20', WRAPPED_END: '2026-06-10' }, june)).toEqual({ active: false, reason: 'invalid_date' });
  });
});

describe('buildWrappedVideoPayload', () => {
  const base = {
    installId: 'install-0001',
    appVersion: '0.16.70',
    platform: 'desktop' as const,
    locale: 'en',
    today: '2026-12-08',
    totals: { requests: 10, inputTokens: 1000, outputTokens: 400, success: 9, errors: 1 },
    daily: [['2025-12-31', 4], ['2026-03-01', 6], ['2026-03-02', 4]] as Array<[string, number]>,
    models: [
      { platform: 'groq', model_id: 'llama', display_name: 'Llama', requests: 6, tokens: 600 },
      { platform: 'custom', model_id: 'secret-internal-model', display_name: null, requests: 3, tokens: 300 },
      { platform: 'custom', model_id: 'another-secret', display_name: null, requests: 1, tokens: 100 },
    ],
    providers: [{ platform: 'groq', requests: 6 }, { platform: 'custom', requests: 4 }],
  };

  it('keeps only this year, anonymises custom endpoints and matches the service limits', () => {
    const p = buildWrappedVideoPayload(base)!;
    expect(p.period).toEqual({ from: '2026-03-01', to: '2026-12-08' });
    expect(p.daily).toEqual([['2026-03-01', 6], ['2026-03-02', 4]]);
    expect(p.topModels).toEqual([
      { provider: 'groq', model: 'llama', displayName: 'Llama', requests: 6, tokens: 600 },
      { provider: 'custom', model: 'custom', displayName: 'Custom model', requests: 4, tokens: 400 },
    ]);
    expect(p.topProviders).toEqual([{ provider: 'groq', requests: 6 }, { provider: 'custom', requests: 4 }]);
    expect(p.modelsTried).toBe(2);
    expect(p.providersTried).toBe(2);
    expect(p.successRate).toBe(0.9);
    expect(JSON.stringify(p)).not.toContain('secret');
  });

  it('never sends a total smaller than the daily sum', () => {
    const p = buildWrappedVideoPayload({ ...base, totals: { ...base.totals, requests: 3 } })!;
    expect(p.totals.requests).toBe(10);
  });

  it('returns null with no activity this year', () => {
    expect(buildWrappedVideoPayload({ ...base, daily: [['2025-06-01', 5]] })).toBeNull();
    expect(buildWrappedVideoPayload({ ...base, models: [], providers: [] })).toBeNull();
  });
});

describe('Wrapped year video routes', () => {
  let app: Express;
  let serviceCalls: Array<{ url: string; init?: RequestInit }> = [];

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    try {
      initDb(':memory:');
    } catch (err) {
      if (err instanceof Error && err.message.includes('better-sqlite3 is not installed')) {
        initDb(':memory:', { factory: nodeSqliteFactory });
      } else {
        throw err;
      }
    }
    app = createApp();
    dashToken = mintDashboardToken();
  });

  beforeEach(() => {
    const db = getDb();
    db.prepare('DELETE FROM requests').run();
    db.prepare('DELETE FROM request_hourly').run();
    db.prepare("DELETE FROM settings WHERE key LIKE 'wrapped_%'").run();
    process.env.WRAPPED_SERVICE_URL = SERVICE;
    // Runs in any month: an explicit window replaces the December-only default.
    process.env.WRAPPED_START = '2026-01-01';
    serviceCalls = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith(SERVICE)) return realFetch(input, init);
      serviceCalls.push({ url, init });
      if (init?.method === 'POST') {
        return new Response(JSON.stringify({
          id: 'AbCdEf123456', status: 'queued', position: 2, etaSeconds: 900,
          expiresAt: '2027-01-07T00:00:00.000Z',
          shareUrl: 'https://freellmapi.co/wrapped/AbCdEf123456',
          ownerUrl: 'https://freellmapi.co/wrapped/AbCdEf123456#key=ownerkeyownerkeyownerkey12',
          ownerKey: 'ownerkeyownerkeyownerkey12',
        }), { status: 202, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ id: 'AbCdEf123456', status: 'rendering', position: 1, etaSeconds: 300 }), { status: 200 });
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.WRAPPED_SERVICE_URL;
    delete process.env.WRAPPED_ENABLED;
    delete process.env.WRAPPED_START;
  });

  it('preview shows the exact payload and sends nothing', async () => {
    insertRequest('groq', 'llama-3.3-70b', '2026-06-01 10:00:00');
    insertRequest('custom', 'my-private-model', '2026-06-02 10:00:00', 'error');
    const { status, body } = await call(app, '/api/analytics/wrapped/video/preview?locale=de');
    expect(status).toBe(200);
    expect(body.payload.totals.requests).toBe(2);
    expect(body.payload.locale).toBe('de');
    expect(body.payload.successRate).toBe(0.5);
    expect(JSON.stringify(body)).not.toContain('my-private-model');
    expect(JSON.stringify(body)).not.toContain('10.1.2.3');
    expect(body.video).toBeNull();
    expect(serviceCalls).toHaveLength(0);
  });

  it('sends the payload, stores the owner link and never returns the owner key on its own', async () => {
    insertRequest('groq', 'llama-3.3-70b', '2026-06-01 10:00:00');
    const sent = await call(app, '/api/analytics/wrapped/video', { method: 'POST', body: JSON.stringify({ locale: 'en' }) });
    expect(sent.status).toBe(201);
    expect(sent.body.video.shareUrl).toBe('https://freellmapi.co/wrapped/AbCdEf123456');
    expect(sent.body.video.ownerUrl).toContain('#key=');
    expect(sent.body.video.ownerKey).toBeUndefined();
    expect(serviceCalls[0].url).toBe(`${SERVICE}/v1/wrapped`);
    const payload = JSON.parse(String(serviceCalls[0].init?.body));
    expect(payload.installId).toMatch(/^[A-Za-z0-9-]{8,64}$/);

    const status = await call(app, '/api/analytics/wrapped/video/status');
    expect(status.body.status).toBe('rendering');
    expect((serviceCalls[1].init?.headers as Record<string, string>).Authorization).toBe('Bearer ownerkeyownerkeyownerkey12');

    const preview = await call(app, '/api/analytics/wrapped/video/preview');
    expect(preview.body.video.id).toBe('AbCdEf123456');
    expect(preview.body.payload.installId).toBe(payload.installId);
  });

  it('status route reports whether the button shows', async () => {
    expect((await call(app, '/api/analytics/wrapped/status')).body).toEqual({ active: true, reason: 'active' });
    process.env.WRAPPED_ENABLED = 'false';
    expect((await call(app, '/api/analytics/wrapped/status')).body).toEqual({ active: false, reason: 'disabled' });
  });

  it('refuses with no data and when Wrapped is off', async () => {
    expect((await call(app, '/api/analytics/wrapped/video', { method: 'POST', body: '{}' })).status).toBe(409);
    process.env.WRAPPED_ENABLED = 'false';
    expect((await call(app, '/api/analytics/wrapped/video', { method: 'POST', body: '{}' })).status).toBe(404);
    expect(serviceCalls).toHaveLength(0);
  });
});
