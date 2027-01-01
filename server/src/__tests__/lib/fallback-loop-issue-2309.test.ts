import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

// Issue #2309 — a generic 402 (ElectronHub: "this request would exceed your
// remaining $0.00x; reduce the prompt") must cool only the route that failed.
// Sibling models of the same key stay usable: a smaller request on the same
// wallet still returns 200. Platform-wide benching is reserved for an empty
// shared wallet (HuggingFace, #1239), an APINex daily check-in, and a
// suspended account.

vi.mock('../../services/health.js', () => ({
  checkKeyHealth: vi.fn(),
  markKeyHealthyFromRequest: vi.fn(),
}));

import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import {
  newFallbackState,
  recordRetryableFailure,
  cooldownDecisionForError,
  resetModelFailureWindows,
} from '../../lib/fallback-loop.js';
import {
  isOnCooldown,
  getActiveCooldownsForKeys,
  clearCooldownsForKey,
  resetKeyLocalityCache,
  getPaymentRequiredCooldownMs,
} from '../../services/ratelimit.js';
import type { RouteResult } from '../../services/router.js';

let keyA = 0;
let keyB = 0;
let groqModels: { id: number; model_id: string }[] = [];
let hfModels: { id: number; model_id: string }[] = [];
let ehModels: { id: number; model_id: string }[] = [];
let apinexModels: { id: number; model_id: string }[] = [];

function insertKey(platform: string, label: string): number {
  const { encrypted, iv, authTag } = encrypt(`test-${label}`);
  const info = getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, ?, ?, ?, ?, 'healthy', 1)
  `).run(platform, label, encrypted, iv, authTag);
  return Number(info.lastInsertRowid);
}

function insertModels(platform: string, ids: string[]): { id: number; model_id: string }[] {
  const ins = getDb().prepare(
    'INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, enabled) VALUES (?, ?, ?, 50, 5, 1)',
  );
  for (const id of ids) ins.run(platform, id, id);
  return getDb().prepare(
    'SELECT id, model_id FROM models WHERE platform = ? AND enabled = 1 ORDER BY id',
  ).all(platform) as { id: number; model_id: string }[];
}

function routeFor(
  platform: string,
  model: { id: number; model_id: string },
  keyId: number,
): RouteResult {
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

const EH_402 = () => Object.assign(
  new Error('ElectronHub API error 402: This request would exceed your balance of $0.0038 credits. Please reduce the length of your prompt or wait for the next credit allocation.'),
  { status: 402 },
);
const GENERIC_402 = () => Object.assign(new Error('Groq API error 402: Payment required'), { status: 402 });
const HF_402 = () => Object.assign(new Error('HuggingFace API error 402: Payment required'), { status: 402 });
const CHECKIN = () => Object.assign(
  new Error('APINex API error 402: Daily check-in required to use free models.'),
  { status: 402 },
);

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  const db = getDb();
  db.prepare('DELETE FROM api_keys').run();
  keyA = insertKey('electronhub', 'key-a');
  keyB = insertKey('electronhub', 'key-b');
  resetKeyLocalityCache();
  groqModels = db.prepare(
    'SELECT id, model_id FROM models WHERE platform = ? AND enabled = 1 ORDER BY id',
  ).all('groq') as { id: number; model_id: string }[];
  hfModels = db.prepare(
    'SELECT id, model_id FROM models WHERE platform = ? AND enabled = 1 ORDER BY id',
  ).all('huggingface') as { id: number; model_id: string }[];
  ehModels = insertModels('electronhub', ['gpt-5.6-luna', 'gpt-oss-120b', 'qwen3.8-27b']);
  apinexModels = insertModels('apinex', ['free/check-in-a', 'free/check-in-b', 'free/check-in-c']);
  expect(groqModels.length).toBeGreaterThanOrEqual(3);
  expect(hfModels.length).toBeGreaterThanOrEqual(3);
  expect(ehModels.length).toBeGreaterThanOrEqual(3);
  expect(apinexModels.length).toBeGreaterThanOrEqual(3);
});

beforeEach(() => {
  clearCooldownsForKey(keyA);
  clearCooldownsForKey(keyB);
  getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
  resetModelFailureWindows();
});

function expectRouteOnlyCreditBench(
  platform: string,
  models: { id: number; model_id: string }[],
  err: Error,
): void {
  const state = newFallbackState();
  recordRetryableFailure(routeFor(platform, models[0], keyA), err, state);

  expect(cooldownDecisionForError(routeFor(platform, models[0], keyA), err).source).toBe('credit');
  expect(isOnCooldown(platform, models[0].model_id, keyA)).toBe(true);
  expect(state.skipKeys.has(`${platform}:${models[0].model_id}:${keyA}`)).toBe(true);
  const failed = (getActiveCooldownsForKeys([keyA]).get(keyA) ?? [])
    .find(c => c.platform === platform && c.modelId === models[0].model_id);
  expect(failed).toBeDefined();
  expect(failed!.expiresAtMs - Date.now()).toBeGreaterThan(getPaymentRequiredCooldownMs() - 60_000);

  for (const m of models.slice(1)) {
    expect(isOnCooldown(platform, m.model_id, keyA), m.model_id).toBe(false);
    expect(state.skipKeys.has(`${platform}:${m.model_id}:${keyA}`), m.model_id).toBe(false);
  }
  expect(state.skipPlatforms.has(platform)).toBe(false);
  for (const m of models) {
    expect(isOnCooldown(platform, m.model_id, keyB), m.model_id).toBe(false);
  }
}

function expectKeyWideCreditBench(
  platform: string,
  models: { id: number; model_id: string }[],
  err: Error,
): void {
  const state = newFallbackState();
  recordRetryableFailure(routeFor(platform, models[0], keyA), err, state);

  for (const m of models) {
    expect(isOnCooldown(platform, m.model_id, keyA), m.model_id).toBe(true);
    expect(state.skipKeys.has(`${platform}:${m.model_id}:${keyA}`), m.model_id).toBe(true);
  }
  expect(state.skipPlatforms.has(platform)).toBe(false);
  for (const m of models) {
    expect(isOnCooldown(platform, m.model_id, keyB), m.model_id).toBe(false);
  }
}

describe('a generic 402 cools only the route that failed (#2309)', () => {
  it('ElectronHub 402 leaves sibling models of the same key usable', () => {
    expectRouteOnlyCreditBench('electronhub', ehModels, EH_402());
  });

  it('a generic payment-required 402 on a non-shared-wallet platform leaves siblings usable', () => {
    expectRouteOnlyCreditBench('groq', groqModels, GENERIC_402());
  });
});

describe('shared-wallet and check-in 402s still bench the key across the platform', () => {
  it('HuggingFace 402 cools every enabled model on the broke key (#1239)', () => {
    expectKeyWideCreditBench('huggingface', hfModels, HF_402());
  });

  it('APINex daily check-in 402 still benches the key on every model', () => {
    const state = newFallbackState();
    recordRetryableFailure(routeFor('apinex', apinexModels[0], keyA), CHECKIN(), state);
    expect(cooldownDecisionForError(routeFor('apinex', apinexModels[0], keyA), CHECKIN()).source).toBe('checkin');
    for (const m of apinexModels) {
      expect(isOnCooldown('apinex', m.model_id, keyA), m.model_id).toBe(true);
      expect(state.skipKeys.has(`apinex:${m.model_id}:${keyA}`), m.model_id).toBe(true);
    }
  });
});
