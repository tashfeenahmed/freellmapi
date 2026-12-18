import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

// Issue #2402: a bare 404 model_not_found (no end-of-life or "gone" wording)
// produces no retirement signal, so a removed model stayed enabled forever:
// skipped for one request, benched ~90s by the transient ladder, and routed
// again on the next request, every request. The fix counts consecutive
// model_not_found failures per route (like the truncation streak, #1218) and
// benches the route for a full day once the streak reaches the limit. A
// passing KEY probe (which does not check the model) lifts the bench at about
// half its life; a still-missing model re-benches. The bench also expires on
// its own.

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
  MODEL_NOT_FOUND_STREAK_LIMIT,
  MODEL_NOT_FOUND_BENCH_MS,
} from '../../lib/fallback-loop.js';
import { runCooldownProbePass, resetCooldownProbeState } from '../../services/cooldown-probe.js';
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

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
});

beforeEach(() => {
  getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
  resetModelNotFoundStreaks();
  resetCooldownProbeState();
});

describe('repeated bare model_not_found benches the route for a day (#2402)', () => {
  it('benches for a full day once the streak reaches the limit', () => {
    const route = fakeRoute();
    for (let i = 0; i < MODEL_NOT_FOUND_STREAK_LIMIT; i++) fail(route, bare404());
    const row = benchRow(route.platform, route.modelId, route.keyId);
    expect(row).toBeDefined();
    expect(row!.source).toBe('heuristic');
    // The day bench must be REAL distance over the ~90s transient ladder:
    // without it the very next request routes to the dead model again.
    expect(row!.expires_at_ms - row!.set_at_ms).toBeGreaterThanOrEqual(MODEL_NOT_FOUND_BENCH_MS - 60_000);
  });

  it('does not bench before the streak reaches the limit', () => {
    const route = fakeRoute();
    for (let i = 0; i < MODEL_NOT_FOUND_STREAK_LIMIT - 1; i++) fail(route, bare404());
    const row = benchRow(route.platform, route.modelId, route.keyId);
    // A transient bench may exist; the day bench may not.
    expect(row == null || row.expires_at_ms - row.set_at_ms < MODEL_NOT_FOUND_BENCH_MS - 60_000).toBe(true);
  });

  it('a success on the route resets the streak', () => {
    const route = fakeRoute();
    for (let i = 0; i < MODEL_NOT_FOUND_STREAK_LIMIT - 1; i++) fail(route, bare404());
    recordUpstreamSuccess(route, 0);
    for (let i = 0; i < MODEL_NOT_FOUND_STREAK_LIMIT - 1; i++) fail(route, bare404());
    const row = benchRow(route.platform, route.modelId, route.keyId);
    expect(row == null || row.expires_at_ms - row.set_at_ms < MODEL_NOT_FOUND_BENCH_MS - 60_000).toBe(true);
    // ...and one more failure now tips it over.
    fail(route, bare404());
    const later = benchRow(route.platform, route.modelId, route.keyId);
    expect(later).toBeDefined();
    expect(later!.expires_at_ms - later!.set_at_ms).toBeGreaterThanOrEqual(MODEL_NOT_FOUND_BENCH_MS - 60_000);
  });

  it('a different failure class in between breaks the streak', () => {
    const route = fakeRoute();
    for (let i = 0; i < MODEL_NOT_FOUND_STREAK_LIMIT - 1; i++) fail(route, bare404());
    fail(route, upstream500());
    for (let i = 0; i < MODEL_NOT_FOUND_STREAK_LIMIT - 1; i++) fail(route, bare404());
    const row = benchRow(route.platform, route.modelId, route.keyId);
    expect(row == null || row.expires_at_ms - row.set_at_ms < MODEL_NOT_FOUND_BENCH_MS - 60_000).toBe(true);
  });

  it('a 410 end-of-life answer does not feed the streak (retirement owns it)', () => {
    const route = fakeRoute();
    for (let i = 0; i < MODEL_NOT_FOUND_STREAK_LIMIT + 1; i++) fail(route, gone410());
    const row = benchRow(route.platform, route.modelId, route.keyId);
    expect(row == null || row.expires_at_ms - row.set_at_ms < MODEL_NOT_FOUND_BENCH_MS - 60_000).toBe(true);
  });

  it('a 404 with gone wording does not feed the streak (corroboration owns it)', () => {
    const route = fakeRoute();
    const goneWorded = () => Object.assign(
      new Error('Fake API error 404: model ghost-model is no longer available'),
      { status: 404 },
    );
    for (let i = 0; i < MODEL_NOT_FOUND_STREAK_LIMIT + 1; i++) fail(route, goneWorded());
    const row = benchRow(route.platform, route.modelId, route.keyId);
    expect(row == null || row.expires_at_ms - row.set_at_ms < MODEL_NOT_FOUND_BENCH_MS - 60_000).toBe(true);
  });

  it('sibling keys keep separate streaks', () => {
    const a = fakeRoute();
    const b = fakeRoute();
    for (let i = 0; i < MODEL_NOT_FOUND_STREAK_LIMIT - 1; i++) fail(a, bare404());
    for (let i = 0; i < MODEL_NOT_FOUND_STREAK_LIMIT; i++) fail(b, bare404());
    const rowA = benchRow(a.platform, a.modelId, a.keyId);
    const rowB = benchRow(b.platform, b.modelId, b.keyId);
    expect(rowA == null || rowA.expires_at_ms - rowA.set_at_ms < MODEL_NOT_FOUND_BENCH_MS - 60_000).toBe(true);
    expect(rowB).toBeDefined();
    expect(rowB!.expires_at_ms - rowB.set_at_ms).toBeGreaterThanOrEqual(MODEL_NOT_FOUND_BENCH_MS - 60_000);
  });

  it('a request-shape 404 (OpenRouter "no endpoints found") does not feed the streak', () => {
    // The wording depends on the REQUEST (tools, images, parameters, data
    // policy), not on the model being gone. A tools-heavy client would
    // otherwise bench a model that serves plain chat perfectly.
    const route = fakeRoute({ platform: 'openrouter' });
    const shape404 = () => Object.assign(
      new Error('OpenRouter API error 404: {"error":{"message":"No endpoints found that support tool use. To learn more about provider routing, ..."}}'),
      { status: 404 },
    );
    for (let i = 0; i < MODEL_NOT_FOUND_STREAK_LIMIT + 1; i++) fail(route, shape404());
    const row = benchRow(route.platform, route.modelId, route.keyId);
    expect(row == null || row.expires_at_ms - row.set_at_ms < MODEL_NOT_FOUND_BENCH_MS - 60_000).toBe(true);
  });

  it('an OpenRouter dead-model 404 ("No endpoints found for <model>") still feeds the streak', () => {
    // The narrow exclusion must not swallow the delisted/paid-moved wording:
    // this is the exact #2402 symptom on the platform where it happens most.
    const route = fakeRoute({ platform: 'openrouter', modelId: 'arcee-ai/trinity-large-preview:free' });
    const dead = () => Object.assign(
      new Error('OpenRouter API error 404: {"error":{"message":"No endpoints found for arcee-ai/trinity-large-preview:free.","code":404}}'),
      { status: 404 },
    );
    for (let i = 0; i < MODEL_NOT_FOUND_STREAK_LIMIT; i++) fail(route, dead());
    const row = benchRow(route.platform, route.modelId, route.keyId);
    expect(row).toBeDefined();
    expect(row!.expires_at_ms - row!.set_at_ms).toBeGreaterThanOrEqual(MODEL_NOT_FOUND_BENCH_MS - 60_000);
  });

  it('a passing key probe lifts the bench after about half its life; a still-missing model re-benches', async () => {
    const route = fakeRoute();
    const t0 = Date.now();
    for (let i = 0; i < MODEL_NOT_FOUND_STREAK_LIMIT; i++) fail(route, bare404());
    // The probe validates the KEY, not the model, so it always passes for a
    // healthy key behind a removed model. Pin what that actually means: the
    // day bench is lifted at about half its life, and the dead model simply
    // benches again after 3 more misses.
    const valid: KeyProbeOutcome = 'valid';
    const probe = vi.fn(async (_keyId: number) => valid);
    const noJitter = () => 0;

    const early = await runCooldownProbePass({ now: t0 + 6 * 60 * 60 * 1000, probe, jitter: noJitter });
    expect(early.clearedCooldowns).toBe(0); // 25% served — not ripe
    expect(benchRow(route.platform, route.modelId, route.keyId)).toBeDefined();

    // First sighting at ripeness schedules the probe (restart stagger); the
    // next pass probes and clears.
    const ripeAt = t0 + 12 * 60 * 60 * 1000 + 60_000;
    await runCooldownProbePass({ now: ripeAt, probe, jitter: noJitter }); // seed
    const ripe = await runCooldownProbePass({ now: ripeAt, probe, jitter: noJitter });
    expect(ripe.probedKeyIds).toEqual([route.keyId]);
    expect(ripe.clearedCooldowns).toBe(1);
    expect(benchRow(route.platform, route.modelId, route.keyId)).toBeUndefined();

    // The model is still missing: three more bare 404s bench it again.
    for (let i = 0; i < MODEL_NOT_FOUND_STREAK_LIMIT; i++) fail(route, bare404());
    const rebenned = benchRow(route.platform, route.modelId, route.keyId);
    expect(rebenned).toBeDefined();
    expect(rebenned!.expires_at_ms - rebenned!.set_at_ms).toBeGreaterThanOrEqual(MODEL_NOT_FOUND_BENCH_MS - 60_000);
  });
});