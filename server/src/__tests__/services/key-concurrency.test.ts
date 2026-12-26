import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb } from '../../db/index.js';
import {
  acquireLease,
  releaseLease,
  resetLeases,
  inFlightForKey,
  canUseKeyConcurrency,
  getKeyConcurrencyPerKey,
  getMaxConcurrencyPerKey,
  listMaxConcurrencyPerKeyOverrides,
  queueForKeyConcurrency,
  setMaxConcurrencyPerKey,
  waitForKeyConcurrency,
  MAX_CONCURRENCY_PER_KEY_LIMIT,
} from '../../services/ratelimit.js';

/**
 * In-flight leases make the window between key selection and usage recording
 * visible. They back the per-key concurrency cap, which stops parallel streams
 * from all picking one key and 429-ing each other on providers that meter
 * concurrency per credential.
 *
 * A lease and a slot are two different things: the lease exists as soon as an
 * attempt is a candidate, and it occupies one of the key's slots only when the
 * queue grants one. A request parked in the queue holds a lease without a slot,
 * which is what keeps a queue from waiting on capacity its own waiter is holding.
 */

/** Claims a slot (returns undefined = dispatch now) or returns the queue wait. */
function claim(leaseId: number, platform = 'groq', keyId = 1) {
  return queueForKeyConcurrency(leaseId, platform, keyId);
}

describe('in-flight leases', () => {
  beforeEach(() => {
    initDb(':memory:');
    resetLeases();
  });

  afterEach(() => {
    resetLeases();
    delete process.env.MAX_CONCURRENT_REQUESTS_PER_KEY;
    delete process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_GROQ;
    delete process.env.PROVIDER_TIMEOUT_GROQ;
    vi.useRealTimers();
  });

  it('counts only the matching platform and key', () => {
    acquireLease('groq', 'llama-3.3-70b', 1, 100);
    acquireLease('groq', 'llama-3.1-8b', 1, 100);
    acquireLease('groq', 'llama-3.3-70b', 2, 100);
    acquireLease('cerebras', 'qwen-3-coder', 1, 100);

    expect(inFlightForKey('groq', 1)).toBe(2);
    expect(inFlightForKey('groq', 2)).toBe(1);
    expect(inFlightForKey('cerebras', 1)).toBe(1);
    expect(inFlightForKey('groq', 99)).toBe(0);
  });

  it('release frees the slot and is idempotent', () => {
    const id = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    expect(inFlightForKey('groq', 1)).toBe(1);

    releaseLease(id);
    expect(inFlightForKey('groq', 1)).toBe(0);
    // Overlapping cleanup paths must not double-decrement someone else's slot.
    releaseLease(id);
    releaseLease(id);
    expect(inFlightForKey('groq', 1)).toBe(0);
  });

  // #1878: the slow platforms allow a 120s attempt and a stream outlives its
  // headers, so a live lease must survive the old flat two-minute mark.
  it('keeps a lease past two minutes while the platform call may still be running', () => {
    vi.useFakeTimers();
    acquireLease('groq', 'llama-3.3-70b', 1, 100);
    expect(inFlightForKey('groq', 1)).toBe(1);

    vi.advanceTimersByTime(5 * 60 * 1000);
    expect(inFlightForKey('groq', 1)).toBe(1);
  });

  it('keeps a lease for a ten-minute call (AMD Radeon is built with a 600s timeout)', () => {
    vi.useFakeTimers();
    acquireLease('radeon', 'some-reasoning-model', 1, 100);
    vi.advanceTimersByTime(12 * 60 * 1000);
    expect(inFlightForKey('radeon', 1)).toBe(1);
  });

  it('never ages out a lease for a platform configured with no timeout', () => {
    vi.useFakeTimers();
    process.env.PROVIDER_TIMEOUT_GROQ = '0';
    acquireLease('groq', 'llama-3.3-70b', 1, 100);

    vi.advanceTimersByTime(60 * 60 * 1000);
    expect(inFlightForKey('groq', 1)).toBe(1);
  });

  it('ages out a leaked lease so a key cannot be blocked forever', () => {
    vi.useFakeTimers();
    acquireLease('groq', 'llama-3.3-70b', 1, 100);
    expect(inFlightForKey('groq', 1)).toBe(1);

    // Past the backstop age (30 min floor for a 120s platform timeout).
    vi.advanceTimersByTime(31 * 60 * 1000);
    expect(inFlightForKey('groq', 1)).toBe(0);
  });
});

