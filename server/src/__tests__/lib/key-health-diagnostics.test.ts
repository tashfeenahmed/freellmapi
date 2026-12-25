import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { getDb, initDb } from '../../db/index.js';
import { up, down } from '../../db/migrations/20261225_000001_key_health_diagnostics.js';
import { runMigrations } from '../../db/migrate/runner.js';
import { runFallbackLoop, newFallbackState } from '../../lib/fallback-loop.js';
import { extractUpstreamStatus, logRequest } from '../../lib/request-log.js';
import { setCooldown } from '../../services/ratelimit.js';
import {
  getCooldownEventsRetentionConfig,
  pruneCooldownEvents,
  pruneRequestAnalytics,
} from '../../services/request-retention.js';
import type { RouteResult } from '../../services/router.js';

function fakeRoute(keyId: number, keyLabel: string | null = null, modelId = 'm-diag'): RouteResult {
  return {
    provider: {} as any,
    modelId,
    modelDbId: 900000 + keyId,
    apiKey: 'k',
    keyId,
    keyLabel,
    platform: 'groq',
    displayName: 'Diag Model',
    rpdLimit: null,
    tpdLimit: null,
  };
}

describe('key health diagnostics (#2599)', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('migration is idempotent on up() and cleanly reversible on down()', async () => {
    const db = new Database(':memory:');
    try {
      await runMigrations(db, 'up');

      // Re-running up() on an already-migrated schema must be a no-op.
      expect(() => up(db)).not.toThrow();

      const attemptCols = (db.prepare('PRAGMA table_info(request_attempts)').all() as { name: string }[]).map(c => c.name);
      expect(attemptCols).toContain('key_id');
      expect(attemptCols).toContain('started_at_ms');

      const requestCols = (db.prepare('PRAGMA table_info(requests)').all() as { name: string }[]).map(c => c.name);
      expect(requestCols).toContain('upstream_status');

      const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as { name: string }[]).map(i => i.name);
      expect(indexes).toContain('idx_server_logs_request');
      expect(indexes).toContain('idx_kce_key_time');

      down(db);

      const attemptColsAfter = (db.prepare('PRAGMA table_info(request_attempts)').all() as { name: string }[]).map(c => c.name);
      expect(attemptColsAfter).not.toContain('key_id');
      expect(attemptColsAfter).not.toContain('started_at_ms');

      const requestColsAfter = (db.prepare('PRAGMA table_info(requests)').all() as { name: string }[]).map(c => c.name);
      expect(requestColsAfter).not.toContain('upstream_status');

      const indexesAfter = (db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as { name: string }[]).map(i => i.name);
      expect(indexesAfter).not.toContain('idx_server_logs_request');
      expect(indexesAfter).not.toContain('idx_kce_key_time');

      const hasCooldownEvents = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='key_cooldown_events'").get();
      expect(hasCooldownEvents).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('persists exact key_id and started_at_ms on request_attempts even with null or duplicate labels', async () => {
    const routes = [
      fakeRoute(701, null),
      fakeRoute(702, 'shared-label'),
      fakeRoute(703, 'shared-label'),
    ];
    let i = 0;
    const before = Date.now();

    await runFallbackLoop({
      state: newFallbackState(),
      timeBudgetMs: 0,
      route: () => routes[i++] ?? null,
      dispatch: async (route) => {
        if (route.keyId !== 703) {
          throw Object.assign(new Error('rate limited'), { status: 429 });
        }
        logRequest(route.platform, route.modelId, route.keyId, 'success', 10, 5, 12, null);
        return 'done';
      },
      logFailure: (route, err) => {
        logRequest(route.platform, route.modelId, route.keyId, 'error', 10, 0, 5, err.message, null, null, null, 'http', null, extractUpstreamStatus(err));
      },
      onFatal: () => { throw new Error('unexpected fatal'); },
      onRoutingExhausted: () => { throw new Error('unexpected routing exhausted'); },
      onExhausted: () => { throw new Error('unexpected exhausted'); },
    });

    const after = Date.now();
    const attempts = getDb().prepare(
      'SELECT ordinal, key_id, key_label, started_at_ms, outcome FROM request_attempts ORDER BY ordinal',
    ).all() as Array<{ ordinal: number; key_id: number | null; key_label: string | null; started_at_ms: number | null; outcome: string }>;

    expect(attempts).toHaveLength(3);
    expect(attempts.map(a => a.key_id)).toEqual([701, 702, 703]);
    expect(attempts.map(a => a.key_label)).toEqual([null, 'shared-label', 'shared-label']);
    for (const a of attempts) {
      expect(typeof a.started_at_ms).toBe('number');
      expect(a.started_at_ms!).toBeGreaterThanOrEqual(before);
      expect(a.started_at_ms!).toBeLessThanOrEqual(after);
    }

    const reqStatuses = getDb().prepare(
      'SELECT status, upstream_status FROM requests ORDER BY id',
    ).all() as Array<{ status: string; upstream_status: number | null }>;
    expect(reqStatuses).toEqual([
      { status: 'error', upstream_status: 429 },
      { status: 'error', upstream_status: 429 },
      { status: 'success', upstream_status: null },
    ]);
  });

  it('extractUpstreamStatus accepts only valid integer HTTP status codes (100-599)', () => {
    expect(extractUpstreamStatus({ status: 429 })).toBe(429);
    expect(extractUpstreamStatus({ status: 402 })).toBe(402);
    expect(extractUpstreamStatus({ status: 503 })).toBe(503);
    expect(extractUpstreamStatus({ status: 0 })).toBeNull();
    expect(extractUpstreamStatus({ status: 999 })).toBeNull();
    expect(extractUpstreamStatus({ status: 429.5 })).toBeNull();
    expect(extractUpstreamStatus({ status: '429' })).toBeNull();
    expect(extractUpstreamStatus(new Error('timeout'))).toBeNull();
    expect(extractUpstreamStatus(null)).toBeNull();
  });

  it('appends accepted cooldowns to key_cooldown_events without altering rate_limit_cooldowns upsert', () => {
    const db = getDb();
    db.prepare('DELETE FROM rate_limit_cooldowns').run();
    db.prepare('DELETE FROM key_cooldown_events').run();

    setCooldown('groq', 'm1', 42, 60_000, 'heuristic');
    // Longer authoritative hold replaces heuristic -> recorded.
    setCooldown('groq', 'm1', 42, 120_000, 'authoritative');
    // Shorter heuristic hold is rejected by guard -> must NOT record.
    setCooldown('groq', 'm1', 42, 10_000, 'heuristic');
    // Longer credit hold replaces authoritative -> recorded.
    setCooldown('groq', 'm1', 42, 300_000, 'credit');
    // Check-in on a fresh model -> recorded.
    setCooldown('groq', 'm2', 42, 90_000, 'checkin');

    const currentRows = db.prepare('SELECT COUNT(*) AS c FROM rate_limit_cooldowns WHERE key_id = 42').get() as { c: number };
    expect(currentRows.c).toBe(2);

    const events = db.prepare(
      'SELECT platform, model_id, key_id, source, started_at_ms, expires_at_ms, duration_ms FROM key_cooldown_events WHERE key_id = 42 ORDER BY id',
    ).all() as Array<{ platform: string; model_id: string; key_id: number; source: string; started_at_ms: number; expires_at_ms: number; duration_ms: number }>;

    expect(events.map(e => [e.model_id, e.source, e.duration_ms])).toEqual([
      ['m1', 'heuristic', 60_000],
      ['m1', 'authoritative', 120_000],
      ['m1', 'credit', 300_000],
      ['m2', 'checkin', 90_000],
    ]);
    for (const e of events) {
      expect(e.expires_at_ms - e.started_at_ms).toBe(e.duration_ms);
    }
  });

  it('bounds key_cooldown_events by age and row count via retention config', () => {
    vi.stubEnv('COOLDOWN_EVENTS_RETENTION_DAYS', '');
    vi.stubEnv('COOLDOWN_EVENTS_MAX_ROWS', '');
    expect(getCooldownEventsRetentionConfig()).toEqual({ retentionDays: 30, maxRows: 100_000 });

    const db = getDb();
    db.prepare('DELETE FROM key_cooldown_events').run();
    const nowMs = Date.UTC(2026, 11, 25);
    const dayMs = 24 * 60 * 60 * 1000;
    const insert = db.prepare(`
      INSERT INTO key_cooldown_events (platform, model_id, key_id, source, started_at_ms, expires_at_ms, duration_ms)
      VALUES ('groq', 'm1', 1, 'credit', ?, ?, 60000)
    `);
    insert.run(nowMs - 40 * dayMs, nowMs - 40 * dayMs + 60_000);
    insert.run(nowMs - 5 * dayMs, nowMs - 5 * dayMs + 60_000);
    insert.run(nowMs - 2 * dayMs, nowMs - 2 * dayMs + 60_000);
    insert.run(nowMs - 1 * dayMs, nowMs - 1 * dayMs + 60_000);

    vi.stubEnv('COOLDOWN_EVENTS_RETENTION_DAYS', '30');
    vi.stubEnv('COOLDOWN_EVENTS_MAX_ROWS', '2');

    const deleted = pruneCooldownEvents(db, nowMs);
    expect(deleted).toBe(2);

    const remaining = db.prepare('SELECT started_at_ms FROM key_cooldown_events ORDER BY started_at_ms').all() as Array<{ started_at_ms: number }>;
    expect(remaining.map(r => r.started_at_ms)).toEqual([
      nowMs - 2 * dayMs,
      nowMs - 1 * dayMs,
    ]);

    // Also runs inside pruneRequestAnalytics without throwing.
    vi.stubEnv('COOLDOWN_EVENTS_RETENTION_DAYS', '0');
    vi.stubEnv('COOLDOWN_EVENTS_MAX_ROWS', '1');
    pruneRequestAnalytics({ db, force: true, now: new Date(nowMs) });
    const countAfter = db.prepare('SELECT COUNT(*) AS c FROM key_cooldown_events').get() as { c: number };
    expect(countAfter.c).toBe(1);
  });
});
