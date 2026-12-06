import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb } from '../../db/index.js';
import { mintDashboardToken } from '../helpers/auth.js';
import { fetchApp } from '../helpers/test-server.js';

// GET/PUT /api/settings/pii-redaction: the dashboard switch over an opt-in
// setting that lib/pii.ts already reads on the proxy hot path.
describe('/api/settings/pii-redaction', () => {
  let app: Express;
  let token = '';

  const call = (method: string, body?: unknown) => fetchApp(app, '/api/settings/pii-redaction', {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    token = mintDashboardToken();
  });

  afterEach(() => { delete process.env.PII_REDACTION; });

  it('reports the default off state and persists a flipped switch', async () => {
    const initial = await call('GET');
    expect(initial.status).toBe(200);
    expect(initial.body).toEqual({ enabled: false, source: 'default' });

    const on = await call('PUT', { enabled: true });
    expect(on.status).toBe(200);
    expect(on.body).toEqual({ enabled: true, source: 'setting' });

    const off = await call('PUT', { enabled: false });
    expect(off.body).toEqual({ enabled: false, source: 'setting' });
  });

  it('lets the stored setting override the environment default', async () => {
    process.env.PII_REDACTION = '1';
    await call('PUT', { enabled: false });
    expect((await call('GET')).body).toEqual({ enabled: false, source: 'setting' });
  });

  it('previews the redacted text without returning the mapping', async () => {
    const res = await fetchApp(app, '/api/settings/pii-redaction/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ text: 'Write to anna@example.com, order 1234567890' }),
    });
    expect(res.status).toBe(200);
    // The email is redacted; the ten-digit order number fails the NIP check
    // digit and is deliberately left alone.
    expect(res.body).toEqual({ redacted: 'Write to [EMAIL_1], order 1234567890', count: 1 });
  });

  it('rejects a non-string or oversized preview body', async () => {
    const notString = await fetchApp(app, '/api/settings/pii-redaction/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ text: 42 }),
    });
    expect(notString.status).toBe(400);

    const tooLong = await fetchApp(app, '/api/settings/pii-redaction/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ text: 'x'.repeat(20_001) }),
    });
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.error.message).toContain('20000');
  });

  it('rejects a non-boolean payload', async () => {
    const res = await call('PUT', { enabled: 'yes' });
    expect(res.status).toBe(400);
    expect(res.body.error.type).toBe('invalid_request_error');
  });
});
