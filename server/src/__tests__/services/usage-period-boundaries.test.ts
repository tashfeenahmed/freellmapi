// Usage counters must start over when their period does (#2166). Each counter
// the dashboard shows or the router enforces is pinned here to its boundary:
//
//   - per-key monthly ledger (key_monthly_usage) and the chat budget ledger
//     (model_monthly_usage): UTC calendar month, keyed by the request's own
//     created_at, read for the current month at read time;
//   - per-model daily limits (rpd/tpd): midnight Pacific for Google, a sliding
//     24 hours for every other provider. The hard gate, the dashboard badge and
//     the routing guardrail must all read the SAME window, or the badge keeps
//     showing yesterday's usage after Google has reset;
//   - cooldowns: an absolute expiry, so a bench that ran out while the server
//     was off is gone on the first read after start.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { mintDashboardToken } from '../helpers/auth.js';
import { getMonthlyUsage, checkMonthlyBudget, nextMonthResetAt, reserveMonthlyBudget } from '../../services/key-budget.js';
import {
  canMakeRequest,
  invalidateWindowUsage,
  isOnCooldown,
  modelWindowUsedFraction,
  pacificMidnight,
} from '../../services/ratelimit.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function sqliteTime(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

function addKey(platform: string, caps: { requests?: number; tokens?: number } = {}): number {
  const { encrypted, iv, authTag } = encrypt(`sk-${platform}-${Math.random()}`);
  const info = getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, monthly_request_cap, monthly_token_cap)
    VALUES (?, 'boundary', ?, ?, ?, 'healthy', 1, ?, ?)
  `).run(platform, encrypted, iv, authTag, caps.requests ?? 0, caps.tokens ?? 0);
  return Number(info.lastInsertRowid);
}

function logSuccess(keyId: number, atMs: number, tokens = 150, platform = 'groq', modelId = 'llama') {
  getDb().prepare(`
    INSERT INTO requests (platform, model_id, key_id, status, input_tokens, output_tokens, latency_ms, request_type, created_at)
    VALUES (?, ?, ?, 'success', ?, 0, 100, 'chat', ?)
  `).run(platform, modelId, keyId, tokens, sqliteTime(atMs));
}

function seedUsage(platform: string, modelId: string, keyId: number, kind: 'request' | 'tokens', tokens: number, atMs: number) {
  getDb().prepare(`
    INSERT INTO rate_limit_usage (platform, model_id, key_id, kind, tokens, created_at_ms)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(platform, modelId, keyId, kind, tokens, atMs);
}

