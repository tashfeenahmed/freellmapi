import { describe, it, expect, beforeAll } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';
import { renderMetrics, promLabelValue, collectMetrics } from '../../routes/metrics.js';

let dashToken = '';

async function get(app: Express, path: string, headers: Record<string, string> = {}) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(r => server.once('listening', () => r()));
  const addr = server.address() as any;
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    headers: { ...(isGatedApiPath(path) && !('Authorization' in headers) ? { Authorization: `Bearer ${dashToken}` } : {}), ...headers },
  });
  const raw = await res.text();
  server.close();
  return { status: res.status, raw, contentType: res.headers.get('content-type') };
}

describe('Prometheus metrics', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
  });

  it('escapes the three reserved characters in a label value', () => {
    expect(promLabelValue('a"b\\c\nd')).toBe('a\\"b\\\\c\\nd');
  });

  it('renders HELP and TYPE per metric and one line per sample', () => {
    const text = renderMetrics([
      { name: 'm_total', help: 'a counter', type: 'counter', samples: [{ labels: { a: '1' }, value: 3 }] },
      { name: 'm_gauge', help: 'a gauge', type: 'gauge', samples: [{ value: 7 }] },
    ]);
    expect(text).toContain('# HELP m_total a counter');
    expect(text).toContain('# TYPE m_total counter');
    expect(text).toContain('m_total{a="1"} 3');
    expect(text).toContain('m_gauge 7');
    expect(text.endsWith('\n')).toBe(true);
  });

  it('renders NaN as 0 instead of breaking the scrape', () => {
    const text = renderMetrics([{ name: 'm', help: 'h', type: 'gauge', samples: [{ value: Number.NaN }] }]);
    expect(text).toContain('m 0');
  });

  it('collects request counters from the requests table within the window', () => {
    const db = getDb();
    db.prepare('DELETE FROM requests').run();
    db.prepare("INSERT INTO requests (platform, model_id, status, input_tokens, output_tokens, latency_ms, created_at) VALUES ('groq', 'm1', 'success', 10, 5, 120, datetime('now'))").run();
    db.prepare("INSERT INTO requests (platform, model_id, status, input_tokens, output_tokens, latency_ms, created_at) VALUES ('groq', 'm1', 'error', 0, 0, 900, datetime('now'))").run();
    const lines = collectMetrics();
    const requests = lines.find(l => l.name === 'freellm_requests_total');
    expect(requests?.samples).toEqual(expect.arrayContaining([
      { labels: { platform: 'groq', status: 'success' }, value: 1 },
      { labels: { platform: 'groq', status: 'error' }, value: 1 },
    ]));
    const tokens = lines.find(l => l.name === 'freellm_tokens_total');
    expect(tokens?.samples).toEqual(expect.arrayContaining([
      { labels: { direction: 'input' }, value: 10 },
      { labels: { direction: 'output' }, value: 5 },
    ]));
    expect(lines.find(l => l.name === 'freellm_up')?.samples[0].value).toBe(1);
  });

  it('serves the exposition format to an authenticated scrape and 401s otherwise', async () => {
    const ok = await get(app, '/api/metrics');
    expect(ok.status).toBe(200);
    expect(ok.contentType).toContain('text/plain');
    expect(ok.raw).toContain('# TYPE freellm_requests_total counter');
    expect(ok.raw).toContain('freellm_up 1');

    const denied = await get(app, '/api/metrics', { Authorization: 'Bearer nope' });
    expect(denied.status).toBe(401);
  });
});
