import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

// Issue #2402: a model the provider no longer serves to a key answers 404 on
// every request, and nothing persisted it: skipped for one request, benched
// ~90s by the transient ladder, and routed again on the next request. The fix
// counts consecutive model_not_found failures per route (like the truncation
// streak, #1218) and benches the route for a day once the streak reaches the
// limit AND the key has served some other request since the streak began (a
// provider that 404s everything must not lose its whole catalog for a day).
// A passing KEY probe (which does not check the model) lifts the bench at
// about half its life; a still-missing model re-benches.

const { mockCheckKeyHealth } = vi.hoisted(() => ({ mockCheckKeyHealth: vi.fn() }));
vi.mock('../../services/health.js', () => ({
  checkKeyHealth: mockCheckKeyHealth,
  markKeyHealthyFromRequest: vi.fn(),
}));

import { initDb, getDb } from '../../db/index.js';
import {
  newFallbackState,
  recordRetryableFailure,
  recordUpstreamSuccess,
  resetModelNotFoundStreaks,
  clearModelFailureWindows,
  MODEL_NOT_FOUND_STREAK_LIMIT,
  MODEL_NOT_FOUND_BENCH_MS,
} from '../../lib/fallback-loop.js';
import { runCooldownProbePass, resetCooldownProbeState } from '../../services/cooldown-probe.js';
import { setCooldownCeilingMs } from '../../services/ratelimit.js';
import type { KeyProbeOutcome } from '../../services/health.js';
import type { RouteResult } from '../../services/router.js';

let keySeq = 97_000;
function fakeRoute(overrides: Partial<RouteResult> = {}): RouteResult {
  const n = ++keySeq;
  return {
    provider: {} as any,
    modelId: 'ghost-model',
    modelDbId: 972000 + n,
    apiKey: 'k',
    keyId: n,
    keyLabel: null,
    platform: 'fake',
    displayName: 'Ghost Model',
    contextWindow: null,
    endpointScope: '',
    rpdLimit: null,
    tpdLimit: null,
    ...overrides,
  } as RouteResult;
}

// A plain model_not_found: no end-of-life phrase, no "gone" wording, so
// modelRetirementSignal() returns null and the retirement path never acts.
const bare404 = () => Object.assign(
  new Error('Fake API error 404: {"error":{"message":"model ghost-model not found","code":"model_not_found"}}'),
  { status: 404 },
);
const gone410 = () => Object.assign(
  new Error('Fake API error 410: ghost-model has reached its end of life'),
  { status: 410 },
);
const upstream500 = () => Object.assign(
  new Error('Fake API error 500: upstream exploded'),
  { status: 500 },
);

/** The persisted bench for a route, or null. */
function benchRow(platform: string, modelId: string, keyId: number) {
  return getDb().prepare(
    'SELECT source, expires_at_ms, set_at_ms FROM rate_limit_cooldowns WHERE platform = ? AND model_id = ? AND key_id = ?',
  ).get(platform, modelId, keyId) as { source: string; expires_at_ms: number; set_at_ms: number } | undefined;
}

/** One failure as its own request would record it (fresh per-request state). */
function fail(route: RouteResult, err: unknown): void {
  recordRetryableFailure(route, err, newFallbackState());
}

/** The same key serves a request on a sibling model: the key is alive. */
function serveSibling(route: RouteResult): void {
  recordUpstreamSuccess({ ...route, modelId: `${route.modelId}-sibling`, modelDbId: route.modelDbId + 500_000 }, 0);
}

/** A dead model on a live key: each miss's request then succeeds elsewhere on
 *  the same key, as failover does. */
function failOnLiveKey(route: RouteResult, err: unknown, times: number): void {
  for (let i = 0; i < times; i++) {
    fail(route, err);
    serveSibling(route);
  }
}

function isDayBench(row: { expires_at_ms: number; set_at_ms: number } | undefined): boolean {
  return row != null && row.expires_at_ms - row.set_at_ms >= MODEL_NOT_FOUND_BENCH_MS - 60_000;
}

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
});

beforeEach(() => {
  getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
  setCooldownCeilingMs(null);
  resetModelNotFoundStreaks();
  resetCooldownProbeState();
});