describe('per-key concurrency cap', () => {
  beforeEach(() => {
    initDb(':memory:');
    resetLeases();
  });

  afterEach(() => {
    resetLeases();
    delete process.env.MAX_CONCURRENT_REQUESTS_PER_KEY;
    delete process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_GROQ;
  });

  it('is unlimited by default — capping every provider would cost throughput', () => {
    expect(getKeyConcurrencyPerKey('groq')).toBeNull();
    for (let i = 0; i < 25; i++) acquireLease('groq', 'llama-3.3-70b', 1, 100);
    expect(canUseKeyConcurrency('groq', 1)).toBe(true);
  });

  it('reads a per-platform env cap ahead of the global one', () => {
    process.env.MAX_CONCURRENT_REQUESTS_PER_KEY = '5';
    process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_GROQ = '2';
    expect(getKeyConcurrencyPerKey('groq')).toBe(2);
    expect(getKeyConcurrencyPerKey('cerebras')).toBe(5);
  });

  it('ignores a malformed cap rather than blocking everything', () => {
    process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_GROQ = 'not-a-number';
    expect(getKeyConcurrencyPerKey('groq')).toBeNull();
    process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_GROQ = '0';
    expect(getKeyConcurrencyPerKey('groq')).toBeNull();
    // An unusable env value lets the next level decide instead of going unlimited.
    process.env.MAX_CONCURRENT_REQUESTS_PER_KEY = '4';
    expect(getKeyConcurrencyPerKey('groq')).toBe(4);
  });

  it('dispatches a single request immediately at a cap of one', () => {
    process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_GROQ = '1';
    const id = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    // Nothing else is in the air, so an idle request must not queue for its own slot.
    expect(claim(id)).toBeUndefined();
    expect(canUseKeyConcurrency('groq', 1)).toBe(false);
  });

  it('blocks a key at its cap and frees it on release', () => {
    process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_GROQ = '1';
    const id = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    claim(id);

    const queued = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    expect(claim(queued)).toBeTypeOf('function');

    releaseLease(id);
    expect(canUseKeyConcurrency('groq', 1)).toBe(true);
    releaseLease(queued);
  });

  it('caps each key independently, so a sibling key stays available', () => {
    process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_GROQ = '1';
    const id = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    claim(id);

    // This is the point: the request fails over to key 2 instead of queueing
    // behind key 1 and collecting a 429.
    expect(canUseKeyConcurrency('groq', 1)).toBe(false);
    expect(canUseKeyConcurrency('groq', 2)).toBe(true);
  });

  it('a queued request does not shorten a sibling key', () => {
    process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_GROQ = '1';
    const held = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    claim(held);
    const parked = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    claim(parked);

    // Waiting for key 1 must not consume any of key 2's capacity.
    expect(canUseKeyConcurrency('groq', 2)).toBe(true);
    expect(claim(acquireLease('groq', 'llama-3.1-8b', 2, 100), 'groq', 2)).toBeUndefined();
  });

  it('counts a key busy on one model against a request for another', () => {
    process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_GROQ = '1';
    const id = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    claim(id);
    // Concurrency is metered per credential, not per model.
    expect(canUseKeyConcurrency('groq', 1)).toBe(false);
  });

  it('allows up to the cap and no further', () => {
    process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_GROQ = '3';
    const ids = [0, 1, 2].map(() => {
      const id = acquireLease('groq', 'llama-3.3-70b', 1, 100);
      expect(claim(id)).toBeUndefined();
      return id;
    });
    expect(inFlightForKey('groq', 1)).toBe(3);
    expect(canUseKeyConcurrency('groq', 1)).toBe(false);

    releaseLease(ids[0]!);
    expect(canUseKeyConcurrency('groq', 1)).toBe(true);
    ids.forEach(releaseLease);
  });
});