describe('monthly ledgers roll over on the UTC month boundary', () => {
  beforeEach(() => {
    initDb(':memory:');
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
  });

  const boundaries: Array<[string, number]> = [
    ['30 Nov to 1 Dec', Date.UTC(2026, 11, 1)],
    ['31 Dec to 1 Jan', Date.UTC(2027, 0, 1)],
    ['28 Feb to 1 Mar (non-leap)', Date.UTC(2027, 2, 1)],
    ['29 Feb to 1 Mar (leap)', Date.UTC(2028, 2, 1)],
    ['30 Apr to 1 May (30-day month)', Date.UTC(2027, 4, 1)],
  ];

  for (const [name, boundary] of boundaries) {
    it(`per-key usage and caps start over at ${name}`, () => {
      const keyId = addKey('groq', { requests: 2 });
      logSuccess(keyId, boundary - 2 * HOUR);
      logSuccess(keyId, boundary - 1000); // last second of the old month

      expect(getMonthlyUsage(keyId, boundary - 1)).toEqual({ requests: 2, tokens: 300 });
      expect(checkMonthlyBudget(keyId, 0, boundary - 1).allowed).toBe(false);
      // No new traffic needed: the first read in the new month already sees zero.
      expect(getMonthlyUsage(keyId, boundary)).toEqual({ requests: 0, tokens: 0 });
      expect(checkMonthlyBudget(keyId, 0, boundary).allowed).toBe(true);
      expect(nextMonthResetAt(boundary - 1)).toBe(new Date(boundary).toISOString());

      logSuccess(keyId, boundary); // first second of the new month
      expect(getMonthlyUsage(keyId, boundary + 1000)).toEqual({ requests: 1, tokens: 150 });
    });
  }

  it('the chat budget ledger files each request under its own UTC month', () => {
    const keyId = addKey('groq');
    const boundary = Date.UTC(2026, 11, 1);
    logSuccess(keyId, boundary - 1000, 700);
    logSuccess(keyId, boundary, 40);
    const rows = getDb().prepare(
      "SELECT month, tokens FROM model_monthly_usage WHERE platform = 'groq' AND model_id = 'llama' ORDER BY month",
    ).all();
    expect(rows).toEqual([{ month: '2026-11', tokens: 700 }, { month: '2026-12', tokens: 40 }]);
  });

  it('a request reserved before the boundary and finished after it counts in the new month', () => {
    const keyId = addKey('groq', { requests: 1 });
    const boundary = Date.UTC(2026, 11, 1);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(boundary - 5000);
      const lease = reserveMonthlyBudget(keyId, 100);
      expect(lease.allowed).toBe(true);
      vi.setSystemTime(boundary + 5000);
      logSuccess(keyId, boundary + 5000);
      if (lease.allowed) lease.release();
      expect(getMonthlyUsage(keyId, boundary - 1).requests).toBe(0);
      expect(getMonthlyUsage(keyId, boundary + 6000).requests).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('cooldowns that expire while the server is off', () => {
  beforeEach(() => initDb(':memory:'));

  it('a persisted bench whose expiry passed is gone on the first read', () => {
    const now = Date.now();
    getDb().prepare(`
      INSERT INTO rate_limit_cooldowns (platform, model_id, key_id, expires_at_ms, source, set_at_ms)
      VALUES ('groq', 'llama', 7, ?, 'authoritative', ?)
    `).run(now - MINUTE, now - 10 * HOUR);
    expect(isOnCooldown('groq', 'llama', 7)).toBe(false);
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM rate_limit_cooldowns').get()).toEqual({ n: 0 });
  });
});

describe('Google daily usage reads from midnight Pacific everywhere', () => {
  const MODEL = 'gemini-boundary-probe';
  const RPD = 20;
  const limits = { rpm: null, rpd: RPD, tpm: null, tpd: 100_000 };
  // 2026-11-20 00:00 PST. 20 requests and 100K tokens spent between 23:00 and
  // 23:19 PT the evening before, so the whole Google day is used up.
  const midnightPT = pacificMidnight(Date.UTC(2026, 10, 20, 12), 0);
  let app: Express;
  let token = '';
  let keyId = 0;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    token = mintDashboardToken();
    getDb().prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank,
                          monthly_token_budget, rpd_limit, tpd_limit, enabled)
      VALUES ('google', ?, 'Gemini Boundary Probe', 1, 1, '', ?, ?, 1)
    `).run(MODEL, RPD, limits.tpd);
  });

  beforeEach(() => {
    const db = getDb();
    db.prepare('DELETE FROM rate_limit_usage').run();
    db.prepare("DELETE FROM api_keys WHERE platform = 'google'").run();
    keyId = addKey('google');
    for (let i = 0; i < RPD; i++) {
      seedUsage('google', MODEL, keyId, 'request', 0, midnightPT - HOUR + i * MINUTE);
      seedUsage('google', MODEL, keyId, 'tokens', 5_000, midnightPT - HOUR + i * MINUTE);
    }
    invalidateWindowUsage();
  });

  afterEach(() => {
    vi.useRealTimers();
    invalidateWindowUsage();
  });

  async function rpdBadge(platform = 'google'): Promise<{ used: number; limit: number } | null> {
    const server = app.listen(0, '127.0.0.1');
    if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
    const { port } = server.address() as { port: number };
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/fallback/rate-limit-usage`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(200);
      const body = await res.json() as { rows: Array<{ platform: string; modelId: string; rpd: { used: number; limit: number } | null }> };
      return body.rows.find(r => r.platform === platform && r.modelId === MODEL)?.rpd ?? null;
    } finally {
      server.close();
    }
  }

  it('before midnight Pacific: gate, badge and guardrail all see the day as spent', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(midnightPT - 10 * MINUTE);
    expect(canMakeRequest('google', MODEL, keyId, limits)).toBe(false);
    expect(await rpdBadge()).toEqual({ used: RPD, limit: RPD });
    expect(modelWindowUsedFraction({ platform: 'google', modelId: MODEL }, limits, Date.now())).toBe(1);
  });

  it('after midnight Pacific the dashboard RPD badge starts over, like the gate', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(midnightPT + 30 * MINUTE);
    expect(canMakeRequest('google', MODEL, keyId, limits)).toBe(true);
    expect(await rpdBadge()).toEqual({ used: 0, limit: RPD });
  });

  it('after midnight Pacific the routing guardrail stops treating the model as spent', () => {
    const now = midnightPT + 30 * MINUTE;
    expect(modelWindowUsedFraction({ platform: 'google', modelId: MODEL }, limits, now)).toBe(0);
  });

  it('other providers keep the sliding 24h day in all three places', async () => {
    const db = getDb();
    db.prepare("UPDATE rate_limit_usage SET platform = 'groq'").run();
    db.prepare("UPDATE api_keys SET platform = 'groq' WHERE id = ?").run(keyId);
    db.prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank,
                          monthly_token_budget, rpd_limit, tpd_limit, enabled)
      VALUES ('groq', ?, 'Groq Boundary Probe', 1, 1, '', ?, ?, 1)
    `).run(MODEL, RPD, limits.tpd);
    try {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(midnightPT + 30 * MINUTE);
      invalidateWindowUsage();
      expect(canMakeRequest('groq', MODEL, keyId, limits)).toBe(false);
      expect(await rpdBadge('groq')).toEqual({ used: RPD, limit: RPD });
      expect(modelWindowUsedFraction({ platform: 'groq', modelId: MODEL }, limits, Date.now())).toBe(1);
    } finally {
      db.prepare("DELETE FROM models WHERE platform = 'groq' AND model_id = ?").run(MODEL);
    }
  });
});
