import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';

// Issue #2271 item 5: a KEY- or ACCOUNT-scoped failure (402 out of credits, a
// suspended account, an invalid key) says nothing about the model. It must not
// feed the model's failure window: three broke keys answering 402 on one model
// used to bench that model on a healthy fourth key for MODEL_FAILURE_COOLDOWN_MS,
// and to demote the model in the scorer. Model-scoped failures (5xx, a 403 for
// the model's tier, empty completions) must still sink the model on every key.

vi.mock('../../services/health.js', () => ({
  checkKeyHealth: vi.fn().mockResolvedValue('invalid'),
  markKeyHealthyFromRequest: vi.fn(),
}));

import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import {
  newFallbackState,
  recordRetryableFailure,
  recordAuthFailure,
  MODEL_FAILURE_COOLDOWN_MS,
  MODEL_FAILURE_THRESHOLD,
  resetModelFailureWindows,
} from '../../lib/fallback-loop.js';
import { isKeyScopedFailure } from '../../lib/error-classify.js';
import {
  getActiveCooldownsForKeys,
  isOnCooldown,
  clearCooldownsForKey,
  resetKeyLocalityCache,
} from '../../services/ratelimit.js';
import { getAllPenalties, routeRequest, clearAllPenalties, type RouteResult } from '../../services/router.js';

const PLATFORM = 'groq';
let keys: number[] = [];
let models: { id: number; model_id: string }[] = [];
let healthyKey = 0;