describe('stored cap: one setting per provider', () => {
  beforeEach(() => {
    initDb(':memory:');
    resetLeases();
  });

  afterEach(() => {
    resetLeases();
    delete process.env.MAX_CONCURRENT_REQUESTS_PER_KEY;
    delete process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_GROQ;
  });

  it('a stored provider cap wins over the stored global one, which wins over env', () => {
    process.env.MAX_CONCURRENT_REQUESTS_PER_KEY = '9';
    setMaxConcurrencyPerKey(7);
    setMaxConcurrencyPerKey(2, 'groq');

    expect(getKeyConcurrencyPerKey('groq')).toBe(2);
    expect(getKeyConcurrencyPerKey('cerebras')).toBe(7);

    // Removing the provider override hands the decision to the next level.
    setMaxConcurrencyPerKey(null, 'groq');
    expect(getKeyConcurrencyPerKey('groq')).toBe(7);
  });

  it('a stored 0 means unlimited and stops the cascade, so one provider can opt out', () => {
    process.env.MAX_CONCURRENT_REQUESTS_PER_KEY = '1';
    setMaxConcurrencyPerKey(1);
    setMaxConcurrencyPerKey(0, 'groq');

    expect(getKeyConcurrencyPerKey('groq')).toBeNull();
    expect(canUseKeyConcurrency('groq', 1)).toBe(true);
    // The global cap still applies to everyone else.
    expect(getKeyConcurrencyPerKey('cerebras')).toBe(1);
  });

  it('reports only what is stored, so the dashboard shows the saved value', () => {
    process.env.MAX_CONCURRENT_REQUESTS_PER_KEY = '9';
    expect(getMaxConcurrencyPerKey()).toBeNull(); // env is not a stored override
    setMaxConcurrencyPerKey(0);
    expect(getMaxConcurrencyPerKey()).toBe(0); // an explicit unlimited reads back as 0
    expect(getMaxConcurrencyPerKey('groq')).toBeNull();
  });

  it('lists every provider override without inventing one', () => {
    setMaxConcurrencyPerKey(5);
    setMaxConcurrencyPerKey(1, 'groq');
    setMaxConcurrencyPerKey(0, 'openrouter');
    expect(listMaxConcurrencyPerKeyOverrides()).toEqual({ groq: 1, openrouter: 0 });

    setMaxConcurrencyPerKey(null, 'groq');
    expect(listMaxConcurrencyPerKeyOverrides()).toEqual({ openrouter: 0 });
  });

  it('refuses a cap outside its range instead of storing something unroutable', () => {
    expect(() => setMaxConcurrencyPerKey(-1)).toThrow();
    expect(() => setMaxConcurrencyPerKey(MAX_CONCURRENCY_PER_KEY_LIMIT + 1)).toThrow();
    expect(() => setMaxConcurrencyPerKey(1.5)).toThrow();
    expect(getMaxConcurrencyPerKey()).toBeNull();

    setMaxConcurrencyPerKey(MAX_CONCURRENCY_PER_KEY_LIMIT);
    expect(getKeyConcurrencyPerKey('groq')).toBe(MAX_CONCURRENCY_PER_KEY_LIMIT);
  });

  it('routing reads the stored value on the next request, not after a cache expires', () => {
    setMaxConcurrencyPerKey(1, 'groq');
    const id = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    claim(id);
    expect(claim(acquireLease('groq', 'llama-3.3-70b', 1, 100))).toBeTypeOf('function');

    setMaxConcurrencyPerKey(2, 'groq');
    expect(claim(acquireLease('groq', 'llama-3.3-70b', 1, 100))).toBeUndefined();
  });
});

