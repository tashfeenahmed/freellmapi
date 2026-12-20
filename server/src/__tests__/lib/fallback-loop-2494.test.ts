import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';

// Issue #2494: the failover hop cap was a hard-coded 20 on every surface and
// a chain whose every hop failed the same request-intrinsic way (oversized
// body, request-shape rejection) walked all 20 hops before giving up. These
// tests pin: the cap is the fallback_max_attempts setting (default still
// 20), and the no-progress early exit stops a unanimous request-intrinsic
// trail across enough DISTINCT models — but never a mixed/recoverable trail,
// never the same model repeated, and never before the threshold.

const { mockCheckKeyHealth } = vi.hoisted(() => ({ mockCheckKeyHealth: vi.fn() }));
vi.mock('../../services/health.js', () => ({
  checkKeyHealth: mockCheckKeyHealth,
  markKeyHealthyFromRequest: vi.fn(),
}));

import { initDb, getDb, setSetting } from '../../db/index.js';
import {
  runFallbackLoop,
  newFallbackState,
  FALLBACK_MAX_RETRIES,
  NO_PROGRESS_MIN_DISTINCT_MODELS,
  type FallbackHooks,
} from '../../lib/fallback-loop.js';
import { FALLBACK_MAX_ATTEMPTS_SETTING } from '../../lib/guardrails.js';
import type { RouteResult } from '../../services/router.js';

let keySeq = 249_400;
function fakeRoute(overrides: Partial<RouteResult> = {}): RouteResult {
  const n = ++keySeq;
  return {
    provider: {} as any,
    modelId: `fake-model-${n}`,
    modelDbId: 2494000 + n,
    apiKey: 'sk-fake',
    keyId: n,
    keyLabel: null,
    platform: 'fake',
    displayName: 'Fake Model',
    contextWindow: null,
    endpointScope: '',
    rpdLimit: null,
    tpdLimit: null,
    ...overrides,
  } as RouteResult;
}

const rateLimited = () => Object.assign(new Error('429 Too Many Requests'), { status: 429 });
const tooLarge = () => Object.assign(
  new Error("API error 413: Payload Too Large — this model's maximum context length is 8192 tokens"),
  { status: 413 },
);
// A byte-size 413 (#2499): the ENTRANCE caps the HTTP body, the model never
// read the prompt. It classifies as context_too_large, but the next entrance
// may accept the same bytes, so it must not arm the early exit.
const bodyTooLarge = () => Object.assign(
  new Error('API error 413: Request body exceeds 512KB'),
  { status: 413 },
);
const badRequest = () => Object.assign(
  new Error('API error 400: unsupported outbound text protocol for this model'),
  { status: 400, providerRejection: 'request' as const },
);

function hooksSkeleton(overrides: Partial<FallbackHooks>): FallbackHooks {
  return {
    state: newFallbackState(),
    timeBudgetMs: 0,
    route: () => fakeRoute(),
    dispatch: async () => 'done',
    logFailure: () => {},
    onFatal: () => {},
    onRoutingExhausted: () => {},
    onExhausted: () => {},
    ...overrides,
  };
}

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
});

beforeEach(() => {
  mockCheckKeyHealth.mockReset();
  getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
  getDb().prepare('DELETE FROM settings WHERE key IN (?, ?)').run(
    FALLBACK_MAX_ATTEMPTS_SETTING, 'max_consecutive_upstream_fails',
  );
});

afterEach(() => {
  delete process.env.FALLBACK_MAX_ATTEMPTS;
});

describe('configurable hop cap (#2494)', () => {
  it('defaults to 20 attempts when nothing is configured', async () => {
    const dispatch = vi.fn(async () => { throw rateLimited(); });
    const onExhausted = vi.fn();
    await runFallbackLoop(hooksSkeleton({ dispatch, onExhausted }));
    expect(FALLBACK_MAX_RETRIES).toBe(20);
    expect(dispatch).toHaveBeenCalledTimes(20);
    expect(onExhausted).toHaveBeenCalledTimes(1);
  });

  it('the fallback_max_attempts setting caps the ladder (fail fast)', async () => {
    setSetting(FALLBACK_MAX_ATTEMPTS_SETTING, '3');
    const dispatch = vi.fn(async () => { throw rateLimited(); });
    await runFallbackLoop(hooksSkeleton({ dispatch, onExhausted: vi.fn() }));
    expect(dispatch).toHaveBeenCalledTimes(3);
  });

  it('the setting can also widen the ladder past 20', async () => {
    setSetting(FALLBACK_MAX_ATTEMPTS_SETTING, '25');
    const dispatch = vi.fn(async () => { throw rateLimited(); });
    await runFallbackLoop(hooksSkeleton({ dispatch, onExhausted: vi.fn() }));
    expect(dispatch).toHaveBeenCalledTimes(25);
  });

  it('an explicit maxRetries hook still wins over the setting', async () => {
    setSetting(FALLBACK_MAX_ATTEMPTS_SETTING, '3');
    const dispatch = vi.fn(async () => { throw rateLimited(); });
    await runFallbackLoop(hooksSkeleton({ maxRetries: 2, dispatch, onExhausted: vi.fn() }));
    expect(dispatch).toHaveBeenCalledTimes(2);
  });
});

