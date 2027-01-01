import { describe, it, expect, beforeAll } from 'vitest';
import {
  extractDecisions, modelKey, parseSqliteUtc, presetPolicies, replayRouting, statsAt,
  type ReplayModelMeta, type ReplayRow,
} from '../../services/routing-replay.js';
import { expectedReliability, speedScore } from '../../services/scoring.js';
import { initDb, getDb } from '../../db/index.js';
import { refreshStatsCache, getRoutingScores } from '../../services/router.js';
import { loadMeta, loadRows } from '../../scripts/routing-replay.js';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const T0 = Date.parse('2026-11-01T00:00:00Z');

let nextId = 1;
function row(p: Partial<ReplayRow> & { platform: string; modelId: string; createdAtMs: number }): ReplayRow {
  const id = p.id ?? nextId++;
  return {
    id,
    ladderId: p.ladderId ?? id,
    status: 'success',
    outputTokens: 100,
    latencyMs: 1000,
    ttfbMs: 200,
    error: null,
    failureAttribution: null,
    routed: true,
    ...p,
  };
}

describe('parseSqliteUtc', () => {
  it('reads SQLite datetime text as UTC', () => {
    expect(parseSqliteUtc('2026-11-01 12:30:00')).toBe(Date.parse('2026-11-01T12:30:00Z'));
  });
  it('keeps an explicit zone', () => {
    expect(parseSqliteUtc('2026-11-01T12:30:00+02:00')).toBe(Date.parse('2026-11-01T10:30:00Z'));
  });
  it('returns NaN for junk', () => {
    expect(Number.isNaN(parseSqliteUtc('not a date'))).toBe(true);
  });
});

describe('extractDecisions', () => {
  it('takes the first attempt of each ladder and skips pinned and canceled requests', () => {
    const rows = [
      // ladder 10: a failed first attempt, then the terminal row (which owns the id)
      row({ id: 9, ladderId: 10, platform: 'a', modelId: 'm', status: 'error', createdAtMs: T0 }),
      row({ id: 10, ladderId: 10, platform: 'b', modelId: 'm', createdAtMs: T0 + 1000 }),
      // a pinned request: the router did not choose
      row({ id: 11, platform: 'a', modelId: 'm', routed: false, createdAtMs: T0 + 2000 }),
      // a canceled request says nothing about the pick
      row({ id: 12, platform: 'a', modelId: 'm', status: 'canceled', createdAtMs: T0 + 3000 }),
      row({ id: 13, platform: 'b', modelId: 'm', createdAtMs: T0 + 4000 }),
    ];
    expect(extractDecisions(rows)).toEqual([
      { atMs: T0, model: 'a/m', success: false },
      { atMs: T0 + 4000, model: 'b/m', success: true },
    ]);
  });
});

describe('statsAt', () => {
  it('never sees rows created at or after the decision time', () => {
    const rows = [
      row({ platform: 'a', modelId: 'm', createdAtMs: T0 - MIN }),
      row({ platform: 'a', modelId: 'm', status: 'error', createdAtMs: T0 }),
      row({ platform: 'a', modelId: 'm', status: 'error', createdAtMs: T0 + MIN }),
    ];
    const s = statsAt(rows, T0).get('a/m');
    expect(s).toMatchObject({ successes: 1, failures: 0 });
  });

  it('decays by whole day age with a 2-day half-life and drops rows past 7 days', () => {
    const rows = [
      row({ platform: 'a', modelId: 'm', status: 'error', createdAtMs: T0 - 8 * DAY }),
      row({ platform: 'a', modelId: 'm', createdAtMs: T0 - 2 * DAY - MIN }),
      row({ platform: 'a', modelId: 'm', createdAtMs: T0 - MIN }),
    ];
    const s = statsAt(rows, T0).get('a/m')!;
    expect(s.failures).toBe(0);
    expect(s.successes).toBeCloseTo(1.5);
  });

  it('keeps key-scoped failures out of the model and counts timeouts as slow', () => {
    const rows = [
      row({ platform: 'a', modelId: 'm', outputTokens: 100, latencyMs: 1000, ttfbMs: 100, createdAtMs: T0 - 3 * MIN }),
      row({ platform: 'a', modelId: 'm', status: 'error', failureAttribution: 'key_scoped', createdAtMs: T0 - 2 * MIN }),
      row({ platform: 'a', modelId: 'm', status: 'error', error: 'upstream timeout', latencyMs: 999_999, createdAtMs: T0 - MIN }),
    ];
    const s = statsAt(rows, T0).get('a/m')!;
    expect(s.successes).toBe(1);
    expect(s.failures).toBe(1); // the timeout, not the key-scoped row
    // 100 tokens over 1 s plus the 120 s timeout cap
    expect(s.tokPerSec).toBeCloseTo((100 * 1000) / (1000 + 120_000));
    expect(s.avgTtfbMs).toBeCloseTo((100 + 120_000) / 2);
  });

  it('drops provider_moment rows only when asked', () => {
    const rows = [row({ platform: 'a', modelId: 'm', status: 'error', failureAttribution: 'provider_moment', createdAtMs: T0 - MIN })];
    expect(statsAt(rows, T0).get('a/m')!.failures).toBe(1);
    expect(statsAt(rows, T0, { excludeProviderMoment: true }).get('a/m')).toBeUndefined();
  });
});

