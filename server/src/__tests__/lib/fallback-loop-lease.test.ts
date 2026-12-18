import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb } from '../../db/index.js';
import { runFallbackLoop, newFallbackState } from '../../lib/fallback-loop.js';
import {
  MAX_KEY_CONCURRENCY_WAIT_MS,
  acquireLease,
  canUseKeyConcurrency,
  inFlightForKey,
  releaseLease,
  resetLeases,
  setMaxConcurrencyPerKey,
} from '../../services/ratelimit.js';
import type { RouteResult } from '../../services/router.js';

/**
 * The loop must free a route's in-flight lease on every exit path. A leak would
 * leave the key's concurrency budget permanently short (until the age-out
 * backstop), so this covers each way an iteration can end.
 */
function baseRoute(keyId: number): RouteResult {
  return {
    provider: {} as any,
    modelId: 'llama-3.3-70b',
    modelDbId: 1,
    apiKey: 'test-key',
    keyId,
    platform: 'groq',
    displayName: 'Llama 3.3 70B',
    rpdLimit: null,
    tpdLimit: null,
  };
}

function leasedRoute(keyId: number, waitForSlot?: (timeoutMs: number) => Promise<boolean>): RouteResult {
  const id = acquireLease('groq', 'llama-3.3-70b', keyId, 100);
  const route = baseRoute(keyId);
  route.release = () => releaseLease(id);
  if (waitForSlot) route.waitForSlot = waitForSlot;
  return route;
}

function hooks(overrides: Record<string, unknown> = {}) {
  return {
    state: newFallbackState(),
    attemptLog: [],
    route: () => leasedRoute(1),
    dispatch: async () => 'done' as const,
    logFailure: () => undefined,
    onFatal: () => undefined,
    onRoutingExhausted: () => undefined,
    onExhausted: () => undefined,
    ...overrides,
  } as any;
}

describe('fallback loop releases in-flight leases', () => {
  beforeEach(() => {
    initDb(':memory:');
    resetLeases();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    resetLeases();
    vi.restoreAllMocks();
  });

  it('releases after a successful dispatch', async () => {
    await runFallbackLoop(hooks());
    expect(inFlightForKey('groq', 1)).toBe(0);
  });

  it('releases after a committed stream', async () => {
    await runFallbackLoop(hooks({ dispatch: async () => 'committed' as const }));
    expect(inFlightForKey('groq', 1)).toBe(0);
  });

  it('releases every attempt when retryable failures exhaust the budget', async () => {
    let dispatched = 0;
    await runFallbackLoop(hooks({
      maxRetries: 4,
      dispatch: async () => {
        dispatched++;
        throw Object.assign(new Error('Groq API error 429: rate limit'), { status: 429 });
      },
    }));

    expect(dispatched).toBe(4);
    // Four leases were taken across the four attempts; none may survive.
    expect(inFlightForKey('groq', 1)).toBe(0);
  });

  it('releases on an auth failure that rotates the key', async () => {
    await runFallbackLoop(hooks({
      maxRetries: 2,
      dispatch: async () => {
        throw Object.assign(new Error('Groq API error 401: Invalid API Key'), { status: 401 });
      },
    }));
    expect(inFlightForKey('groq', 1)).toBe(0);
  });

  it('releases on a non-retryable fatal error', async () => {
    const onFatal = vi.fn();
    await runFallbackLoop(hooks({
      onFatal,
      dispatch: async () => { throw Object.assign(new Error('boom'), { status: 418 }); },
    }));
    expect(onFatal).toHaveBeenCalled();
    expect(inFlightForKey('groq', 1)).toBe(0);
  });

  it('releases when dispatch violates the outcome contract', async () => {
    const onFatal = vi.fn();
    await runFallbackLoop(hooks({ onFatal, dispatch: async () => 'nonsense' as any }));
    expect(onFatal).toHaveBeenCalled();
    expect(inFlightForKey('groq', 1)).toBe(0);
  });

  it('does not mask the provider error if release itself throws', async () => {
    const onFatal = vi.fn();
    const bad = {
      ...leasedRoute(1),
      release: () => { throw new Error('release exploded'); },
    };
    await runFallbackLoop(hooks({
      route: () => bad,
      onFatal,
      dispatch: async () => { throw Object.assign(new Error('real provider failure'), { status: 418 }); },
    })).catch(() => undefined);

    // onFatal must have seen the provider error, not the release error.
    expect(onFatal).toHaveBeenCalled();
    const err = onFatal.mock.calls[0]![1] as Error;
    expect(err.message).toContain('real provider failure');
  });

  it('tolerates a route with no release function', async () => {
    const noRelease = { ...leasedRoute(2) } as RouteResult;
    delete (noRelease as { release?: unknown }).release;
    await expect(runFallbackLoop(hooks({ route: () => noRelease }))).resolves.toBeUndefined();
  });
});

/**
 * The queue for a key that is at its concurrency cap lives inside the loop's
 * try/finally on purpose: whichever way a queued attempt ends — granted, timed
 * out, or abandoned — the `finally` still frees the lease. A lease left behind
 * counts against the cap for as long as the backstop lets it live (30 minutes at
 * minimum), which benches a key against its own traffic.
 */
