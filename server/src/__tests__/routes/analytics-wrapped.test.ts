import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { getDb, initDb } from '../../db/index.js';
import { nodeSqliteFactory } from '../../db/node-sqlite.js';
import { classifyWrappedGenre } from '../../lib/wrapped.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';

let dashToken = '';

async function request(app: Express, path: string) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const url = `http://127.0.0.1:${addr.port}${path}`;

  const res = await fetch(url, {
    headers: isGatedApiPath(path) ? { Authorization: `Bearer ${dashToken}` } : {},
  });
  const data = await res.json().catch(() => null);
  server.close();

  return { status: res.status, body: data };
}

function insertRequest(opts: {
  platform: string;
  modelId: string;
  keyId?: number | null;
  status?: 'success' | 'error' | 'canceled';
  inputTokens: number;
  outputTokens: number;
  createdAt: string;
  clientIp?: string | null;
}) {
  const db = getDb();
  const status = opts.status ?? 'success';
  db.prepare(`
    INSERT INTO requests (platform, model_id, key_id, status, input_tokens, output_tokens, latency_ms, error, client_ip, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 10, NULL, ?, ?)
  `).run(
    opts.platform,
    opts.modelId,
    opts.keyId ?? null,
    status,
    opts.inputTokens,
    opts.outputTokens,
    opts.clientIp ?? null,
    opts.createdAt,
  );

  const hour = opts.createdAt.slice(0, 13) + ':00:00';
  const isSuccess = status === 'success' ? 1 : 0;
  const isError = status === 'error' ? 1 : 0;
  db.prepare(`
    INSERT INTO request_hourly (hour, total_requests, success_count, error_count, input_tokens, output_tokens)
    VALUES (?, 1, ?, ?, ?, ?)
    ON CONFLICT(hour) DO UPDATE SET
      total_requests = total_requests + 1,
      success_count  = success_count + ?,
      error_count    = error_count + ?,
      input_tokens   = input_tokens + ?,
      output_tokens  = output_tokens + ?
  `).run(
    hour,
    isSuccess,
    isError,
    opts.inputTokens,
    opts.outputTokens,
    isSuccess,
    isError,
    opts.inputTokens,
    opts.outputTokens,
  );
}