describe('replayRouting', () => {
  // Two models, neither best on every axis:
  //   steady — Small, slow, almost never fails
  //   flashy — Frontier, fast, fails half the time
  // The logged router alternated between them, so both have plenty of history.
  const meta: ReplayModelMeta[] = [
    { platform: 'p', modelId: 'steady', sizeLabel: 'Small', intelligenceRank: 50 },
    { platform: 'p', modelId: 'flashy', sizeLabel: 'Frontier', intelligenceRank: 1 },
  ];
  const rows: ReplayRow[] = [];
  for (let i = 0; i < 200; i++) {
    const t = T0 + i * 10 * MIN;
    const flashy = i % 2 === 0;
    rows.push(row({
      platform: 'p',
      modelId: flashy ? 'flashy' : 'steady',
      status: flashy ? (i % 4 === 0 ? 'error' : 'success') : (i % 50 === 1 ? 'error' : 'success'),
      outputTokens: flashy ? 400 : 100,
      latencyMs: flashy ? 1000 : 4000,
      ttfbMs: flashy ? 200 : 3000,
      createdAtMs: t,
    }));
  }
  const report = replayRouting(rows, meta, presetPolicies());
  const policy = (name: string) => report.policies.find(p => p.name === name)!;

  it('replays every logged decision against the models the router used', () => {
    expect(report.decisions).toBe(200);
    expect(report.candidates).toEqual(['p/flashy', 'p/steady']);
    expect(report.logged.successRate).toBeCloseTo((50 + 96) / 200, 5);
  });

  it('sends reliable traffic to the steady model and fastest traffic to the flashy one', () => {
    expect(policy('reliable').picks[0].model).toBe('p/steady');
    expect(policy('fastest').picks[0].model).toBe('p/flashy');
    expect(policy('smartest').picks[0].model).toBe('p/flashy');
  });

  it('scores the trade-off the weights make', () => {
    const reliable = policy('reliable');
    const fastest = policy('fastest');
    expect(reliable.estimatedSuccessRate!).toBeGreaterThan(fastest.estimatedSuccessRate!);
    expect(fastest.estimatedTokPerSec!).toBeGreaterThan(reliable.estimatedTokPerSec!);
    expect(reliable.unscored).toBe(0);
  });

  it('counts matched decisions against the real outcome', () => {
    const reliable = policy('reliable');
    // Once it has evidence it always picks steady, which was logged on odd i.
    expect(reliable.matched).toBeGreaterThanOrEqual(99);
    expect(reliable.matchedSuccessRate!).toBeGreaterThan(0.9);
  });

  it('is deterministic', () => {
    expect(replayRouting(rows, meta, presetPolicies())).toEqual(report);
  });

  it('reports nothing to replay on an empty log', () => {
    const empty = replayRouting([], meta, presetPolicies());
    expect(empty.decisions).toBe(0);
    expect(empty.logged.successRate).toBeNull();
    expect(empty.policies.every(p => p.matched === 0 && p.estimatedSuccessRate === null)).toBe(true);
  });
});

describe('replay stats match the live router', () => {
  beforeAll(() => {
    initDb(':memory:');
    const db = getDb();
    const insModel = db.prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, monthly_token_budget, enabled)
      VALUES (?, ?, ?, ?, 5, ?, '', 1)
    `);
    insModel.run('replaytest', 'alpha', 'Alpha', 10, 'Large');
    insModel.run('replaytest', 'beta', 'Beta', 20, 'Medium');
    const ins = db.prepare(`
      INSERT INTO requests (platform, model_id, key_id, status, input_tokens, output_tokens, latency_ms, error, ttfb_ms, created_at)
      VALUES ('replaytest', ?, NULL, ?, 10, ?, ?, ?, ?, datetime('now', ?))
    `);
    const history: Array<[string, string, number, number, string | null, number | null, string]> = [
      ['alpha', 'success', 300, 1500, null, 250, '-10 minutes'],
      ['alpha', 'success', 500, 2500, null, 400, '-1 days', ],
      ['alpha', 'error', 0, 800, 'HTTP 500', null, '-3 days'],
      ['alpha', 'error', 0, 200_000, 'request timeout', null, '-2 hours'],
      ['beta', 'success', 120, 4000, null, 1800, '-5 hours'],
      ['beta', 'success', 90, 3000, null, null, '-4 days'],
      ['beta', 'error', 0, 500, 'HTTP 503', null, '-6 days'],
      ['beta', 'error', 0, 400, 'HTTP 500', null, '-9 days'], // outside the window
    ];
    for (const [model, status, out, lat, err, ttfb, age] of history) ins.run(model, status, out, lat, err, ttfb, age);
    refreshStatsCache(db, true);
  });

  it('gives the same reliability and speed axes as getRoutingScores', () => {
    const now = Date.now() + 1000;
    const rows = loadRows(getDb(), now - 8 * DAY);
    const stats = statsAt(rows, now);
    const live = getRoutingScores().scores.filter(s => s.platform === 'replaytest');
    expect(live).toHaveLength(2);
    for (const s of live) {
      const r = stats.get(modelKey(s.platform, s.modelId))!;
      expect(expectedReliability(r.successes, r.failures)).toBeCloseTo(s.reliability, 6);
      expect(speedScore(r.tokPerSec, r.avgTtfbMs)).toBeCloseTo(s.speed, 6);
    }
  });

  it('loads catalog metadata and marks unpinned chat rows as routed', () => {
    const db = getDb();
    const meta = loadMeta(db).filter(m => m.platform === 'replaytest');
    expect(meta).toEqual(expect.arrayContaining([
      { platform: 'replaytest', modelId: 'alpha', sizeLabel: 'Large', intelligenceRank: 10 },
    ]));
    const rows = loadRows(db, Date.now() - 8 * DAY).filter(r => r.platform === 'replaytest');
    expect(rows).toHaveLength(7);
    expect(rows.every(r => r.routed && r.ladderId === r.id)).toBe(true);
  });
});
