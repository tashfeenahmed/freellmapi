import { describe, it, expect, beforeAll, beforeEach } from 'vitest';

// #2466: Google still serves gemini-2.5-flash-lite to projects that used
// Gemini 2.5 before and answers every other project with 404 "This model ...
// is no longer available to new users". That is THIS key's account, not the
// model: it must never retire the model for the whole install, never rule the
// model out on sibling keys, and never count against the model. The per-key
// model_not_found streak (#2402) benches the key on that model instead.

import { initDb, getDb } from '../../db/index.js';
import {
  isAccountScopedModelNotFound,
  isKeyScopedFailure,
  isModelNotFoundError,
  modelRetirementSignal,
} from '../../lib/error-classify.js';
import {
  newFallbackState,
  recordRetryableFailure,
  recordUpstreamSuccess,
  resetModelNotFoundStreaks,
  MODEL_NOT_FOUND_STREAK_LIMIT,
  MODEL_NOT_FOUND_BENCH_MS,
} from '../../lib/fallback-loop.js';
import { noteModelRetirementSignal, resetModelRetirementObservations } from '../../services/model-retirement.js';
import { getCatalogModelTombstone } from '../../services/model-state.js';
import { failureAttributionFor } from '../../services/router.js';
import type { RouteResult } from '../../services/router.js';

// The body Google returns (discuss.ai.google.dev, Aug 2026), as the Google
// adapter words it.
const googleNewUsers = (model = 'gemini-2.5-flash-lite') => Object.assign(
  new Error(`Google API error 404: This model models/${model} is no longer available to new users. Please update your code to use a newer model for the latest features and improvements.`),
  { status: 404 },
);
const priorUsage = () => Object.assign(
  new Error('Google API error 404: Access to gemini-2.5-flash-lite requires prior Gemini 2.5 model usage.'),
  { status: 404 },
);
const plainGone404 = () => Object.assign(
  new Error('Some API error 404: model foo is no longer available'),
  { status: 404 },
);

