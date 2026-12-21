import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';

// Issue #2494: the failover hop cap was a hard-coded 20 on every surface and
// a chain whose every hop failed the same request-intrinsic way (oversized
// body, request-shape rejection) walked all 20 hops before giving up. These
// tests pin: the cap is the fallback_max_attempts setting (default still
// 20). The proposed no-progress early exit was dropped: it stopped requests
// before a candidate that could serve them (see fallback-loop-2494-safety).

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
