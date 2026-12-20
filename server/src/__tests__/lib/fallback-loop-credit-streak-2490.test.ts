import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

// Issue #2490: an EMPTY wallet 402s on every model, and the per-route 402
// bench (#2309) then walks the key's whole catalog one dead hop at a time
// (491 x 402 on 380 models in 16.5 h, 0 successes). A streak of 402s on many
// models with no success on the key escalates to a key-wide bench; any
// success resets it, so a key that still serves keeps the per-route default.

vi.mock('../../services/health.js', () => ({
  checkKeyHealth: vi.fn(),
  markKeyHealthyFromRequest: vi.fn(),
}));

import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import {
  newFallbackState,
  recordRetryableFailure,
  recordUpstreamSuccess,
  resetModelFailureWindows,
  resetKeyCreditStreaks,
  clearModelFailureWindows,
  KEY_CREDIT_STREAK_MIN_ERRORS,
  KEY_CREDIT_STREAK_MIN_SPAN_MS,
  KEY_CREDIT_STREAK_WINDOW_MS,
  type FallbackState,
} from '../../lib/fallback-loop.js';
import {
  isOnCooldown,
  getActiveCooldownsForKeys,
  clearCooldownsForKey,
  resetKeyLocalityCache,
  PAYMENT_REQUIRED_COOLDOWN_MS,
} from '../../services/ratelimit.js';
import type { RouteResult } from '../../services/router.js';

type Model = { id: number; model_id: string };

let keyA = 0;
let keyB = 0;
let customOwner = 0;
let customSibling = 0;
let ehModels: Model[] = [];
let customModels: Model[] = [];