function insertKey(label: string): number {
  const { encrypted, iv, authTag } = encrypt(`test-${label}`);
  const info = getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, ?, ?, ?, ?, 'healthy', 1)
  `).run(PLATFORM, label, encrypted, iv, authTag);
  return Number(info.lastInsertRowid);
}

function routeFor(model: { id: number; model_id: string }, keyId: number, platform = PLATFORM): RouteResult {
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

const PAYMENT_402 = () => Object.assign(new Error('Groq API error 402: Payment required'), { status: 402 });
// An empty wallet worded as a 429 (OpenAI insufficient_quota) and as a 403
// (new-api relays): still the account, whatever the status says.
const QUOTA_429 = () => Object.assign(new Error('Groq API error 429: insufficient_quota'), { status: 429 });
const WALLET_403 = () => Object.assign(new Error('Groq API error 403: insufficient user quota'), { status: 403 });
const SUSPENDED = () => Object.assign(
  new Error('Groq API error 403: The Free plan is temporarily disabled due to abuse.'),
  { status: 403 },
);
const INVALID_KEY = () => Object.assign(new Error('Groq API error 401: Invalid API key'), { status: 401 });
const UPSTREAM_500 = () => Object.assign(new Error('Groq API error 500: upstream'), { status: 500 });
const TIER_403 = () => Object.assign(
  new Error('Groq API error 403: model is not available on the free tier'),
  { status: 403 },
);
const EMPTY = () => new Error('empty completion from upstream');

/** The model's cooldown on `keyId`, if any. */
function cooldownFor(model: { id: number; model_id: string }, keyId: number) {
  return getActiveCooldownsForKeys([keyId])
    .get(keyId)
    ?.find(c => c.platform === PLATFORM && c.modelId === model.model_id);
}

function penaltyFor(modelDbId: number) {
  return getAllPenalties().find(p => p.modelDbId === modelDbId);
}

/** One failure per broke key, each a separate request, on the first model. */
function failOnEveryBrokeKey(err: () => Error): void {
  for (const keyId of keys.filter(k => k !== healthyKey)) {
    recordRetryableFailure(routeFor(models[0], keyId), err(), newFallbackState());
  }
}

/** The healthy key still serves the model: routing picks it. */
function expectHealthyKeyServes(): void {
  expect(isOnCooldown(PLATFORM, models[0].model_id, healthyKey)).toBe(false);
  const others = new Set(
    (getDb().prepare('SELECT id FROM models WHERE id <> ?').all(models[0].id) as { id: number }[]).map(r => r.id),
  );
  const route = routeRequest(1000, undefined, models[0].id, false, false, others);
  expect(route.modelDbId).toBe(models[0].id);
  expect(route.keyId).toBe(healthyKey);
  route.release?.();
}

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  const db = getDb();
  db.prepare('DELETE FROM api_keys').run();
  keys = ['a', 'b', 'c', 'd'].map(l => insertKey(`key-${l}`));
  healthyKey = keys[3];
  resetKeyLocalityCache();
  models = db.prepare(
    'SELECT id, model_id FROM models WHERE platform = ? AND enabled = 1 ORDER BY id LIMIT 2',
  ).all(PLATFORM) as { id: number; model_id: string }[];
  expect(models.length).toBe(2);
  expect(MODEL_FAILURE_THRESHOLD).toBe(3);
});

beforeEach(() => {
  for (const k of keys) clearCooldownsForKey(k);
  resetModelFailureWindows();
  clearAllPenalties();
  delete process.env.ROUTER_PROVIDER_MOMENT_ATTRIBUTION;
});

afterEach(() => {
  delete process.env.ROUTER_PROVIDER_MOMENT_ATTRIBUTION;
});

describe('isKeyScopedFailure', () => {
  it('matches out-of-credits, suspended-account and invalid-key errors', () => {
    for (const err of [PAYMENT_402(), QUOTA_429(), WALLET_403(), SUSPENDED(), INVALID_KEY()]) {
      expect(isKeyScopedFailure(err), err.message).toBe(true);
    }
  });

  it('leaves model-scoped and provider-moment failures alone', () => {
    const notFound = Object.assign(new Error('Groq API error 404: model not found'), { status: 404 });
    const tooLarge = Object.assign(new Error('Groq API error 413: Request too large'), { status: 413 });
    const plain429 = Object.assign(new Error('Groq API error 429: rate limit exceeded'), { status: 429 });
    for (const err of [UPSTREAM_500(), TIER_403(), EMPTY(), notFound, tooLarge, plain429]) {
      expect(isKeyScopedFailure(err), err.message).toBe(false);
    }
  });
});

describe.each([
  ['off', undefined],
  ['on', '1'],
])('key-scoped failures with provider-moment attribution %s', (_label, attribution) => {
  beforeEach(() => {
    if (attribution) process.env.ROUTER_PROVIDER_MOMENT_ATTRIBUTION = attribution;
  });

  it.each([
    ['402 payment required', PAYMENT_402],
    ['429 insufficient_quota', QUOTA_429],
    ['403 insufficient user quota', WALLET_403],
    ['403 account suspended', SUSPENDED],
    ['401 invalid key reaching the retryable path', INVALID_KEY],
  ])('three keys answering %s do not bench the model on a healthy fourth key', (_name, err) => {
    failOnEveryBrokeKey(err);

    // Each broke key is still benched (on this model at least).
    for (const keyId of keys.filter(k => k !== healthyKey)) {
      expect(isOnCooldown(PLATFORM, models[0].model_id, keyId)).toBe(true);
    }
    expect(cooldownFor(models[0], healthyKey)).toBeUndefined();
    expect(penaltyFor(models[0].id)).toBeUndefined();
    expectHealthyKeyServes();
  });

  it('three 401s through recordAuthFailure do not bench the model on a healthy key', () => {
    for (const keyId of keys.filter(k => k !== healthyKey)) {
      recordAuthFailure(routeFor(models[0], keyId), newFallbackState());
    }
    expect(cooldownFor(models[0], healthyKey)).toBeUndefined();
    expect(penaltyFor(models[0].id)).toBeUndefined();
    expectHealthyKeyServes();
  });

  it('a key-scoped failure does not count toward a later model-scoped streak', () => {
    failOnEveryBrokeKey(PAYMENT_402);
    // Two model-scoped failures: under the threshold on their own.
    recordRetryableFailure(routeFor(models[0], healthyKey), EMPTY(), newFallbackState());
    recordRetryableFailure(routeFor(models[0], healthyKey), EMPTY(), newFallbackState());
    const cd = cooldownFor(models[0], keys[0]);
    // keys[0] holds its own credit bench; the model bench (10 min) would be
    // shorter than that and is never written over it. What matters is the
    // healthy key: no model-wide bench reached it.
    expect(cd).toBeDefined();
    const healthy = cooldownFor(models[0], healthyKey);
    expect(healthy === undefined || healthy.remainingMs < MODEL_FAILURE_COOLDOWN_MS / 2).toBe(true);
  });
});

describe('request-scoped model skip', () => {
  it('a wallet 403 rules out the key, not the model, for the rest of the request', () => {
    const state = newFallbackState();
    recordRetryableFailure(routeFor(models[0], keys[0]), WALLET_403(), state);
    expect(state.skipModels.has(models[0].id)).toBe(false);
    expect(state.skipKeys.has(`${PLATFORM}:${models[0].model_id}:${keys[0]}`)).toBe(true);
  });

  it('a tier 403 still rules the model out for the rest of the request', () => {
    const state = newFallbackState();
    recordRetryableFailure(routeFor(models[0], keys[0]), TIER_403(), state);
    expect(state.skipModels.has(models[0].id)).toBe(true);
  });
});

describe('model-scoped failures still bench the model on every key', () => {
  it.each([
    ['403 model forbidden for this tier', TIER_403],
    ['empty completion', EMPTY],
  ])('three %s failures bench the model on the healthy key too', (_name, err) => {
    failOnEveryBrokeKey(err);
    const cd = cooldownFor(models[0], healthyKey);
    expect(cd).toBeDefined();
    expect(cd!.remainingMs).toBeGreaterThan(MODEL_FAILURE_COOLDOWN_MS / 2);
  });

  it('attribution off: three 5xx failures bench the model on every key', () => {
    failOnEveryBrokeKey(UPSTREAM_500);
    const cd = cooldownFor(models[0], healthyKey);
    expect(cd).toBeDefined();
    expect(cd!.remainingMs).toBeGreaterThan(MODEL_FAILURE_COOLDOWN_MS / 2);
  });

  it('attribution on: three 5xx failures are provider moments and bench nothing model-wide', () => {
    process.env.ROUTER_PROVIDER_MOMENT_ATTRIBUTION = '1';
    failOnEveryBrokeKey(UPSTREAM_500);
    expect(cooldownFor(models[0], healthyKey)).toBeUndefined();
  });
});

describe('APINex daily check-in is unchanged', () => {
  const CHECKIN = () => Object.assign(
    new Error('APINex API error 402: Daily check-in required to use free models.'),
    { status: 402 },
  );

  it('three check-in 402s neither bench the model model-wide nor demote it', () => {
    // A fake APINex model id: the bench path only needs the route.
    const model = { id: 880001, model_id: 'free/check-in-model' };
    for (const keyId of [880001, 880002, 880003]) {
      recordRetryableFailure(routeFor(model, keyId, 'apinex'), CHECKIN(), newFallbackState());
      expect(isOnCooldown('apinex', model.model_id, keyId)).toBe(true);
    }
    expect(isOnCooldown('apinex', model.model_id, 880004)).toBe(false);
    expect(penaltyFor(model.id)).toBeUndefined();
  });
});
