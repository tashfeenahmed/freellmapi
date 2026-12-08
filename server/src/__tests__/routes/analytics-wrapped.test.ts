import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { getDb, initDb } from '../../db/index.js';
import { nodeSqliteFactory } from '../../db/node-sqlite.js';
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
    // The fixtures are in May; outside December Wrapped needs an explicit window.
    process.env.WRAPPED_START = '2026-01-01';
  });

  afterEach(() => {
    vi.useRealTimers();
    delete process.env.WRAPPED_ENABLED;
    delete process.env.WRAPPED_START;
    delete process.env.WRAPPED_END;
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
        title: 'Fresh Start',
        reason: 'No requests recorded in this window yet.',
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
      { name: 'Groq', requests: 1, tokens: 100 },
    ]);

    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('secret-relay-1');
    expect(serialized).not.toContain('another-host');
    expect(serialized).not.toContain('Secret Relay');
    expect(serialized).not.toContain('10.20.30.40');
    expect(serialized).not.toContain('192.168.1.99');
  });

  it('computes genre shares over all rows, not only the top 5', async () => {
    // 10 total requests across 6 providers:
    // top provider has 4/10 (40% < 70%), top model has 4/10 (40% < 60%),
    // but if shares were computed over only top 5 (9 requests), 4/9 would still
    // be < 60%. Use 6 models where top model has 4 requests and 5 others have
    // 1 each -> 4/9 = 44%, or 6 requests for top model + 4 others with 1 each
    // across 6 providers: 6/10 = 60% vs if 6 providers and top 5 only had 9:
    // Better: top provider has 6 requests, 5 other providers have 1 each (11 total).
    // Over all 11 rows: 6/11 = 54.5% (< 70%, NOT Provider Loyalist -> Free-Tier Explorer!).
    // Over only top 5 providers (10 rows): 6/10 = 60% (still < 70%).
    // With 7 total requests across 4 providers? No:
    // Top provider = 7 requests, 5 other providers = 1 each -> 12 total rows.
    // Over all 12 rows: 7/12 = 58.3% (< 70%), providerCount = 6 -> Free-Tier Explorer.
    // Wait: if top 5 providers had 11 rows, 7/11 = 63.6%.
    // What if top provider = 7, and 6 other providers = 1 each (13 total)?
    // Over all 13 rows: 7/13 = 53.8%.
    // What if top provider = 7, and 4 other providers = 1 each? Then top 5 = all.
    // To make top-5 sum DIFFER from all-rows sum across the 70% boundary:
    // Top provider = 7 requests; 4 other providers = 1 each (top 5 sum = 11 -> 7/11 = 63.6% < 70%).
    // Reverse: top provider = 7, 5 other providers = 1 each -> top 5 = 7+1+1+1+1 = 11, all = 12.
    // Even clearer: top model = 5 requests, 6 other models = 1 each (11 total).
    // Over top 5 models: 5+1+1+1+1 = 9 -> 5/9 = 55.6%; if 5 requests and 5 others?
    // Try: top model = 6 requests, 6 other models = 1 each (12 total):
    //   all rows: 6/12 = 50% (< 60%, NOT One-Model Devotee)
    //   top 5 only: 6/(6+1+1+1+1) = 6/10 = 60% (would falsely trigger One-Model Devotee!)
    for (let i = 0; i < 6; i++) {
      insertRequest({ platform: i < 3 ? 'groq' : 'openrouter', modelId: 'dominant-ish', inputTokens: 10, outputTokens: 10, createdAt: '2026-05-25 10:00:00' });
    }
    for (let i = 0; i < 6; i++) {
      insertRequest({ platform: i < 3 ? 'groq' : 'openrouter', modelId: `other-${i}`, inputTokens: 10, outputTokens: 10, createdAt: '2026-05-25 10:00:00' });
    }

    const { status, body } = await request(app, '/api/analytics/wrapped');

    expect(status).toBe(200);
    expect(body.totalRequests).toBe(12);
    // Over all 12 rows: 6/12 = 50% (< 60%), so NOT "One-Model Devotee"; 2 providers; input === output -> "Balanced Router".
    expect(body.genre.title).toBe('Balanced Router');
  });

  it('exposes /wrapped/status, returns 404 on /wrapped when inactive, and never deletes usage data', async () => {
    insertRequest({ platform: 'groq', modelId: 'llama-3.3-70b', inputTokens: 100, outputTokens: 50, createdAt: '2026-05-25 10:00:00' });

    const activeStatus = await request(app, '/api/analytics/wrapped/status');
    expect(activeStatus.status).toBe(200);
    expect(activeStatus.body.active).toBe(true);

    process.env.WRAPPED_ENABLED = 'false';
    const disabledStatus = await request(app, '/api/analytics/wrapped/status');
    expect(disabledStatus.status).toBe(200);
    expect(disabledStatus.body.active).toBe(false);

    const blockedWrapped = await request(app, '/api/analytics/wrapped');
    expect(blockedWrapped.status).toBe(404);

    // Usage data remains untouched when Wrapped is turned off or outside window.
    const countRow = getDb().prepare('SELECT COUNT(*) as c FROM requests').get() as { c: number };
    expect(countRow.c).toBe(1);

    // Re-enabling immediately restores access to the same usage data.
    delete process.env.WRAPPED_ENABLED;
    const restored = await request(app, '/api/analytics/wrapped');
    expect(restored.status).toBe(200);
    expect(restored.body.totalRequests).toBe(1);
  });
});