describe('no-progress early exit (#2494)', () => {
  it('stops a unanimous context-too-large trail at the distinct-model threshold, not the cap', async () => {
    const dispatch = vi.fn(async () => { throw tooLarge(); });
    const onExhausted = vi.fn();
    await runFallbackLoop(hooksSkeleton({ maxRetries: 20, dispatch, onExhausted }));
    expect(dispatch).toHaveBeenCalledTimes(NO_PROGRESS_MIN_DISTINCT_MODELS);
    const [body] = onExhausted.mock.calls[0];
    expect(body.status).toBe(413);
    expect(body.code).toBe('context_length_exceeded');
    expect(body.message).toContain('stopped early');
  });

  it('stops a mixed request-intrinsic trail (context + bad-request) with an honest 400', async () => {
    let call = 0;
    const dispatch = vi.fn(async () => { throw (++call % 2 === 0 ? badRequest() : tooLarge()); });
    const onExhausted = vi.fn();
    await runFallbackLoop(hooksSkeleton({ maxRetries: 20, dispatch, onExhausted }));
    expect(dispatch).toHaveBeenCalledTimes(NO_PROGRESS_MIN_DISTINCT_MODELS);
    const [body] = onExhausted.mock.calls[0];
    expect(body.status).toBe(400);
    expect(body.code).toBe('provider_rejected_request');
    expect(body.message).toContain('stopped early');
  });

  it('does NOT stop a trail with a recoverable failure mixed in — it walks to the cap', async () => {
    let call = 0;
    const dispatch = vi.fn(async () => {
      call += 1;
      // Four request-intrinsic verdicts, then a rate limit: the pool, not
      // just the request, is in play, so the exit disarms permanently.
      throw call === 5 ? rateLimited() : tooLarge();
    });
    const onExhausted = vi.fn();
    await runFallbackLoop(hooksSkeleton({ maxRetries: 8, dispatch, onExhausted }));
    expect(dispatch).toHaveBeenCalledTimes(8);
    expect(onExhausted.mock.calls[0][0].message).not.toContain('no remaining candidate');
  });

  it('does NOT stop on byte-size 413s — an entrance cap is not a request verdict (#2499)', async () => {
    const dispatch = vi.fn(async () => { throw bodyTooLarge(); });
    const onExhausted = vi.fn();
    await runFallbackLoop(hooksSkeleton({ maxRetries: 8, dispatch, onExhausted }));
    expect(dispatch).toHaveBeenCalledTimes(8);
    expect(onExhausted.mock.calls[0][0].message).not.toContain('stopped early');
  });

  it('does NOT stop when the same model repeats — distinct models are the evidence', async () => {
    const dispatch = vi.fn(async () => { throw tooLarge(); });
    await runFallbackLoop(hooksSkeleton({
      maxRetries: 8,
      route: () => fakeRoute({ modelDbId: 424242, modelId: 'same-model' }),
      dispatch,
      onExhausted: vi.fn(),
    }));
    expect(dispatch).toHaveBeenCalledTimes(8);
  });

  it('does NOT stop below the threshold — a later candidate can still serve', async () => {
    let call = 0;
    const dispatch = vi.fn(async () => {
      call += 1;
      if (call < NO_PROGRESS_MIN_DISTINCT_MODELS) throw tooLarge();
      return 'done' as const;
    });
    const onExhausted = vi.fn();
    await runFallbackLoop(hooksSkeleton({ maxRetries: 20, dispatch, onExhausted }));
    expect(dispatch).toHaveBeenCalledTimes(NO_PROGRESS_MIN_DISTINCT_MODELS);
    expect(onExhausted).not.toHaveBeenCalled();
  });

  it('a cap at/below the threshold keeps plain cap semantics (no early-exit note)', async () => {
    const dispatch = vi.fn(async () => { throw tooLarge(); });
    const onExhausted = vi.fn();
    await runFallbackLoop(hooksSkeleton({ maxRetries: 3, dispatch, onExhausted }));
    expect(dispatch).toHaveBeenCalledTimes(3);
    const [body] = onExhausted.mock.calls[0];
    expect(body.status).toBe(413);
    expect(body.message).not.toContain('stopped early');
  });
});
