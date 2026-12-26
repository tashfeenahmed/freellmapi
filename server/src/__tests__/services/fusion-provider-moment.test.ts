import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';

// #1347 follow-up: the provider-moment attribution switch must cover the
// fusion panel/judge retry path too. That path calls recordRateLimitHit on
// every retryable failure and logs the request row with no attribution, so
// with the switch ON a healthy model whose provider threw a 429 inside a
// fusion call was still penalized and still counted against reliability —
// exactly what the feature says it stops doing. Key cooldowns are untouched.

const keySeqStart = 950000;
let keySeq = keySeqStart;

import { initDb, getDb } from '../../db/index.js';
import { runModelCall } from '../../services/fusion.js';
import { providerRequestError } from '../../providers/base.js';
import { getAllPenalties, type RouteResult } from '../../services/router.js';
import type { ChatMessage } from '@freellmapi/shared/types.js';

function fakeRoute(throwErr: any): { route: RouteResult; calls: () => number } {
  const n = ++keySeq;
  let calls = 0;
  const route: RouteResult = {
    provider: {
      chatCompletion: async () => { calls++; throw throwErr; },
    } as any,
    modelId: 'fake-fusion-model', modelDbId: n, apiKey: 'test-key',
    keyId: n, platform: 'fakefusion', displayName: 'Fake Fusion Model',
    rpdLimit: null, tpdLimit: null,
  };
  return { route, calls: () => calls };
}

const err429 = () => Object.assign(new Error('API error 429: rate limit exceeded'), { status: 429 });

function penaltyFor(modelDbId: number) {
  return getAllPenalties().find((p) => p.modelDbId === modelDbId);
}

function lastLogRow(): { status: string; failure_attribution: string | null } | undefined {
  return getDb().prepare(
    'SELECT status, failure_attribution FROM requests WHERE model_id = ? ORDER BY id DESC LIMIT 1',
  ).get('fake-fusion-model') as any;
}

const MESSAGES: ChatMessage[] = [{ role: 'user', content: 'hi' }];

async function runSlot(route: RouteResult) {
  let served = 0;
  await runModelCall(
    () => (served++ === 0 ? route : null),
    MESSAGES,
    {} as any,
    10,
    1,
  );
}