describe('repeated model_not_found benches the route for a day (#2402)', () => {
  it('benches for a full day once the streak reaches the limit on a key that serves other requests', () => {
    const route = fakeRoute();
    failOnLiveKey(route, bare404(), MODEL_NOT_FOUND_STREAK_LIMIT);
    const row = benchRow(route.platform, route.modelId, route.keyId);
    expect(row?.source).toBe('heuristic');
    // The day bench must be REAL distance over the ~90s transient ladder:
    // without it the very next request routes to the dead model again.
    expect(isDayBench(row)).toBe(true);
  });

  it('does not bench before the streak reaches the limit', () => {
    const route = fakeRoute();
    failOnLiveKey(route, bare404(), MODEL_NOT_FOUND_STREAK_LIMIT - 1);
    // A transient bench may exist; the day bench may not.
    expect(isDayBench(benchRow(route.platform, route.modelId, route.keyId))).toBe(false);
  });

  it('a provider that 404s everything (no request served on the key) is not benched for a day', () => {
    // A provider outage, or a relay whose base path is wrong, answers 404 for
    // every model. Benching each of them for a day would take the whole
    // catalog out long after the provider recovers.
    const routes = [fakeRoute({ modelId: 'a' }), fakeRoute({ modelId: 'b' }), fakeRoute({ modelId: 'c' })];
    const keyId = routes[0]!.keyId;
    for (const r of routes) r.keyId = keyId;
    for (let i = 0; i < MODEL_NOT_FOUND_STREAK_LIMIT + 2; i++) for (const r of routes) fail(r, bare404());
    for (const r of routes) expect(isDayBench(benchRow(r.platform, r.modelId, r.keyId))).toBe(false);
  });

  it('a streak that waited for proof benches on the next miss once the key serves something', () => {
    const route = fakeRoute();
    for (let i = 0; i < MODEL_NOT_FOUND_STREAK_LIMIT; i++) fail(route, bare404());
    expect(isDayBench(benchRow(route.platform, route.modelId, route.keyId))).toBe(false);
    serveSibling(route);
    fail(route, bare404());
    expect(isDayBench(benchRow(route.platform, route.modelId, route.keyId))).toBe(true);
  });

  it('a success on another key does not count as proof for this key', () => {
    const route = fakeRoute();
    const other = fakeRoute();
    for (let i = 0; i < MODEL_NOT_FOUND_STREAK_LIMIT; i++) {
      fail(route, bare404());
      serveSibling(other);
    }
    expect(isDayBench(benchRow(route.platform, route.modelId, route.keyId))).toBe(false);
  });

  it('a success on the route resets the streak', () => {
    const route = fakeRoute();
    failOnLiveKey(route, bare404(), MODEL_NOT_FOUND_STREAK_LIMIT - 1);
    recordUpstreamSuccess(route, 0);
    failOnLiveKey(route, bare404(), MODEL_NOT_FOUND_STREAK_LIMIT - 1);
    expect(isDayBench(benchRow(route.platform, route.modelId, route.keyId))).toBe(false);
    // ...and one more failure now tips it over.
    failOnLiveKey(route, bare404(), 1);
    expect(isDayBench(benchRow(route.platform, route.modelId, route.keyId))).toBe(true);
  });

  it('a different failure class in between breaks the streak', () => {
    const route = fakeRoute();
    failOnLiveKey(route, bare404(), MODEL_NOT_FOUND_STREAK_LIMIT - 1);
    fail(route, upstream500());
    failOnLiveKey(route, bare404(), MODEL_NOT_FOUND_STREAK_LIMIT - 1);
    expect(isDayBench(benchRow(route.platform, route.modelId, route.keyId))).toBe(false);
  });

  it('a 4xx that says "not found" about something other than the model does not feed the streak', () => {
    // isModelNotFoundError accepts it (enough to skip the model for one
    // request), but it is not evidence the model is gone.
    const route = fakeRoute();
    const toolMissing = () => Object.assign(
      new Error('Fake API error 400: tool_call_id call_123 not found in messages'),
      { status: 400 },
    );
    failOnLiveKey(route, toolMissing(), MODEL_NOT_FOUND_STREAK_LIMIT + 1);
    expect(isDayBench(benchRow(route.platform, route.modelId, route.keyId))).toBe(false);
  });

  it('a 400 that names the model as missing still feeds the streak', () => {
    const route = fakeRoute();
    const noModel = () => Object.assign(
      new Error('Fake API error 400: No model found: ghost-model'),
      { status: 400 },
    );
    failOnLiveKey(route, noModel(), MODEL_NOT_FOUND_STREAK_LIMIT);
    expect(isDayBench(benchRow(route.platform, route.modelId, route.keyId))).toBe(true);
  });

  it('Google "no longer available to new users" (#2466) benches the new key only', () => {
    // Google serves gemini-2.5-flash-lite only to projects that used Gemini
    // 2.5 before. The wording reads like a retirement, but the retirement path
    // needs two requests within an hour; a quiet install never gets there.
    // The per-key streak still benches the new key, and the old key keeps
    // the model.
    const newKey = fakeRoute({ platform: 'google', modelId: 'gemini-2.5-flash-lite' });
    const oldKey = fakeRoute({ platform: 'google', modelId: 'gemini-2.5-flash-lite' });
    const newUsers404 = () => Object.assign(
      new Error('Google API error 404: This model models/gemini-2.5-flash-lite is no longer available to new users. Please update your code to use a newer model for the latest features and improvements.'),
      { status: 404 },
    );
    failOnLiveKey(newKey, newUsers404(), MODEL_NOT_FOUND_STREAK_LIMIT);
    recordUpstreamSuccess(oldKey, 0);
    expect(isDayBench(benchRow(newKey.platform, newKey.modelId, newKey.keyId))).toBe(true);
    expect(benchRow(oldKey.platform, oldKey.modelId, oldKey.keyId)).toBeUndefined();
  });

  it('a 410 on a model the retirement path does not manage (a user row) still feeds the streak', () => {
    // The retirement path only switches off catalog rows; a user-added model
    // that answers 410 would otherwise be routed forever.
    const route = fakeRoute();
    failOnLiveKey(route, gone410(), MODEL_NOT_FOUND_STREAK_LIMIT);
    expect(isDayBench(benchRow(route.platform, route.modelId, route.keyId))).toBe(true);
  });

  it('a catalog model the retirement path switches off is not counted', () => {
    const db = getDb();
    const modelId = `retired-${keySeq}`;
    const { lastInsertRowid } = db.prepare(
      "INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, enabled, source) VALUES ('fake', ?, 'Retired', 50, 50, 1, 'catalog')",
    ).run(modelId);
    const route = fakeRoute({ modelId, modelDbId: Number(lastInsertRowid) });
    failOnLiveKey(route, gone410(), MODEL_NOT_FOUND_STREAK_LIMIT);
    const tomb = db.prepare("SELECT source FROM catalog_model_tombstones WHERE platform = 'fake' AND model_id = ?").get(modelId) as { source: string } | undefined;
    expect(tomb?.source).toBe('upstream_eol');
    // The first 410 retired it and did not count. (A retired model is
    // switched off, so in real traffic no later miss arrives at all.)
    expect(isDayBench(benchRow(route.platform, route.modelId, route.keyId))).toBe(false);
  });

  it('sibling keys keep separate streaks', () => {
    const a = fakeRoute();
    const b = fakeRoute();
    failOnLiveKey(a, bare404(), MODEL_NOT_FOUND_STREAK_LIMIT - 1);
    failOnLiveKey(b, bare404(), MODEL_NOT_FOUND_STREAK_LIMIT);
    expect(isDayBench(benchRow(a.platform, a.modelId, a.keyId))).toBe(false);
    expect(isDayBench(benchRow(b.platform, b.modelId, b.keyId))).toBe(true);
  });

  it('a request-shape 404 (OpenRouter "no endpoints found that ...") does not feed the streak', () => {
    // The wording depends on the REQUEST (tools, images, parameters, data
    // policy), not on the model being gone.
    const route = fakeRoute({ platform: 'openrouter' });
    const shape404 = () => Object.assign(
      new Error('OpenRouter API error 404: {"error":{"message":"No endpoints found that support tool use. To learn more about provider routing, ..."}}'),
      { status: 404 },
    );
    failOnLiveKey(route, shape404(), MODEL_NOT_FOUND_STREAK_LIMIT + 1);
    expect(isDayBench(benchRow(route.platform, route.modelId, route.keyId))).toBe(false);
  });

  it.each([
    ['current', '0 endpoints out of 1 requested are available matching your guardrail restrictions and data policy. We removed them for the following reasons (an endpoint may have matched multiple reasons):\nFree model training violation (guardrail): 1 endpoint excluded; configurable at https://openrouter.ai/workspaces/default/guardrails'],
    ['earlier', 'No endpoints available matching your guardrail restrictions and data policy. Configure: https://openrouter.ai/settings/privacy'],
  ])('an OpenRouter account-policy 404 (%s wording) does not feed the streak', (_wording, message) => {
    // The account's privacy or guardrail settings exclude the model. It is not
    // gone, and it answers again as soon as the user changes the setting.
    const route = fakeRoute({ platform: 'openrouter' });
    const policy404 = () => Object.assign(new Error(`OpenRouter API error 404: ${message}`), { status: 404 });
    failOnLiveKey(route, policy404(), MODEL_NOT_FOUND_STREAK_LIMIT + 1);
    expect(isDayBench(benchRow(route.platform, route.modelId, route.keyId))).toBe(false);
  });

  it('an OpenRouter dead-model 404 ("No endpoints found for <model>") still feeds the streak', () => {
    const route = fakeRoute({ platform: 'openrouter', modelId: 'arcee-ai/trinity-large-preview:free' });
    const dead = () => Object.assign(
      new Error('OpenRouter API error 404: {"error":{"message":"No endpoints found for arcee-ai/trinity-large-preview:free.","code":404}}'),
      { status: 404 },
    );
    failOnLiveKey(route, dead(), MODEL_NOT_FOUND_STREAK_LIMIT);
    expect(isDayBench(benchRow(route.platform, route.modelId, route.keyId))).toBe(true);
  });

  it('honours the operator cooldown ceiling', () => {
    setCooldownCeilingMs(60 * 60 * 1000);
    const route = fakeRoute();
    failOnLiveKey(route, bare404(), MODEL_NOT_FOUND_STREAK_LIMIT);
    const row = benchRow(route.platform, route.modelId, route.keyId);
    expect(row).toBeDefined();
    expect(row!.expires_at_ms - row!.set_at_ms).toBeLessThanOrEqual(60 * 60 * 1000 + 1_000);
  });

  it('the operator "clear all" drops a streak in progress', () => {
    const route = fakeRoute();
    failOnLiveKey(route, bare404(), MODEL_NOT_FOUND_STREAK_LIMIT - 1);
    clearModelFailureWindows();
    failOnLiveKey(route, bare404(), 1);
    expect(isDayBench(benchRow(route.platform, route.modelId, route.keyId))).toBe(false);
  });

  it('a passing key probe lifts the bench after about half its life; a still-missing model re-benches', async () => {
    const route = fakeRoute();
    const t0 = Date.now();
    failOnLiveKey(route, bare404(), MODEL_NOT_FOUND_STREAK_LIMIT);
    // The probe validates the KEY, not the model, so it passes for a healthy
    // key behind a removed model: the day bench is lifted at about half its
    // life, and the dead model benches again after another streak.
    const valid: KeyProbeOutcome = 'valid';
    const probe = vi.fn(async (_keyId: number) => valid);
    const noJitter = () => 0;

    const early = await runCooldownProbePass({ now: t0 + 6 * 60 * 60 * 1000, probe, jitter: noJitter });
    expect(early.clearedCooldowns).toBe(0); // 25% served: not ripe
    expect(benchRow(route.platform, route.modelId, route.keyId)).toBeDefined();

    // First sighting at ripeness schedules the probe (restart stagger); the
    // next pass probes and clears.
    const ripeAt = t0 + 12 * 60 * 60 * 1000 + 60_000;
    await runCooldownProbePass({ now: ripeAt, probe, jitter: noJitter }); // seed
    const ripe = await runCooldownProbePass({ now: ripeAt, probe, jitter: noJitter });
    expect(ripe.probedKeyIds).toEqual([route.keyId]);
    expect(ripe.clearedCooldowns).toBe(1);
    expect(benchRow(route.platform, route.modelId, route.keyId)).toBeUndefined();

    failOnLiveKey(route, bare404(), MODEL_NOT_FOUND_STREAK_LIMIT);
    expect(isDayBench(benchRow(route.platform, route.modelId, route.keyId))).toBe(true);
  });
});