describe('GET /api/analytics/wrapped', () => {
  let app: Express;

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
    db.prepare("DELETE FROM api_keys WHERE platform = 'custom'").run();
    db.prepare("DELETE FROM models WHERE model_id = 'shared-model'").run();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-29T12:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('handles empty data and defaults range to 90d', async () => {
    const { status, body } = await request(app, '/api/analytics/wrapped');

    expect(status).toBe(200);
    expect(body).toEqual({
      range: '90d',
      since: '2026-02-28T12:00:00.000Z',
      until: '2026-05-29T12:00:00.000Z',
      topModels: [],
      topProviders: [],
      tokens: { input: 0, output: 0, total: 0 },
      genre: {
        title: 'Quiet Window',
        reason: 'No requests recorded in the last 90d.',
      },
      totalRequests: 0,
    });
  });

  it('supports 30d range and falls back to 90d on invalid range', async () => {
    insertRequest({ platform: 'groq', modelId: 'llama-3.3-70b', inputTokens: 100, outputTokens: 50, createdAt: '2026-04-01 10:00:00' });
    insertRequest({ platform: 'groq', modelId: 'llama-3.3-70b', inputTokens: 200, outputTokens: 80, createdAt: '2026-05-20 10:00:00' });

    const res30 = await request(app, '/api/analytics/wrapped?range=30d');
    expect(res30.status).toBe(200);
    expect(res30.body.range).toBe('30d');
    expect(res30.body.totalRequests).toBe(1);
    expect(res30.body.since).toBe('2026-05-20T10:00:00.000Z');

    const resInvalid = await request(app, '/api/analytics/wrapped?range=7d');
    expect(resInvalid.status).toBe(200);
    expect(resInvalid.body.range).toBe('90d');
    expect(resInvalid.body.totalRequests).toBe(2);
    expect(resInvalid.body.since).toBe('2026-04-01T10:00:00.000Z');
  });

  it('uses earliest data actually found (including older request_hourly buckets) for since', async () => {
    const db = getDb();
    // Simulate a pruned raw row whose hourly bucket survives inside 90d.
    db.prepare(`
      INSERT INTO request_hourly (hour, total_requests, success_count, error_count, input_tokens, output_tokens)
      VALUES ('2026-03-15 04:00:00', 5, 5, 0, 500, 250)
    `).run();
    insertRequest({ platform: 'groq', modelId: 'm1', inputTokens: 10, outputTokens: 20, createdAt: '2026-05-28 09:30:00' });

    const { status, body } = await request(app, '/api/analytics/wrapped');

    expect(status).toBe(200);
    expect(body.since).toBe('2026-03-15T04:00:00.000Z');
    // Token totals and totalRequests come from request_hourly.
    expect(body.totalRequests).toBe(6);
    expect(body.tokens).toEqual({ input: 510, output: 270, total: 780 });
  });

  it('merges the same model_id across providers and ranks topModels by requests then tokens (max 5)', async () => {
    const db = getDb();
    db.prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, endpoint_scope)
      VALUES ('groq', 'shared-model', 'Shared Model', 50, 50, ''),
             ('openrouter', 'shared-model', 'Shared Model', 50, 50, '')
    `).run();

    // shared-model across 2 providers -> 3 requests, 300 tokens
    insertRequest({ platform: 'groq', modelId: 'shared-model', inputTokens: 60, outputTokens: 40, createdAt: '2026-05-25 10:00:00' });
    insertRequest({ platform: 'openrouter', modelId: 'shared-model', inputTokens: 120, outputTokens: 80, createdAt: '2026-05-25 11:00:00' });
    insertRequest({ platform: 'groq', modelId: 'shared-model', inputTokens: 0, outputTokens: 0, createdAt: '2026-05-25 12:00:00' });

    // tie on requests (2) -> higher tokens wins
    insertRequest({ platform: 'groq', modelId: 'tie-high-tokens', inputTokens: 500, outputTokens: 500, createdAt: '2026-05-25 10:00:00' });
    insertRequest({ platform: 'groq', modelId: 'tie-high-tokens', inputTokens: 0, outputTokens: 0, createdAt: '2026-05-25 10:00:00' });

    insertRequest({ platform: 'groq', modelId: 'tie-low-tokens', inputTokens: 10, outputTokens: 10, createdAt: '2026-05-25 10:00:00' });
    insertRequest({ platform: 'groq', modelId: 'tie-low-tokens', inputTokens: 0, outputTokens: 0, createdAt: '2026-05-25 10:00:00' });

    // 3 more models with 1 request each (different tokens) so total 6 distinct models -> only top 5 returned
    insertRequest({ platform: 'groq', modelId: 'm4', inputTokens: 30, outputTokens: 0, createdAt: '2026-05-25 10:00:00' });
    insertRequest({ platform: 'groq', modelId: 'm5', inputTokens: 20, outputTokens: 0, createdAt: '2026-05-25 10:00:00' });
    insertRequest({ platform: 'groq', modelId: 'm6-dropped', inputTokens: 5, outputTokens: 0, createdAt: '2026-05-25 10:00:00' });

    const { status, body } = await request(app, '/api/analytics/wrapped');

    expect(status).toBe(200);
    expect(body.topModels).toEqual([
      { name: 'Shared Model', requests: 3, tokens: 300 },
      { name: 'tie-high-tokens', requests: 2, tokens: 1000 },
      { name: 'tie-low-tokens', requests: 2, tokens: 20 },
      { name: 'm4', requests: 1, tokens: 30 },
      { name: 'm5', requests: 1, tokens: 20 },
    ]);
  });

  it('collapses all custom endpoints as "Custom" and never exposes hosts, URLs, key labels, or IPs', async () => {
    const db = getDb();
    const k1 = db.prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, base_url)
      VALUES ('custom', 'Secret Relay One', 'enc1', 'x', 'x', 'https://secret-relay-1.internal:8443/v1')
    `).run().lastInsertRowid as number;
    const k2 = db.prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, base_url)
      VALUES ('custom', 'Secret Relay Two', 'enc2', 'x', 'x', 'https://another-host.example.com/proxy')
    `).run().lastInsertRowid as number;

    insertRequest({ platform: 'custom', modelId: 'local-a', keyId: k1, inputTokens: 100, outputTokens: 50, clientIp: '10.20.30.40', createdAt: '2026-05-25 10:00:00' });
    insertRequest({ platform: 'custom', modelId: 'local-b', keyId: k2, inputTokens: 200, outputTokens: 100, clientIp: '192.168.1.99', createdAt: '2026-05-25 11:00:00' });
    insertRequest({ platform: 'groq', modelId: 'llama-3.3-70b', inputTokens: 50, outputTokens: 50, createdAt: '2026-05-25 12:00:00' });

    const { status, body } = await request(app, '/api/analytics/wrapped');

    expect(status).toBe(200);
    expect(body.topProviders).toEqual([
      { name: 'Custom', requests: 2, tokens: 450 },
      { name: 'groq', requests: 1, tokens: 100 },
    ]);

    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('secret-relay-1');
    expect(serialized).not.toContain('another-host');
    expect(serialized).not.toContain('Secret Relay');
    expect(serialized).not.toContain('10.20.30.40');
    expect(serialized).not.toContain('192.168.1.99');
  });
});

describe('classifyWrappedGenre', () => {
  it('classifies each genre branch deterministically', () => {
    expect(
      classifyWrappedGenre({
        range: '90d',
        totalRequests: 0,
        tokens: { input: 0, output: 0, total: 0 },
        topModels: [],
        topProviders: [],
      }).title,
    ).toBe('Quiet Window');

    expect(
      classifyWrappedGenre({
        range: '90d',
        totalRequests: 12,
        tokens: { input: 100, output: 100, total: 200 },
        topModels: [{ name: 'm1', requests: 12, tokens: 200 }],
        topProviders: [{ name: 'groq', requests: 12, tokens: 200 }],
      }).title,
    ).toBe('The Loyalist');

    expect(
      classifyWrappedGenre({
        range: '30d',
        totalRequests: 20,
        tokens: { input: 100, output: 200, total: 300 },
        topModels: [{ name: 'm1', requests: 20, tokens: 300 }],
        topProviders: [
          { name: 'groq', requests: 10, tokens: 150 },
          { name: 'openrouter', requests: 10, tokens: 150 },
        ],
      }).title,
    ).toBe('The Storyteller');

    expect(
      classifyWrappedGenre({
        range: '90d',
        totalRequests: 20,
        tokens: { input: 800, output: 100, total: 900 },
        topModels: [{ name: 'm1', requests: 20, tokens: 900 }],
        topProviders: [
          { name: 'groq', requests: 10, tokens: 450 },
          { name: 'openrouter', requests: 10, tokens: 450 },
        ],
      }).title,
    ).toBe('The Deep Reader');

    expect(
      classifyWrappedGenre({
        range: '90d',
        totalRequests: 20,
        tokens: { input: 100, output: 100, total: 200 },
        topModels: [{ name: 'm1', requests: 20, tokens: 200 }],
        topProviders: [
          { name: 'groq', requests: 5, tokens: 50 },
          { name: 'openrouter', requests: 5, tokens: 50 },
          { name: 'cerebras', requests: 5, tokens: 50 },
          { name: 'mistral', requests: 5, tokens: 50 },
        ],
      }).title,
    ).toBe('The Polyglot');

    expect(
      classifyWrappedGenre({
        range: '90d',
        totalRequests: 500,
        tokens: { input: 1000, output: 1000, total: 2000 },
        topModels: [{ name: 'm1', requests: 500, tokens: 2000 }],
        topProviders: [
          { name: 'groq', requests: 250, tokens: 1000 },
          { name: 'openrouter', requests: 250, tokens: 1000 },
        ],
      }).title,
    ).toBe('The Power User');

    expect(
      classifyWrappedGenre({
        range: '90d',
        totalRequests: 5,
        tokens: { input: 50, output: 50, total: 100 },
        topModels: [{ name: 'm1', requests: 5, tokens: 100 }],
        topProviders: [
          { name: 'groq', requests: 3, tokens: 60 },
          { name: 'openrouter', requests: 2, tokens: 40 },
        ],
      }).title,
    ).toBe('The Explorer');
  });
});
