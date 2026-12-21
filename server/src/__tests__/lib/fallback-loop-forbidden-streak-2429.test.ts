import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';

// PR #2429: a banned key answers every model with a bare "403 Forbidden", and
// the per-model tier bench walks the key's catalog one dead hop at a time. It
// follows the 402 rule (#2490): 5+ bare 403s on 3+ models, over 10+ minutes,
// within 1 h, with no success on the key, bench the whole key for a day.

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
  resetKeyStreaks,
  clearModelFailureWindows,
  type FallbackState,
} from '../../lib/fallback-loop.js';
import { isBareForbiddenError } from '../../lib/error-classify.js';
import { OpenAICompatProvider } from '../../providers/openai-compat.js';
import { getActiveCooldownsForKeys, clearCooldownsForKey } from '../../services/ratelimit.js';
import type { RouteResult } from '../../services/router.js';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const IDS = ['eh-1', 'eh-2', 'eh-3', 'eh-4', 'eh-5', 'eh-6', 'eh-7', 'eh-8'];
let keyA = 0;
let keyB = 0;
let models: { id: number; model_id: string }[] = [];

const http = (status: number, text: string) =>
  Object.assign(new Error(`ElectronHub API error ${status}: ${text}`), { status });
const bare403 = () => http(403, 'Forbidden');
const empty402 = () => http(402, 'Insufficient balance');

function routeFor(i: number, keyId = keyA): RouteResult {
  const m = models[i]!;
  return {
    provider: {} as any, modelId: m.model_id, modelDbId: m.id, apiKey: 'k', keyId,
    platform: 'electronhub', displayName: m.model_id, rpdLimit: null, tpdLimit: null,
  };
}

const fail = (i: number, err: Error = bare403(), state: FallbackState = newFallbackState()) =>
  recordRetryableFailure(routeFor(i), err, state);
