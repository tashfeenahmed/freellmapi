import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb } from '../../db/index.js';
import {
  runFallbackLoop, newFallbackState, firstByteDeadlineMs, DEFAULT_FIRST_BYTE_DEADLINE_MS,
} from '../../lib/fallback-loop.js';
import { newHedgeAbortError } from '../../lib/error-classify.js';
import { acquireLease, releaseLease, resetLeases } from '../../services/ratelimit.js';
import type { RouteResult } from '../../services/router.js';

/**
 * Bug 6: FALLBACK_FIRST_BYTE_DEADLINE_MS bounds the wait for a first byte
 * across ALL attempts of a request. The retry budget (#751) never arms for
 * the first two attempts, so before this a request could sit silent through
 * two full provider timeouts.
 */

let keySeq = 1900;
function leasedRoute(): RouteResult {
  const keyId = ++keySeq;
  const id = acquireLease('fake', 'fake-model', keyId, 100);
  return {
    provider: {} as any,
    modelId: 'fake-model',
    modelDbId: 900000 + keyId,
    apiKey: 'test-key',
    keyId,
    platform: 'fake',
    displayName: 'Fake Model',
    rpdLimit: null,
    tpdLimit: null,
    release: () => releaseLease(id),
  };
}

function hooks(dispatch: unknown, hedgeAbort: AbortController) {
  return {
    state: newFallbackState(),
    maxRetries: 5,
    timeBudgetMs: 0, // retry budget off: only the first-byte deadline can fire
    logFailure: vi.fn(),
    onFatal: vi.fn(),
    onRoutingExhausted: vi.fn(),
    onExhausted: vi.fn(),
    abortInFlight: () => hedgeAbort.abort(newHedgeAbortError()),
    route: () => leasedRoute(),
    dispatch,
  } as any;
}

describe('firstByteDeadlineMs', () => {
  it('defaults to 240s when unset, blank or invalid', () => {
    expect(DEFAULT_FIRST_BYTE_DEADLINE_MS).toBe(240_000);
    expect(firstByteDeadlineMs({})).toBe(240_000);
    expect(firstByteDeadlineMs({ FALLBACK_FIRST_BYTE_DEADLINE_MS: ' ' })).toBe(240_000);
    expect(firstByteDeadlineMs({ FALLBACK_FIRST_BYTE_DEADLINE_MS: 'soon' })).toBe(240_000);
    expect(firstByteDeadlineMs({ FALLBACK_FIRST_BYTE_DEADLINE_MS: '-5' })).toBe(240_000);
  });

  it('reads a number, and 0 turns it off', () => {
    expect(firstByteDeadlineMs({ FALLBACK_FIRST_BYTE_DEADLINE_MS: '90000' })).toBe(90_000);
    expect(firstByteDeadlineMs({ FALLBACK_FIRST_BYTE_DEADLINE_MS: '1500.9' })).toBe(1500);
    expect(firstByteDeadlineMs({ FALLBACK_FIRST_BYTE_DEADLINE_MS: '0' })).toBe(0);
  });
});

describe('fallback loop first-byte deadline', () => {
  beforeEach(() => {
    initDb(':memory:');
    resetLeases();
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    resetLeases();
    vi.restoreAllMocks();
    delete process.env.FALLBACK_FIRST_BYTE_DEADLINE_MS;
  });

  it('aborts a silent FIRST attempt at the deadline, without benching it', async () => {
    process.env.FALLBACK_FIRST_BYTE_DEADLINE_MS = '80';
    const hedgeAbort = new AbortController();
    const dispatch = vi.fn(async (): Promise<never> => new Promise((_resolve, reject) => {
      hedgeAbort.signal.addEventListener('abort', () => reject(hedgeAbort.signal.reason), { once: true });
    }));
    const h = hooks(dispatch, hedgeAbort);

    const started = Date.now();
    await runFallbackLoop(h);

    expect(Date.now() - started).toBeLessThan(2000);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(h.onExhausted).toHaveBeenCalledTimes(1);
    const [body, ctx] = h.onExhausted.mock.calls[0];
    expect(ctx.timedOut).toBe(true);
    expect(body.message).toContain('no first byte within');
    expect(body.message).toContain('FALLBACK_FIRST_BYTE_DEADLINE_MS');
    // The retry budget is off, so no attempt "owned the budget": nothing benched.
    expect(h.logFailure).not.toHaveBeenCalled();
  });

  it('starts no new attempt once the deadline has passed', async () => {
    process.env.FALLBACK_FIRST_BYTE_DEADLINE_MS = '60';
    const hedgeAbort = new AbortController();
    // Each attempt fails retryably after 40ms: the second starts at ~40ms,
    // fails at ~80ms, and by then the deadline is spent.
    const dispatch = vi.fn(async () => {
      await new Promise(r => setTimeout(r, 40));
      throw Object.assign(new Error('fake API error 503: unavailable'), { status: 503 });
    });
    const h = hooks(dispatch, hedgeAbort);

    await runFallbackLoop(h);

    expect(dispatch.mock.calls.length).toBeLessThanOrEqual(2);
    expect(h.onExhausted).toHaveBeenCalledTimes(1);
    expect(h.onExhausted.mock.calls[0][0].message).toContain('no first byte within');
  });

  it('never cuts an attempt that already sent its first token', async () => {
    process.env.FALLBACK_FIRST_BYTE_DEADLINE_MS = '50';
    const hedgeAbort = new AbortController();
    const dispatch = vi.fn(async (_route: unknown, _attempt: number, ctx: { disarmHedge: () => void }) => {
      ctx.disarmHedge(); // first token arrived
      await new Promise(r => setTimeout(r, 150)); // keeps streaming past the deadline
      if (hedgeAbort.signal.aborted) throw hedgeAbort.signal.reason;
      return 'done' as const;
    });
    const h = hooks(dispatch, hedgeAbort);

    await runFallbackLoop(h);

    expect(hedgeAbort.signal.aborted).toBe(false);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(h.onExhausted).not.toHaveBeenCalled();
  });

  it('0 turns the deadline off', async () => {
    process.env.FALLBACK_FIRST_BYTE_DEADLINE_MS = '0';
    const hedgeAbort = new AbortController();
    const dispatch = vi.fn(async () => {
      await new Promise(r => setTimeout(r, 120));
      if (hedgeAbort.signal.aborted) throw hedgeAbort.signal.reason;
      return 'done' as const;
    });
    const h = hooks(dispatch, hedgeAbort);

    await runFallbackLoop(h);

    expect(hedgeAbort.signal.aborted).toBe(false);
    expect(h.onExhausted).not.toHaveBeenCalled();
  });
});