describe('key concurrency queue', () => {
  beforeEach(() => {
    initDb(':memory:');
    resetLeases();
  });

  afterEach(() => {
    resetLeases();
    delete process.env.MAX_CONCURRENT_REQUESTS_PER_KEY;
    delete process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_GROQ;
  });

  it('resolves immediately when no cap is set', async () => {
    const id = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    expect(claim(id)).toBeUndefined();
    expect(await waitForKeyConcurrency(id, 'groq', 1, 1_000)).toBe(true);
  });

  it('resolves immediately when the key has room', async () => {
    process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_GROQ = '3';
    const a = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    const b = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    claim(a);
    claim(b);

    const c = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    expect(await waitForKeyConcurrency(c, 'groq', 1, 1_000)).toBe(true);
  });

  it('a parked lease holds no slot, so the queue never waits on itself', async () => {
    process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_GROQ = '1';
    // The only lease in the air has not been granted a slot yet.
    const id = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    expect(claim(id)).toBeUndefined();
    releaseLease(id);

    const next = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    expect(await waitForKeyConcurrency(next, 'groq', 1, 1_000)).toBe(true);
  });

  it('queues and resolves when a slot frees', async () => {
    process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_GROQ = '1';
    const held = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    claim(held);

    const parked = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    const wait = claim(parked);
    expect(wait).toBeTypeOf('function');
    const pending = wait!(1_000);

    // Parked means waiting, not dispatched: no slot was taken.
    expect(await Promise.race([pending, Promise.resolve('pending')])).toBe('pending');

    releaseLease(held);
    expect(await pending).toBe(true);
    releaseLease(parked);
  });

  it('hands a freed slot to exactly one waiter, so a burst of releases never exceeds the cap', async () => {
    process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_GROQ = '1';
    const held = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    claim(held);
    const first = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    const second = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    const w1 = claim(first)!(1_000);
    const w2 = claim(second)!(1_000);

    // A release that arrives twice must not grant the same slot twice.
    releaseLease(held);
    releaseLease(held);

    expect(await Promise.race([w1, Promise.resolve('pending')])).toBe(true);
    expect(await Promise.race([w2, Promise.resolve('pending')])).toBe('pending');
    // Still exactly one request in the air for the key.
    expect(canUseKeyConcurrency('groq', 1)).toBe(false);

    releaseLease(first);
    expect(await w2).toBe(true);
    expect(canUseKeyConcurrency('groq', 1)).toBe(false);

    releaseLease(second);
    expect(canUseKeyConcurrency('groq', 1)).toBe(true);
  });

  it('queues FIFO: the request parked first takes the next slot', async () => {
    process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_GROQ = '1';
    const held = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    claim(held);
    const early = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    const late = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    const we = claim(early)!(1_000);
    const wl = claim(late)!(1_000);

    releaseLease(held);
    expect(await we).toBe(true);
    releaseLease(early);
    expect(await wl).toBe(true);
  });

  it('awaiting the same route twice queues it once', async () => {
    process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_GROQ = '1';
    const held = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    claim(held);
    const parked = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    const wait = claim(parked)!;

    const first = wait(1_000);
    const again = wait(1_000);
    expect(again).toBe(first);

    releaseLease(held);
    expect(await first).toBe(true);
    expect(await again).toBe(true);
  });

  it('a wait that runs out holds nothing and leaves no waiter behind', async () => {
    process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_GROQ = '1';
    const held = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    claim(held);
    const parked = acquireLease('groq', 'llama-3.3-70b', 1, 100);

    expect(await claim(parked)!(20)).toBe(false);
    // The timed-out attempt still holds no slot.
    expect(canUseKeyConcurrency('groq', 1)).toBe(false);
    releaseLease(parked);

    // Freeing the busy key must not wake the abandoned waiter: the queue is empty,
    // so the next request for the key dispatches instead of a ghost.
    releaseLease(held);
    const next = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    expect(claim(next)).toBeUndefined();
    expect(canUseKeyConcurrency('groq', 1)).toBe(false);
  });

  it('a route released while parked ends its wait without a slot', async () => {
    process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_GROQ = '1';
    const held = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    claim(held);
    const parked = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    const pending = claim(parked)!(1_000);

    releaseLease(parked);
    // Ends now, not when the budget runs out: nothing keeps the caller alive for a
    // request that has already gone away.
    const settledEarly = await Promise.race([
      pending,
      new Promise(resolve => setTimeout(() => resolve('still parked'), 100)),
    ]);
    expect(settledEarly).toBe(false);

    // The queue dropped the abandoned waiter, so the key's slot is still free for a
    // request that actually arrived.
    releaseLease(held);
    const next = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    expect(claim(next)).toBeUndefined();
  });

  it('an out-of-time caller queues nobody', async () => {
    process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_GROQ = '1';
    const held = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    claim(held);
    const parked = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    expect(await waitForKeyConcurrency(parked, 'groq', 1, 0)).toBe(false);
    expect(await waitForKeyConcurrency(parked, 'groq', 1, -5)).toBe(false);
    releaseLease(parked);
    releaseLease(held);
  });

  it('queues each key separately, so releasing one key leaves the other busy', async () => {
    process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_GROQ = '1';
    const id1 = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    const id2 = acquireLease('groq', 'llama-3.1-8b', 2, 100);
    claim(id1, 'groq', 1);
    claim(id2, 'groq', 2);

    expect(canUseKeyConcurrency('groq', 1)).toBe(false);
    expect(canUseKeyConcurrency('groq', 2)).toBe(false);

    releaseLease(id1);
    expect(canUseKeyConcurrency('groq', 1)).toBe(true);
    expect(canUseKeyConcurrency('groq', 2)).toBe(false);
    releaseLease(id2);
  });

  it('resetLeases ends parked waits instead of leaving them hanging', async () => {
    process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_GROQ = '1';
    const held = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    claim(held);
    const parked = acquireLease('groq', 'llama-3.3-70b', 1, 100);
    const pending = claim(parked)!(1_000);

    resetLeases();
    expect(await pending).toBe(false);
  });
});