let seq = 0;
function seedGoogleModel(modelId: string): number {
  const db = getDb();
  db.prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, enabled, source)
    VALUES ('google', ?, 'Gemini test', 50, 50, 1, 'catalog')
  `).run(modelId);
  const row = db.prepare("SELECT id FROM models WHERE platform = 'google' AND model_id = ?").get(modelId) as { id: number };
  db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, 999, 1)').run(row.id);
  return row.id;
}

function route(modelId: string, modelDbId: number, keyId: number): RouteResult {
  return {
    provider: {} as any, modelId, modelDbId, apiKey: 'k', keyId, keyLabel: null,
    platform: 'google', displayName: modelId, contextWindow: null, endpointScope: '',
    rpdLimit: null, tpdLimit: null,
  } as RouteResult;
}

function benchMs(modelId: string, keyId: number): number | null {
  const row = getDb().prepare(
    "SELECT expires_at_ms - set_at_ms AS ms FROM rate_limit_cooldowns WHERE platform = 'google' AND model_id = ? AND key_id = ?",
  ).get(modelId, keyId) as { ms: number } | undefined;
  return row?.ms ?? null;
}

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
});

beforeEach(() => {
  getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
  resetModelNotFoundStreaks();
  resetModelRetirementObservations();
});

describe('account-scoped model_not_found (#2466)', () => {
  it('classifies the Google new-users 404 as the key\'s failure, not a retirement', () => {
    for (const err of [googleNewUsers(), priorUsage()]) {
      expect(isModelNotFoundError(err)).toBe(true);
      expect(isAccountScopedModelNotFound(err)).toBe(true);
      expect(modelRetirementSignal(err)).toBeNull();
      expect(isKeyScopedFailure(err)).toBe(true);
      expect(failureAttributionFor(err)).toBe('key_scoped');
    }
  });

  it('keeps real retirements as they were', () => {
    expect(isAccountScopedModelNotFound(plainGone404())).toBe(false);
    expect(modelRetirementSignal(plainGone404())).toBe('probable');
    // A 410 is final whatever it says.
    const gone410 = Object.assign(new Error('API error 410: this model is no longer available to new users'), { status: 410 });
    expect(modelRetirementSignal(gone410)).toBe('definitive');
    const eol = Object.assign(new Error('API error 404: model x has reached its end of life'), { status: 404 });
    expect(modelRetirementSignal(eol)).toBe('definitive');
    // Not a model-not-found answer at all: nothing changes.
    const rateLimited = Object.assign(new Error('API error 429: not available to new users right now'), { status: 429 });
    expect(isAccountScopedModelNotFound(rateLimited)).toBe(false);
  });

  it('never retires the model for the install, however many requests see it', () => {
    const modelId = `gemini-2.5-flash-lite-${++seq}`;
    const modelDbId = seedGoogleModel(modelId);
    for (let i = 0; i < 5; i++) {
      expect(noteModelRetirementSignal({ modelDbId, platform: 'google', modelId }, googleNewUsers(modelId), {})).toBe(false);
    }
    expect(getCatalogModelTombstone(getDb(), 'chat', 'google', modelId)).toBeUndefined();
    const fc = getDb().prepare('SELECT enabled FROM fallback_config WHERE model_db_id = ?').get(modelDbId) as { enabled: number };
    expect(fc.enabled).toBe(1);
  });

  it('a plain "no longer available" 404 still retires after corroboration', () => {
    const modelId = `really-gone-${++seq}`;
    const modelDbId = seedGoogleModel(modelId);
    noteModelRetirementSignal({ modelDbId, platform: 'google', modelId }, plainGone404(), {});
    expect(noteModelRetirementSignal({ modelDbId, platform: 'google', modelId }, plainGone404(), {})).toBe(true);
    expect(getCatalogModelTombstone(getDb(), 'chat', 'google', modelId)?.source).toBe('upstream_eol');
  });

  it('leaves the model open to sibling keys for the rest of the request', () => {
    const modelId = `gemini-2.5-flash-lite-${++seq}`;
    const modelDbId = seedGoogleModel(modelId);
    const state = newFallbackState();
    recordRetryableFailure(route(modelId, modelDbId, 9101), googleNewUsers(modelId), state);
    expect(state.skipModels.has(modelDbId)).toBe(false);
    expect(state.skipKeys.has(`google:${modelId}:9101`)).toBe(true);
    // Not a stale-catalog signal either: it must not count toward skipping Google.
    expect(state.modelNotFoundPlatforms.get('google')?.size ?? 0).toBe(0);
  });

  it('a plain 404 still rules the model out for the request', () => {
    const modelId = `gone-${++seq}`;
    const modelDbId = seedGoogleModel(modelId);
    const state = newFallbackState();
    recordRetryableFailure(route(modelId, modelDbId, 9102), plainGone404(), state);
    expect(state.skipModels.has(modelDbId)).toBe(true);
  });

  it('benches the new key on the model for a day and leaves the old key alone', () => {
    const modelId = `gemini-2.5-flash-lite-${++seq}`;
    const modelDbId = seedGoogleModel(modelId);
    const newKey = route(modelId, modelDbId, 9201);
    const oldKey = route(modelId, modelDbId, 9202);
    for (let i = 0; i < MODEL_NOT_FOUND_STREAK_LIMIT; i++) {
      recordRetryableFailure(newKey, googleNewUsers(modelId), newFallbackState());
      // The same request fails over to another Gemini model on the new key.
      recordUpstreamSuccess(route('gemini-3.5-flash', modelDbId + 100_000, 9201), 0);
      // ...and the old key keeps serving the model.
      recordUpstreamSuccess(oldKey, 0);
    }
    expect(benchMs(modelId, 9201)).toBeGreaterThanOrEqual(MODEL_NOT_FOUND_BENCH_MS - 60_000);
    expect(benchMs(modelId, 9202)).toBeNull();
    expect(getCatalogModelTombstone(getDb(), 'chat', 'google', modelId)).toBeUndefined();
  });
});
