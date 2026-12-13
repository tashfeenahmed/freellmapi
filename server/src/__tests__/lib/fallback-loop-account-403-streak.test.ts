import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { createRequire } from 'node:module';

// Cross-model 403 streak: a relay that banned the ACCOUNT answers every model
// behind the key with a bare `403: Forbidden`. No wording names the plan, so
// the account-suspension classifier cannot see it, and the per-model tier bench
// burns one candidate at a time — the 2026-12-13 patrol saw a single request
// walk 20 candidates after 40 tries on a 131-model catalog. Distinct models
// forbidden inside the window are the evidence; three of them sink the key.

vi.mock('../../services/health.js', () => ({
  checkKeyHealth: vi.fn(),
  markKeyHealthyFromRequest: vi.fn(),
}));

import { initDb, getDb } from '../../db/index.js';
import { nodeSqliteFactory } from '../../db/node-sqlite.js';

// node:sqlite ships in Node 22.13+. On CI's Node 20 leg the built-in module is
// absent, so fall back to the default better-sqlite3 factory there.
const hasNodeSqlite = (() => {
  try {
    createRequire(import.meta.url)('node:sqlite');
    return true;
  } catch {
    return false;
  }
})();
import { encrypt } from '../../lib/crypto.js';
import {
  newFallbackState,
  recordRetryableFailure,
  recordUpstreamSuccess,
  cooldownDecisionForError,
  resetModelFailureWindows,
  resetForbiddenStreaks,
  FORBIDDEN_MODEL_STREAK_LIMIT,
  FORBIDDEN_STREAK_WINDOW_MS,
} from '../../lib/fallback-loop.js';
import {
  isOnCooldown,
  clearCooldownsForKey,
  resetKeyLocalityCache,
} from '../../services/ratelimit.js';
import type { RouteResult } from '../../services/router.js';

const PLATFORM = 'groq';
let keyA = 0;
let keyB = 0;
let models: { id: number; model_id: string }[] = [];

function insertKey(label: string): number {
  const { encrypted, iv, authTag } = encrypt(`test-${label}`);
  const info = getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, ?, ?, ?, ?, 'healthy', 1)
  `).run(PLATFORM, label, encrypted, iv, authTag);
  return Number(info.lastInsertRowid);
}

function routeFor(model: { id: number; model_id: string }, keyId: number): RouteResult {
  return {
    provider: {} as any,
    modelId: model.model_id,
    modelDbId: model.id,
    apiKey: 'k',
    keyId,
    platform: PLATFORM,
    displayName: model.model_id,
    rpdLimit: null,
    tpdLimit: null,
  };
}

// What a banned account looks like in the log: no plan, no account, no tier —
// just Forbidden. Must stay out of isAccountSuspendedError's wording net.
const BARE_403 = () => Object.assign(new Error('Upstream API error 403: Forbidden'), { status: 403 });

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:', hasNodeSqlite ? { factory: nodeSqliteFactory, ensureDir: false } : { ensureDir: false });
  const db = getDb();
  db.prepare('DELETE FROM api_keys').run();
  keyA = insertKey('key-a');
  keyB = insertKey('key-b');
  resetKeyLocalityCache();
  models = db.prepare(
    'SELECT id, model_id FROM models WHERE platform = ? AND enabled = 1 ORDER BY id'
  ).all(PLATFORM) as { id: number; model_id: string }[];
  expect(models.length).toBeGreaterThanOrEqual(FORBIDDEN_MODEL_STREAK_LIMIT + 1);
});

beforeEach(() => {
  clearCooldownsForKey(keyA);
  clearCooldownsForKey(keyB);
  resetModelFailureWindows();
  resetForbiddenStreaks();
});

describe('a bare 403 stays per-model until the streak is convincing', () => {
  it('benches only the offending model below the limit', () => {
    const state = newFallbackState();
    recordRetryableFailure(routeFor(models[0], keyA), BARE_403(), state);
    recordRetryableFailure(routeFor(models[1], keyA), BARE_403(), state);

    expect(isOnCooldown(PLATFORM, models[0].model_id, keyA)).toBe(true);
    expect(isOnCooldown(PLATFORM, models[1].model_id, keyA)).toBe(true);
    // Still no account verdict: the sibling the key never touched is routable.
    expect(isOnCooldown(PLATFORM, models[2].model_id, keyA)).toBe(false);
    expect(state.skipPlatforms.has(PLATFORM)).toBe(false);
    expect(cooldownDecisionForError(routeFor(models[0], keyA), BARE_403()).source).toBe('tier');
  });

  it('does not escalate on repeated 403s from ONE model', () => {
    const state = newFallbackState();
    for (let i = 0; i < FORBIDDEN_MODEL_STREAK_LIMIT + 1; i++) {
      recordRetryableFailure(routeFor(models[0], keyA), BARE_403(), state);
    }
    expect(isOnCooldown(PLATFORM, models[1].model_id, keyA)).toBe(false);
    expect(state.skipPlatforms.has(PLATFORM)).toBe(false);
  });

  it('sinks the key across the platform on the Nth distinct model', () => {
    const state = newFallbackState();
    for (let i = 0; i < FORBIDDEN_MODEL_STREAK_LIMIT; i++) {
      recordRetryableFailure(routeFor(models[i], keyA), BARE_403(), state);
    }
    for (const m of models) {
      expect(isOnCooldown(PLATFORM, m.model_id, keyA), m.model_id).toBe(true);
    }
    expect(state.skipPlatforms.has(PLATFORM)).toBe(true);
    // A sibling key on the same platform is untouched: the account is banned,
    // not the platform.
    for (const m of models) {
      expect(isOnCooldown(PLATFORM, m.model_id, keyB), m.model_id).toBe(false);
    }
  });

  it('forgets a model once it is served, so success breaks the streak', () => {
    const state = newFallbackState();
    recordRetryableFailure(routeFor(models[0], keyA), BARE_403(), state);
    recordRetryableFailure(routeFor(models[1], keyA), BARE_403(), state);
    // A served request on models[0] is counter-evidence for that model only.
    recordUpstreamSuccess(routeFor(models[0], keyA), 100, state);
    recordRetryableFailure(routeFor(models[0], keyA), BARE_403(), state);
    // Two distinct models again — not three.
    expect(isOnCooldown(PLATFORM, models[2].model_id, keyA)).toBe(false);
  });

  it('expires model 403s outside the window', () => {
    const state = newFallbackState();
    const t0 = Date.now();
    recordRetryableFailure(routeFor(models[0], keyA), BARE_403(), state, t0);
    recordRetryableFailure(routeFor(models[1], keyA), BARE_403(), state, t0);

    // Past the window the first two no longer count; two more are not three.
    const later = t0 + FORBIDDEN_STREAK_WINDOW_MS + 1_000;
    recordRetryableFailure(routeFor(models[2], keyA), BARE_403(), state, later);
    recordRetryableFailure(routeFor(models[3], keyA), BARE_403(), state, later);
    expect(state.skipPlatforms.has(PLATFORM)).toBe(false);
  });
});
