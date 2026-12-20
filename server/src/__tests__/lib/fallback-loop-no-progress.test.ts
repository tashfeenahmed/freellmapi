import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

// #2494: a failover ladder that keeps failing for the SAME unfixable reason
// (oversized body, stale model id, dead keys, invalid payload) must stop early
// instead of walking to the hop cap. One failure alone proves nothing, though:
// a single bad key or one too-small model still gets its second hop.

const { mockCheckKeyHealth } = vi.hoisted(() => ({ mockCheckKeyHealth: vi.fn() }));
vi.mock('../../services/health.js', () => ({
  checkKeyHealth: mockCheckKeyHealth,
  markKeyHealthyFromRequest: vi.fn(),
}));

import { initDb, getDb } from '../../db/index.js';
import {
  runFallbackLoop,
  newFallbackState,
  resetEmptyCompletionStreaks,
  resetTruncationStreaks,
  type FallbackHooks,
} from '../../lib/fallback-loop.js';
import type { RouteResult } from '../../services/router.js';

let keySeq = 900;
function fakeRoute(): RouteResult {
  const n = ++keySeq;
  return {
    provider: {} as any, modelId: 'fake-model', modelDbId: 424000 + n, apiKey: 'k',
    keyId: n, platform: 'fake', displayName: 'Fake Model',
    rpdLimit: null, tpdLimit: null,
  };
}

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

const authError = () => Object.assign(new Error('Unauthorized'), { status: 401 });
const rateLimitError = () => Object.assign(new Error('429 Too Many Requests'), { status: 429 });
const tooLargeError = () => Object.assign(
  new Error('Groq API error 413: Request too large for model `x` on tokens per minute (TPM): Limit 8000, Requested 36532, please reduce your message size and try again.'),
  { status: 413 },
);

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
});

beforeEach(() => {
  mockCheckKeyHealth.mockReset();
  mockCheckKeyHealth.mockResolvedValue(undefined);
  getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
  resetEmptyCompletionStreaks();
  resetTruncationStreaks();
});

describe('runFallbackLoop: no-progress early exit (#2494)', () => {
  it('stops an all-auth ladder after two attempts instead of the cap', async () => {
    const onExhausted = vi.fn();
    const dispatch = vi.fn(async () => { throw authError(); });

    await runFallbackLoop(hooksSkeleton({ maxRetries: 20, dispatch, onExhausted }));

    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(onExhausted).toHaveBeenCalledTimes(1);
    const [body, info] = onExhausted.mock.calls[0];
    expect(body.kind).toBe('auth');
    expect(body.status).toBe(502);
    expect(info.attempts).toHaveLength(2);
    expect(info.timedOut).toBe(false);
  });

  it('stops an all-context_too_large ladder with the honest 413 body', async () => {
    const onExhausted = vi.fn();
    const dispatch = vi.fn(async () => { throw tooLargeError(); });

    await runFallbackLoop(hooksSkeleton({ maxRetries: 20, dispatch, onExhausted }));

    expect(dispatch).toHaveBeenCalledTimes(2);
    const [body] = onExhausted.mock.calls[0];
    expect(body.kind).toBe('context_too_large');
    expect(body.status).toBe(413);
    expect(body.message).toContain('rejected as over the model\'s context/size limit');
  });

  it('does not stop after a single failure: the next key gets its turn', async () => {
    const onExhausted = vi.fn();
    let calls = 0;
    const dispatch = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw authError();
      return 'done' as const;
    });

    await runFallbackLoop(hooksSkeleton({ maxRetries: 20, dispatch, onExhausted }));

    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(onExhausted).not.toHaveBeenCalled();
  });

  it('keeps going on a mixed trail (auth then rate limit)', async () => {
    const onExhausted = vi.fn();
    let calls = 0;
    const dispatch = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw authError();
      if (calls === 2) throw rateLimitError();
      return 'done' as const;
    });

    await runFallbackLoop(hooksSkeleton({ maxRetries: 20, dispatch, onExhausted }));

    expect(dispatch).toHaveBeenCalledTimes(3);
    expect(onExhausted).not.toHaveBeenCalled();
  });

  it('does not treat an all-rate_limit ladder as unfixable', async () => {
    const onExhausted = vi.fn();
    const dispatch = vi.fn(async () => { throw rateLimitError(); });

    await runFallbackLoop(hooksSkeleton({ maxRetries: 3, dispatch, onExhausted }));

    expect(dispatch).toHaveBeenCalledTimes(3); // still walks the whole short cap
    expect(onExhausted).toHaveBeenCalledTimes(1);
  });
});