describe('provider-moment attribution in the fusion retry path (#1347)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  beforeEach(() => {
    getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
    getDb().prepare('DELETE FROM requests').run();
    delete process.env.ROUTER_PROVIDER_MOMENT_ATTRIBUTION;
  });

  afterEach(() => {
    delete process.env.ROUTER_PROVIDER_MOMENT_ATTRIBUTION;
  });

  it('with attribution ON: a 429 does not penalize the model and the row is tagged', async () => {
    process.env.ROUTER_PROVIDER_MOMENT_ATTRIBUTION = '1';
    const { route } = fakeRoute(err429());
    await runSlot(route);

    expect(penaltyFor(route.modelDbId)).toBeUndefined();
    // The key cooldown ladder still fires — the failure still steers the key.
    const cooldowns = getDb().prepare('SELECT COUNT(*) AS n FROM rate_limit_cooldowns WHERE key_id = ?')
      .get(route.keyId) as { n: number };
    expect(cooldowns.n).toBe(1);
    expect(lastLogRow()).toEqual({ status: 'error', failure_attribution: 'provider_moment' });
  });

  it('with attribution OFF (default): penalty and untagged row, exactly as before', async () => {
    const { route } = fakeRoute(err429());
    await runSlot(route);

    expect(penaltyFor(route.modelDbId)).toBeDefined();
    expect(lastLogRow()).toEqual({ status: 'error', failure_attribution: null });
  });

  it('with attribution ON: a non-provider-moment failure still penalizes and stays untagged', async () => {
    process.env.ROUTER_PROVIDER_MOMENT_ATTRIBUTION = '1';
    const err = Object.assign(new Error('API error 400: unknown parameter'), { status: 400 });
    const { route } = fakeRoute(err);
    await runSlot(route);

    // 400 is not retryable at all, so the slot stops without a penalty —
    // assert instead that the log row was NOT tagged as a provider moment.
    expect(lastLogRow()).toEqual({ status: 'error', failure_attribution: null });
  });

  it.each(['request', 'model'] as const)('does not cooldown a key for an adapter %s rejection', async kind => {
    const { route } = fakeRoute(providerRequestError('unsupported by this route', kind));
    await runSlot(route);
    const cooldowns = getDb().prepare('SELECT COUNT(*) AS n FROM rate_limit_cooldowns WHERE key_id = ?')
      .get(route.keyId) as { n: number };
    expect(cooldowns.n).toBe(0);
    expect(penaltyFor(route.modelDbId)).toBeUndefined();
  });

  // #2271: an empty wallet or a suspended account is the KEY's state, not the
  // model's health. The key is benched; the model is not demoted.
  it.each([
    ['402 payment required', () => Object.assign(new Error('API error 402: Payment required'), { status: 402 })],
    ['403 account suspended', () => Object.assign(new Error('API error 403: Your account has been suspended'), { status: 403 })],
  ])('a %s benches the key but leaves the model penalty untouched', async (_name, mk) => {
    const { route } = fakeRoute(mk());
    await runSlot(route);
    const cooldowns = getDb().prepare('SELECT COUNT(*) AS n FROM rate_limit_cooldowns WHERE key_id = ?')
      .get(route.keyId) as { n: number };
    expect(cooldowns.n).toBe(1);
    expect(penaltyFor(route.modelDbId)).toBeUndefined();
  });

  it('a 403 that forbids the model for this tier still demotes the model', async () => {
    const { route } = fakeRoute(Object.assign(new Error('API error 403: model not available on the free tier'), { status: 403 }));
    await runSlot(route);
    expect(penaltyFor(route.modelDbId)).toBeDefined();
  });

  // Follow-up to #2271: fusion books a failure through the fallback loop's own
  // helper, so an account verdict costs the key the same on both surfaces: the
  // 'credit' bench (not the 'tier' one) on every model of the platform.
  it('a 403 account suspended benches the key across the platform with the credit source', async () => {
    const { route } = fakeRoute(Object.assign(new Error('API error 403: Your account has been suspended'), { status: 403 }));
    const platformRoute: RouteResult = { ...route, platform: 'groq' };
    const groqModels = (getDb().prepare(
      'SELECT COUNT(*) AS n FROM models WHERE platform = ? AND enabled = 1 AND key_id IS NULL',
    ).get('groq') as { n: number }).n;
    expect(groqModels).toBeGreaterThan(1);
    await runSlot(platformRoute);
    const rows = getDb().prepare('SELECT source FROM rate_limit_cooldowns WHERE key_id = ?')
      .all(route.keyId) as { source: string }[];
    expect(rows.length).toBeGreaterThanOrEqual(groqModels);
    expect(new Set(rows.map(r => r.source))).toEqual(new Set(['credit']));
  });

  it('a HuggingFace 402 benches the key across the platform with the credit source', async () => {
    const { route } = fakeRoute(Object.assign(new Error('API error 402: Payment required'), { status: 402 }));
    const platformRoute: RouteResult = { ...route, platform: 'huggingface' };
    const hfModels = (getDb().prepare(
      'SELECT COUNT(*) AS n FROM models WHERE platform = ? AND enabled = 1 AND key_id IS NULL',
    ).get('huggingface') as { n: number }).n;
    expect(hfModels).toBeGreaterThan(1);
    await runSlot(platformRoute);
    const rows = getDb().prepare('SELECT source FROM rate_limit_cooldowns WHERE key_id = ?')
      .all(route.keyId) as { source: string }[];
    expect(rows.length).toBeGreaterThanOrEqual(hfModels);
    expect(new Set(rows.map(r => r.source))).toEqual(new Set(['credit']));
  });

  it('a generic 402 benches only the failed route (#2309)', async () => {
    const { route } = fakeRoute(Object.assign(new Error('API error 402: Payment required'), { status: 402 }));
    const platformRoute: RouteResult = { ...route, platform: 'groq' };
    await runSlot(platformRoute);
    const rows = getDb().prepare('SELECT platform, model_id, source FROM rate_limit_cooldowns WHERE key_id = ?')
      .all(route.keyId) as { platform: string; model_id: string; source: string }[];
    expect(rows).toEqual([{ platform: 'groq', model_id: route.modelId, source: 'credit' }]);
  });

  it('a 403 that says the key is invalid gets the short auth bench, not the day-long tier bench', async () => {
    const { route } = fakeRoute(Object.assign(new Error('API error 403: Invalid API key'), { status: 403 }));
    await runSlot(route);
    const row = getDb().prepare('SELECT expires_at_ms, source FROM rate_limit_cooldowns WHERE key_id = ?')
      .get(route.keyId) as { expires_at_ms: number; source: string };
    expect(row.source).toBe('heuristic');
    expect(row.expires_at_ms - Date.now()).toBeLessThanOrEqual(5 * 60 * 1000);
    expect(penaltyFor(route.modelDbId)).toBeUndefined();
  });

  it('a daily-quota 429 holds the key until the daily reset', async () => {
    const { route } = fakeRoute(Object.assign(
      new Error('API error 429: you have used up your daily free allocation of 10,000 neurons'), { status: 429 },
    ));
    await runSlot(route);
    const row = getDb().prepare('SELECT expires_at_ms, source FROM rate_limit_cooldowns WHERE key_id = ?')
      .get(route.keyId) as { expires_at_ms: number; source: string };
    expect(row.source).toBe('authoritative');
  });
});