const wait = (ms: number) => vi.setSystemTime(Date.now() + ms);
const benched = (keyId = keyA) =>
  (getActiveCooldownsForKeys([keyId]).get(keyId) ?? []).map(c => c.modelId).sort();

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  const db = getDb();
  db.prepare('DELETE FROM api_keys').run();
  const insertKey = (label: string) => {
    const { encrypted, iv, authTag } = encrypt(`test-${label}`);
    return Number(db.prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
      VALUES ('electronhub', ?, ?, ?, ?, 'healthy', 1)
    `).run(label, encrypted, iv, authTag).lastInsertRowid);
  };
  keyA = insertKey('key-a');
  keyB = insertKey('key-b');
  const ins = db.prepare(
    "INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, enabled) VALUES ('electronhub', ?, ?, 50, 5, 1)",
  );
  for (const id of IDS) ins.run(id, id);
  models = db.prepare(
    `SELECT id, model_id FROM models WHERE platform = 'electronhub' AND model_id IN (${IDS.map(() => '?').join(', ')}) ORDER BY model_id`,
  ).all(...IDS) as typeof models;
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  for (const id of [keyA, keyB]) clearCooldownsForKey(id);
  resetModelFailureWindows();
  resetKeyStreaks();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('bare-403 streak benches the whole key', () => {
  it('a banned key: 5 bare 403s on 5 models over 10 minutes bench every model for 24 h', () => {
    for (let i = 0; i < 4; i++) { fail(i); wait(2.5 * MIN); }
    expect(benched()).toEqual(IDS.slice(0, 4));

    const state = newFallbackState();
    fail(4, bare403(), state);
    expect(benched()).toEqual(IDS);
    for (const c of getActiveCooldownsForKeys([keyA]).get(keyA)!) expect(c.source).toBe('tier');
    const last = getActiveCooldownsForKeys([keyA]).get(keyA)!.find(c => c.modelId === 'eh-8')!;
    expect(last.expiresAtMs - Date.now()).toBe(DAY);
    // Out for the rest of this request too; a sibling key is another account.
    expect(state.skipKeys.has(`electronhub:eh-8:${keyA}`)).toBe(true);
    expect(benched(keyB)).toEqual([]);
  });

  it('three models are enough when the five errors span 10 minutes', () => {
    for (const i of [0, 1, 2, 0]) { fail(i); wait(2.5 * MIN); }
    fail(1);
    expect(benched()).toEqual(IDS);
  });

  it('one request that walks three tier-gated models does not bench the key', () => {
    const state = newFallbackState();
    for (let i = 0; i < 3; i++) { fail(i, bare403(), state); wait(1000); }
    expect(benched()).toEqual(IDS.slice(0, 3));
  });

  it('a burst on many models, or the same burst again within 10 minutes, does not bench the key', () => {
    // An edge filter that refuses one request's content with a plain
    // "Forbidden" looks the same on every model; the client then retries.
    for (let i = 0; i < 4; i++) { fail(i); wait(1000); }
    wait(9 * MIN);
    for (let i = 4; i < 7; i++) { fail(i); wait(1000); }
    expect(benched()).toEqual(IDS.slice(0, 7));
  });

  it('two models only, or errors spread wider than an hour, do not bench the key', () => {
    for (let n = 0; n < 8; n++) { fail(n % 2); wait(5 * MIN); }
    expect(benched()).toEqual(IDS.slice(0, 2));
    resetKeyStreaks();
    for (let i = 0; i < 6; i++) { fail(i); wait(16 * MIN); }
    expect(benched()).toEqual(IDS.slice(0, 6));
  });

  it('a success on any model of the key resets the count', () => {
    for (let i = 0; i < 4; i++) { fail(i); wait(4 * MIN); }
    recordUpstreamSuccess(routeFor(7), 10, newFallbackState());
    fail(4);
    expect(benched()).toEqual(IDS.slice(0, 5));
    // Four more after the reset make five: benched again only now.
    for (const i of [0, 1, 2]) { wait(4 * MIN); fail(i); }
    expect(benched()).toEqual(IDS.slice(0, 5));
    wait(MIN);
    fail(3);
    expect(benched()).toEqual(IDS);
  });

  it('402s and bare 403s do not add up to one streak', () => {
    for (let i = 0; i < 6; i++) { fail(i, i % 2 ? bare403() : empty402()); wait(4 * MIN); }
    expect(benched()).toEqual(IDS.slice(0, 6));
  });

  it('403s that state a reason never count', () => {
    for (let i = 0; i < 7; i++) { fail(i, http(403, 'This model is not available on your plan.')); wait(3 * MIN); }
    expect(benched()).toEqual(IDS.slice(0, 7));
  });

  it('the Router pressure "Clear all" drops a pending streak', () => {
    for (let i = 0; i < 4; i++) { fail(i); wait(4 * MIN); }
    clearModelFailureWindows();
    fail(4);
    expect(benched()).toEqual(IDS.slice(0, 5));
  });
});

describe('isBareForbiddenError', () => {
  it.each([
    'Forbidden', '', '403 Forbidden', 'Access denied',
    'Forbidden. (request id: 20261212165721869420820gaBqxBMx)',
  ])('counts %j', text => {
    expect(isBareForbiddenError(http(403, text))).toBe(true);
  });

  it.each([
    'model is not available on the free tier',
    'Invalid API key',
    'Your account has been suspended',
    '用户额度不足，剩余额度: ￥0.000000',
    'insufficient user quota',
    'model not found',
    'authentication failed for this region',
    'Country, region, or territory not supported',
    'Error 1020: Access denied',
    '无权访问',
  ])('does not count %j', text => {
    expect(isBareForbiddenError(http(403, text))).toBe(false);
  });

  it('does not count another status, or a 403 with a retry delay', () => {
    expect(isBareForbiddenError(http(401, 'Forbidden'))).toBe(false);
    expect(isBareForbiddenError(Object.assign(bare403(), { retryAfterMs: 30_000 }))).toBe(false);
  });

  // The message only carries error.message or the status text, so the response
  // itself decides whether "Forbidden" is all the provider said.
  const provider = new OpenAICompatProvider({ platform: 'electronhub', name: 'ElectronHub', baseUrl: 'https://relay.example/v1' });
  const json = { 'content-type': 'application/json' };
  const text = { 'content-type': 'text/plain' };
  const html = { 'content-type': 'text/html; charset=UTF-8' };
  it.each<[string, string, Record<string, string>, boolean]>([
    ['plain text Forbidden', '403 Forbidden', text, true],
    ['JSON Forbidden', '{"error":{"message":"Forbidden","type":"new_api_error"}}', json, true],
    ['empty body', '', text, true],
    ['Cloudflare WAF page', '<!DOCTYPE html><title>Attention Required! | Cloudflare</title>', html, false],
    ['bot challenge', '', { ...text, 'cf-mitigated': 'challenge' }, false],
    ['nginx block page', '<html><head><title>403 Forbidden</title></head></html>', html, false],
    ['plain-text reason', 'Your plan does not include this model', text, false],
    ['reason in a top-level message', '{"message":"This model needs a Pro plan"}', json, false],
    ['reason in the code', '{"error":{"message":"Forbidden","code":"model_not_allowed"}}', json, false],
  ])('%s', async (_name, body, headers, expected) => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(body, { status: 403, statusText: 'Forbidden', headers }));
    const messages = [{ role: 'user' as const, content: 'hi' }];
    const plain = await provider.chatCompletion('k', messages, 'eh-1').catch(e => e);
    const stream = await provider.streamChatCompletion('k', messages, 'eh-1').next().catch((e: unknown) => e);
    for (const err of [plain, stream]) {
      expect(err.status).toBe(403);
      expect(isBareForbiddenError(err), err.message).toBe(expected);
    }
  });
});