function insertKey(platform: string, label: string, baseUrl: string | null = null): number {
  const { encrypted, iv, authTag } = encrypt(`test-${label}`);
  const info = getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
    VALUES (?, ?, ?, ?, ?, 'healthy', 1, ?)
  `).run(platform, label, encrypted, iv, authTag, baseUrl);
  return Number(info.lastInsertRowid);
}

function insertModels(platform: string, ids: string[], keyId: number | null = null): Model[] {
  const ins = getDb().prepare(
    'INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, enabled, key_id) VALUES (?, ?, ?, 50, 5, 1, ?)',
  );
  for (const id of ids) ins.run(platform, id, id, keyId);
  return getDb().prepare(
    `SELECT id, model_id FROM models WHERE platform = ? AND enabled = 1 AND model_id IN (${ids.map(() => '?').join(', ')}) ORDER BY id`,
  ).all(platform, ...ids) as Model[];
}

function routeFor(platform: string, model: Model, keyId: number): RouteResult {
  return {
    provider: {} as any,
    modelId: model.model_id,
    modelDbId: model.id,
    apiKey: 'k',
    keyId,
    platform,
    displayName: model.model_id,
    rpdLimit: null,
    tpdLimit: null,
  };
}

const EMPTY_402 = () => Object.assign(
  new Error('Custom API error 402: Insufficient balance. Please top up your account.'),
  { status: 402 },
);
const TIER_403 = () => Object.assign(
  new Error('ElectronHub API error 403: This model is not available on your plan.'),
  { status: 403 },
);

const T0 = Date.now();
const STEP = Math.ceil(KEY_CREDIT_STREAK_MIN_SPAN_MS / (KEY_CREDIT_STREAK_MIN_ERRORS - 1));

/** One 402 per model (as routing would: the failed route is benched, so the
 *  next request lands on a sibling model), each in its own request. */
function fail402(platform: string, models: Model[], keyId: number, times: number[]): FallbackState {
  let state = newFallbackState();
  times.forEach((at, i) => {
    state = newFallbackState();
    recordRetryableFailure(routeFor(platform, models[i % models.length]!, keyId), EMPTY_402(), state, at);
  });
  return state;
}

function benchedModels(platform: string, keyId: number): string[] {
  return (getActiveCooldownsForKeys([keyId]).get(keyId) ?? [])
    .filter(c => c.platform === platform)
    .map(c => c.modelId)
    .sort();
}

function spread(n: number, step = STEP): number[] {
  return Array.from({ length: n }, (_, i) => T0 + i * step);
}

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  const db = getDb();
  db.prepare('DELETE FROM api_keys').run();
  keyA = insertKey('electronhub', 'key-a');
  keyB = insertKey('electronhub', 'key-b');
  customOwner = insertKey('custom', 'wallet-owner', 'https://relay.example/v1');
  customSibling = insertKey('custom', 'wallet-sibling', 'https://relay.example/v1');
  resetKeyLocalityCache();
  ehModels = insertModels('electronhub', ['eh-1', 'eh-2', 'eh-3', 'eh-4', 'eh-5', 'eh-6', 'eh-7', 'eh-8']);
  customModels = insertModels('custom', ['relay-1', 'relay-2', 'relay-3', 'relay-4', 'relay-5', 'relay-6'], customOwner);
});

beforeEach(() => {
  // clearCooldownsForKey reaches the in-memory mirror too; rows alone do not.
  for (const id of [keyA, keyB, customOwner, customSibling]) clearCooldownsForKey(id);
  getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
  resetModelFailureWindows();
  resetKeyCreditStreaks();
});

const allIds = (models: Model[]) => models.map(m => m.model_id).sort();

describe('empty-wallet streak escalates to a key-wide bench (#2490)', () => {
  it('benches the key on every model once 402s pile up on many models with no success', () => {
    const times = spread(KEY_CREDIT_STREAK_MIN_ERRORS);
    // One short of the threshold: still per-route only.
    fail402('electronhub', ehModels, keyA, times.slice(0, -1));
    expect(benchedModels('electronhub', keyA)).toEqual(allIds(ehModels.slice(0, KEY_CREDIT_STREAK_MIN_ERRORS - 1)));

    const state = newFallbackState();
    const last = ehModels[KEY_CREDIT_STREAK_MIN_ERRORS - 1]!;
    recordRetryableFailure(routeFor('electronhub', last, keyA), EMPTY_402(), state, times.at(-1)!);

    expect(benchedModels('electronhub', keyA)).toEqual(allIds(ehModels));
    for (const m of ehModels) {
      expect(isOnCooldown('electronhub', m.model_id, keyA), m.model_id).toBe(true);
      // Ruled out for the rest of THIS request too.
      if (m.model_id !== last.model_id) {
        expect(state.skipKeys.has(`electronhub:${m.model_id}:${keyA}`), m.model_id).toBe(true);
      }
    }
    const rows = getActiveCooldownsForKeys([keyA]).get(keyA) ?? [];
    for (const r of rows) {
      expect(r.source).toBe('credit');
      expect(r.expiresAtMs - Date.now()).toBeGreaterThan(PAYMENT_REQUIRED_COOLDOWN_MS - 60_000);
    }
    // A sibling key is another wallet: untouched.
    expect(benchedModels('electronhub', keyB)).toEqual([]);
    // The platform stays in play for the sibling key.
    expect(state.skipPlatforms.has('electronhub')).toBe(false);
  });

  it('a key that serves between its 402s never escalates', () => {
    const times = spread(KEY_CREDIT_STREAK_MIN_ERRORS * 3, STEP / 2);
    times.forEach((at, i) => {
      // eh-8 is the cheap model that serves; the rest 402.
      const model = ehModels[i % (ehModels.length - 1)]!;
      if (i % 3 === 2) {
        // A cheap model on the same wallet still serves.
        recordUpstreamSuccess(routeFor('electronhub', ehModels.at(-1)!, keyA), 10, newFallbackState());
      } else {
        recordRetryableFailure(routeFor('electronhub', model, keyA), EMPTY_402(), newFallbackState(), at);
      }
    });
    expect(isOnCooldown('electronhub', ehModels.at(-1)!.model_id, keyA)).toBe(false);
  });

  it('a success resets the streak', () => {
    const times = spread(KEY_CREDIT_STREAK_MIN_ERRORS * 2 - 1);
    fail402('electronhub', ehModels, keyA, times.slice(0, KEY_CREDIT_STREAK_MIN_ERRORS - 1));
    recordUpstreamSuccess(routeFor('electronhub', ehModels.at(-1)!, keyA), 10, newFallbackState());
    clearCooldownsForKey(keyA);

    // Four more after the success: below the threshold again.
    const after = times.slice(KEY_CREDIT_STREAK_MIN_ERRORS - 1, KEY_CREDIT_STREAK_MIN_ERRORS * 2 - 2);
    fail402('electronhub', ehModels, keyA, after);
    expect(benchedModels('electronhub', keyA)).toHaveLength(KEY_CREDIT_STREAK_MIN_ERRORS - 1);

    // The fifth since the success escalates.
    recordRetryableFailure(routeFor('electronhub', ehModels[6]!, keyA), EMPTY_402(), newFallbackState(), times.at(-1)!);
    expect(benchedModels('electronhub', keyA)).toEqual(allIds(ehModels));
  });

  it('a burst inside one request (shorter than the minimum span) does not bench a working key', () => {
    const state = newFallbackState();
    for (let i = 0; i < 6; i++) {
      recordRetryableFailure(routeFor('electronhub', ehModels[i]!, keyA), EMPTY_402(), state, T0 + i * 1000);
    }
    expect(benchedModels('electronhub', keyA)).toEqual(allIds(ehModels.slice(0, 6)));
    expect(isOnCooldown('electronhub', ehModels[7]!.model_id, keyA)).toBe(false);
  });

  it('402s on fewer than three distinct models do not escalate', () => {
    const two = ehModels.slice(0, 2);
    fail402('electronhub', two, keyA, spread(KEY_CREDIT_STREAK_MIN_ERRORS + 2));
    expect(benchedModels('electronhub', keyA)).toEqual(allIds(two));
  });

  it('402s older than the window drop out of the streak', () => {
    const step = Math.ceil(KEY_CREDIT_STREAK_WINDOW_MS / 2);
    fail402('electronhub', ehModels, keyA, spread(KEY_CREDIT_STREAK_MIN_ERRORS + 1, step));
    expect(isOnCooldown('electronhub', ehModels.at(-1)!.model_id, keyA)).toBe(false);
  });

  it('tier 403s do not count toward the wallet streak', () => {
    spread(KEY_CREDIT_STREAK_MIN_ERRORS + 1).forEach((at, i) => {
      recordRetryableFailure(routeFor('electronhub', ehModels[i]!, keyA), TIER_403(), newFallbackState(), at);
    });
    expect(isOnCooldown('electronhub', ehModels.at(-1)!.model_id, keyA)).toBe(false);
  });

  it('the Router pressure "Clear all" drops pending streaks', () => {
    const times = spread(KEY_CREDIT_STREAK_MIN_ERRORS);
    fail402('electronhub', ehModels, keyA, times.slice(0, -1));
    clearModelFailureWindows();
    recordRetryableFailure(routeFor('electronhub', ehModels[5]!, keyA), EMPTY_402(), newFallbackState(), times.at(-1)!);
    expect(isOnCooldown('electronhub', ehModels.at(-1)!.model_id, keyA)).toBe(false);
  });

  it('a custom key benches the endpoint models it shares with a sibling key', () => {
    // Models belong to the owner key; the sibling key on the same base_url
    // routes them too (#619), so its bench must cover them.
    fail402('custom', customModels, customSibling, spread(KEY_CREDIT_STREAK_MIN_ERRORS));
    expect(benchedModels('custom', customSibling)).toEqual(allIds(customModels));
    expect(benchedModels('custom', customOwner)).toEqual([]);
  });
});