describe('fallback loop waits for a concurrency slot', () => {
  beforeEach(() => {
    initDb(':memory:');
    resetLeases();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    resetLeases();
    vi.restoreAllMocks();
  });

  it('dispatches only after the wait grants a slot', async () => {
    let granted = false;
    let dispatched = 0;
    await runFallbackLoop(hooks({
      route: () => leasedRoute(1, async () => {
        granted = true;
        return true;
      }),
      dispatch: async () => {
        dispatched++;
        // A slot is held while the provider call runs, or the cap means nothing.
        expect(granted).toBe(true);
        return 'done' as const;
      },
    }));

    expect(dispatched).toBe(1);
    expect(inFlightForKey('groq', 1)).toBe(0);
  });

  it('holds no slot while queued, so waiting cannot short the key', async () => {
    // A cap of one with a request parked for it: the key must still read as having
    // its slot free, otherwise the queue would wait on the slot its own waiter holds.
    setMaxConcurrencyPerKey(1, 'groq');
    let parked: { leases: number; slotFree: boolean } | undefined;
    await runFallbackLoop(hooks({
      route: () => leasedRoute(1, () => new Promise<boolean>(resolve => {
        parked = { leases: inFlightForKey('groq', 1), slotFree: canUseKeyConcurrency('groq', 1) };
        setTimeout(() => resolve(true), 5);
      })),
      dispatch: async () => 'done' as const,
    }));

    expect(parked).toEqual({ leases: 1, slotFree: true });
    expect(inFlightForKey('groq', 1)).toBe(0);
  });

  it('no lease survives a wait that times out, and the chain moves on', async () => {
    const onExhausted = vi.fn();
    let dispatched = 0;
    await runFallbackLoop(hooks({
      maxRetries: 3,
      onExhausted,
      route: () => leasedRoute(1, async () => false),
      dispatch: async () => {
        dispatched++;
        return 'done' as const;
      },
    }));

    // Over the cap with no slot freed in time: nothing was dispatched, and every
    // attempt's lease is gone.
    expect(dispatched).toBe(0);
    expect(inFlightForKey('groq', 1)).toBe(0);
    expect(onExhausted).toHaveBeenCalled();
    const attempts = onExhausted.mock.calls[0]![1]!.attempts;
    expect(attempts.length).toBe(3);
    expect(attempts.every(a => a.errorClass === 'timeout')).toBe(true);
  });

  it('a queued route that is released mid-wait leaks nothing', async () => {
    // Mirrors the real queue: a release that lands while the attempt is parked
    // ends its own wait, and the loop's finally releases the route a second time.
    let dispatched = 0;
    await runFallbackLoop(hooks({
      maxRetries: 2,
      route: () => {
        const id = acquireLease('groq', 'llama-3.3-70b', 1, 100);
        const route = baseRoute(1);
        route.release = () => releaseLease(id);
        route.waitForSlot = async () => {
          releaseLease(id);
          return false;
        };
        return route;
      },
      dispatch: async () => {
        dispatched++;
        return 'done' as const;
      },
    }));

    expect(dispatched).toBe(0);
    expect(inFlightForKey('groq', 1)).toBe(0);
  });

  it('does not dispatch when the client hangs up while queued', async () => {
    let gone = false;
    let dispatched = 0;
    await runFallbackLoop(hooks({
      clientGone: () => gone,
      route: () => leasedRoute(1, async () => {
        gone = true; // the client disconnected during the wait
        return true;
      }),
      dispatch: async () => {
        dispatched++;
        return 'done' as const;
      },
    }));

    // Provider quota is not spent producing a response nobody is reading.
    expect(dispatched).toBe(0);
    expect(inFlightForKey('groq', 1)).toBe(0);
  });

  it('bounds the wait by the request\'s remaining time budget', async () => {
    const seen: number[] = [];
    await runFallbackLoop(hooks({
      timeBudgetMs: 900,
      maxRetries: 2,
      route: () => leasedRoute(1, async (timeoutMs: number) => {
        seen.push(timeoutMs);
        return false;
      }),
    }));

    expect(seen.length).toBe(2);
    expect(seen[0]!).toBeGreaterThan(400);
    expect(seen[0]!).toBeLessThanOrEqual(900);
    // The second attempt has spent part of the budget, so it queues for less.
    expect(seen[1]!).toBeLessThan(seen[0]!);
  });

  it('gives the queue the whole ceiling when the surface declared no budget', async () => {
    const seen: number[] = [];
    await runFallbackLoop(hooks({
      timeBudgetMs: 0,
      route: () => leasedRoute(1, async (timeoutMs: number) => {
        seen.push(timeoutMs);
        return false;
      }),
    }));

    // With no budget to spare the queue uses its own ceiling rather than
    // queueing for 0ms — but only ever that long.
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.every(ms => ms === MAX_KEY_CONCURRENCY_WAIT_MS)).toBe(true);
    expect(inFlightForKey('groq', 1)).toBe(0);
  });
});

