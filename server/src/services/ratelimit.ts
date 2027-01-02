// Sliding window rate limit tracker with SQLite persistence.

import { getDb, getSetting, setSetting } from '../db/index.js';
import { isLoopbackOrPrivateUrl } from '../lib/url-guard.js';
import { parseModelScope, scopeAllows } from '../lib/model-scope.js';
import { providerTimeoutMs } from '../lib/provider-timeout.js';
import { INPUT_TOKEN_CAP, isAccountRefusalError, isAccountSuspendedError, isBodySizeLimitMessage, isPaymentRequiredError } from '../lib/error-classify.js';

interface Window {
  timestamps: number[];
  tokenCount: number;
  tokenTimestamps: { ts: number; tokens: number }[];
}

// Key format: "platform:modelId:keyId:type" where type is rpm|rpd|tpm|tpd
const windows = new Map<string, Window>();
type RateLimitDb = ReturnType<typeof getDb>;
type UsageKind = 'request' | 'tokens';

function getWindow(key: string): Window {
  let w = windows.get(key);
  if (!w) {
    w = { timestamps: [], tokenCount: 0, tokenTimestamps: [] };
    windows.set(key, w);
  }
  return w;
}

function pruneTimestamps(timestamps: number[], windowMs: number, now: number): number[] {
  const cutoff = now - windowMs;
  return timestamps.filter(ts => ts > cutoff);
}

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

/** Milliseconds elapsed since the most recent midnight UTC. Used as the window
 *  width for provider-account daily caps, which reset on a day boundary rather
 *  than sliding. Never exceeds DAY, so it stays inside the usage-table retention. */
function msSinceUtcMidnight(now: number): number {
  return now - new Date(now).setUTCHours(0, 0, 0, 0);
}

const pacificDate = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles', year: 'numeric', month: 'numeric', day: 'numeric',
});
const pacificHour = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles', hour: 'numeric', hourCycle: 'h23',
});

/** Midnight Pacific on the Pacific date of `now`, plus `dayOffset` days, as
 *  epoch ms. Gemini daily quotas reset then, DST included (23/25-hour days).
 *  https://ai.google.dev/gemini-api/docs/rate-limits */
export function pacificMidnight(now: number, dayOffset = 0): number {
  const parts = pacificDate.formatToParts(now);
  const part = (name: string) => Number(parts.find(p => p.type === name)!.value);
  // 08:00 UTC on that Pacific date is either midnight (PST) or 01:00 (PDT).
  // Read the offset on that date, not now.
  const candidate = Date.UTC(part('year'), part('month') - 1, part('day') + dayOffset, 8);
  return candidate - Number(pacificHour.format(candidate)) * 3_600_000;
}

/** Midnight on the current date at a fixed UTC offset, plus `dayOffset` days. */
function fixedOffsetMidnight(now: number, utcOffsetHours: number, dayOffset = 0): number {
  const shift = utcOffsetHours * 3_600_000;
  return Math.floor((now + shift) / DAY) * DAY - shift + dayOffset * DAY;
}

/** Providers that document the wall-clock moment their daily quota resets: the
 *  start of the provider's day that contains `now`, plus `dayOffset` days. Add
 *  a provider only with a documented reset time; every other provider keeps
 *  the sliding day. */
const DAILY_RESETS: Record<string, (now: number, dayOffset?: number) => number> = {
  google: pacificMidnight,
  // "the counter resets at UTC midnight"
  // https://openrouter.ai/docs/client-sdks/typescript/models/freemodeldailyrequests
  openrouter: (now, dayOffset) => fixedOffsetMidnight(now, 0, dayOffset),
  // 450,000 shared free tokens a day, reset at 00:00 UTC.
  blaze: (now, dayOffset) => fixedOffsetMidnight(now, 0, dayOffset),
  // 10 shared free calls a day, reset at 00:00 China time (16:00 UTC).
  novai: (now, dayOffset) => fixedOffsetMidnight(now, 8, dayOffset),
};

/** The next documented daily reset of `platform` as epoch ms, or null when the
 *  provider documents none. */
export function nextDailyReset(platform: string, now = Date.now()): number | null {
  return Object.hasOwn(DAILY_RESETS, platform) ? DAILY_RESETS[platform]!(now, 1) : null;
}

/** Width of the per-model daily (rpd/tpd) window. It starts at the provider's
 *  documented reset: a sliding 24h kept a model whose 20 requests were spent
 *  at 23:00 PT skipped until about 23:00 the next day, with a fresh allowance
 *  waiting since midnight. Providers with no documented reset time keep the
 *  sliding day. */
function dailyWindowMs(platform: string, now: number): number {
  return Object.hasOwn(DAILY_RESETS, platform) ? now - DAILY_RESETS[platform]!(now) : DAY;
}

/** SQL condition (and its params) for "this rate_limit_usage row is inside its
 *  platform's current daily window", for grouped scans that read many
 *  platforms at once. It must match dailyWindowMs: the dashboard badge and the
 *  routing guardrail read through it, and a sliding day there kept showing a
 *  Gemini model as spent for hours after Google had reset (#2166). */
export function dailyWindowSql(now: number): { sql: string; params: Array<string | number> } {
  const platforms = Object.keys(DAILY_RESETS);
  return {
    sql: `created_at_ms > CASE platform ${platforms.map(() => 'WHEN ? THEN ?').join(' ')} ELSE ? END`,
    params: [...platforms.flatMap(p => [p, now - dailyWindowMs(p, now)]), now - DAY],
  };
}

function withDb<T>(fn: (db: RateLimitDb) => T): T | undefined {
  try {
    return fn(getDb());
  } catch {
    return undefined;
  }
}

// ── In-flight leases ──────────────────────────────────────────────────────────
// Usage is only recorded *after* an attempt succeeds, so between key selection
// and that write the router has no idea a request is already in the air. A lease
// makes that window visible. Today it backs the per-key concurrency cap; it is
// also the hook for counting provisional usage against the quota gates, which is
// what closes the check-then-act race under parallel load.
//
// Leases live in memory only: they describe requests this process currently has
// open, so there is nothing meaningful to persist and a restart correctly starts
// from zero.

interface Lease {
  platform: string;
  modelId: string;
  keyId: number;
  tokens: number;
  createdAt: number;
  /** Whether this lease occupies one of the key's concurrency slots. A request
   *  parked in the key's queue holds a lease but NOT a slot — counting it against
   *  the cap would make the queue wait on itself. */
  heldSlot: boolean;
  /** Set while the request waits for a slot; cleared when it is granted, times out,
   *  or the route is released before the wait settles. */
  waiting?: SlotWaiter;
}

interface SlotWaiter {
  /** Queue this waiter is parked in (`platform:keyId`). */
  queue: string;
  resolve: (granted: boolean) => void;
  /** The wait itself, so awaiting a parked route twice reads the same outcome instead
   *  of queueing the same request a second time. */
  promise: Promise<boolean>;
  timer?: NodeJS.Timeout;
}

/** What routing hands a route when its key is at the cap: await this to take the
 *  request's turn in the key's queue, bounded by `timeoutMs`. */
export type KeySlotWait = (timeoutMs: number) => Promise<boolean>;

const leases = new Map<number, Lease>();
let nextLeaseId = 1;

// A lease should always be released explicitly by the fallback loop's finally
// block. Pruning is the backstop for a path that somehow doesn't: without it a
// single leaked lease would count against a key's concurrency budget forever.
//
// The bound has to outlive the request it stands for, not the other way round. A
// flat two minutes did not: the slow platforms use a 120-second chat timeout and
// a streaming call keeps running after the response headers arrive, so a live
// lease was pruned mid-request, a second request saw neither the in-flight lease
// nor the recorded usage, and both could pass RPM, TPM, the daily cap and the
// concurrency cap. So the age comes from the platform's own timeout, with a
// floor and a margin, and a platform configured with no timeout at all
// (PROVIDER_TIMEOUT_<PLATFORM>=0) is never aged out. The floor is 30 minutes
// because the timeout read here is the env override or a 120s default, not a
// provider's built-in value: AMD Radeon is built with a 600s timeout for long
// reasoning calls, and a stream runs on past that first-byte deadline.
const LEASE_BACKSTOP_FLOOR_MS = 30 * MINUTE;
const LEASE_BACKSTOP_MARGIN_MS = 2 * MINUTE;
const DEFAULT_PROVIDER_TIMEOUT_MS = 120 * 1000;

function leaseMaxAgeMs(platform: string): number {
  const timeout = providerTimeoutMs(platform, DEFAULT_PROVIDER_TIMEOUT_MS);
  if (timeout === 0) return Number.POSITIVE_INFINITY;
  return Math.max(LEASE_BACKSTOP_FLOOR_MS, timeout * 2 + LEASE_BACKSTOP_MARGIN_MS);
}

function pruneLeases(now: number): void {
  if (leases.size === 0) return;
  let freed: string[] | undefined;
  for (const [id, lease] of leases) {
    if (now - lease.createdAt <= leaseMaxAgeMs(lease.platform)) continue;
    const waiter = lease.waiting;
    if (waiter) {
      // The request this lease stands for is gone: end its wait instead of leaving a
      // promise parked in a queue nothing will ever hand a slot to again.
      dequeueWaiter(id, waiter.queue);
      waiter.resolve(false);
    }
    if (lease.heldSlot) (freed ??= []).push(`${lease.platform}\u0000${lease.keyId}`);
    leases.delete(id);
  }
  // Slots the aged-out leases held are free now; hand each to the key's longest-waiting
  // request. Without this a queued request would sit until its own timer ran out while
  // the key sat below its cap.
  if (freed) {
    for (const pair of new Set(freed)) {
      const [platform, keyId] = pair.split('\u0000');
      handSlotToNextWaiter(platform, Number(keyId));
    }
  }
}

/**
 * Ceiling on the per-key concurrency cap the dashboard can store (#2401). The UI
 * offers a handful of steps; the cap is generous so a hand-written setting is not
 * silently clamped to it.
 */
export const MAX_CONCURRENCY_PER_KEY_LIMIT = 1000;

/**
 * Ceiling on how long a request may queue for a slot (#2401). The caller's remaining
 * time budget usually binds first; this keeps a queue from holding a request for
 * minutes when a surface declares a very generous timeout.
 */
export const MAX_KEY_CONCURRENCY_WAIT_MS = 30_000;

/** Requests this process currently has in flight against one platform+key. */
export function inFlightForKey(platform: string, keyId: number, now = Date.now()): number {
  pruneLeases(now);
  let count = 0;
  for (const lease of leases.values()) {
    if (lease.platform === platform && lease.keyId === keyId) count++;
  }
  return count;
}

// ── Per-key concurrency cap and queue ────────────────────────────────────────
// Many relays allow one (or a few) concurrent requests per credential, so parallel
// streams on one key mostly 429 each other. `maxConcurrencyPerKey` caps how many
// requests a key may have in the air at once; requests over the cap queue for a slot
// instead of failing.
//
// The queue is per key ("platform:keyId") and hands each freed slot to the
// longest-waiting request for THAT key, re-checking the cap at the moment of the
// hand-off. A queued request keeps its lease — so the quota it reserved stays visible
// to the usage gates — but not a slot: that is what keeps a queue from waiting on a
// slot the waiter itself is holding.

/** Setting key for the global cap; absent or 0 = unlimited (today's behaviour). */
export const MAX_CONCURRENCY_KEY = 'routing_max_concurrency_per_key';

/** Setting key for one provider's cap, which wins over the global one. */
export function platformConcurrencyKey(platform: string): string {
  return `routing_max_concurrency_per_key_${platform.toLowerCase()}`;
}

/** A stored cap: 0 means "explicitly unlimited", a positive integer is the cap, and
 *  undefined means the setting is absent or unusable, so the next level decides. */
function readStoredConcurrencyLimit(key: string): number | undefined {
  let raw: string | undefined;
  try {
    raw = getSetting(key);
  } catch {
    return undefined; // DB not ready — nothing stored
  }
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > MAX_CONCURRENCY_PER_KEY_LIMIT) return undefined;
  return n;
}

function readEnvConcurrencyLimit(name: string): number | null {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= MAX_CONCURRENCY_PER_KEY_LIMIT ? n : null;
}

/** Requests a key may have in the air at once, or null for unlimited. A provider's own
 *  stored value wins, then the global stored value, then the env vars; a stored 0 stops
 *  the cascade and means unlimited, which is how one provider opts out of a global cap.
 *
 *  Read on every check rather than cached: the cap is read from the same table the
 *  dashboard writes, so a saved setting takes effect on the next route instead of after
 *  a cache expires, and there is one code path that answers it. */
export function getKeyConcurrencyPerKey(platform: string): number | null {
  const forProvider = readStoredConcurrencyLimit(platformConcurrencyKey(platform));
  if (forProvider !== undefined) return forProvider === 0 ? null : forProvider;

  const global = readStoredConcurrencyLimit(MAX_CONCURRENCY_KEY);
  if (global !== undefined) return global === 0 ? null : global;

  return readEnvConcurrencyLimit(`MAX_CONCURRENT_REQUESTS_PER_KEY_${platform.toUpperCase()}`)
    ?? readEnvConcurrencyLimit('MAX_CONCURRENT_REQUESTS_PER_KEY');
}

/** Leases in the air that OCCUPY one of the key's slots. Queued requests are excluded:
 *  they hold a lease without a slot, so a queue never waits on a slot its own waiter is
 *  holding. */
function heldSlotsForKey(platform: string, keyId: number, now: number): number {
  pruneLeases(now);
  let count = 0;
  for (const lease of leases.values()) {
    if (lease.heldSlot && lease.platform === platform && lease.keyId === keyId) count++;
  }
  return count;
}

/** FIFO queues of lease ids parked for a slot, keyed "platform:keyId". */
const slotQueues = new Map<string, number[]>();

const slotQueueKey = (platform: string, keyId: number) => `${platform}:${keyId}`;

/**
 * True when the key is allowed another request in the air. Always true when no cap is
 * configured (the default). Non-blocking by design: routing walks the key list with it,
 * so an at-cap key loses its slot in the walk and a sibling key takes the request,
 * instead of every stream piling onto the key that happens to be free first.
 */
export function canUseKeyConcurrency(platform: string, keyId: number, now = Date.now()): boolean {
  const limit = getKeyConcurrencyPerKey(platform);
  if (limit === null) return true;
  return heldSlotsForKey(platform, keyId, now) < limit;
}

/**
 * Decide what routing does with a lease whose key is at the cap: return the function that
 * takes this request's turn in the key's queue, or undefined when the key has room (or no
 * cap applies) and the attempt dispatches immediately.
 *
 * Called while the key walk is still synchronous, so the lease exists but holds no slot:
 * queueing is decided, not started. The loop starts the wait with the time the request has
 * left, and only then dispatches. A queued request still holds its lease, so the quota it
 * reserved stays visible to the usage gates while it waits.
 */
export function queueForKeyConcurrency(
  leaseId: number,
  platform: string,
  keyId: number,
): KeySlotWait | undefined {
  const limit = getKeyConcurrencyPerKey(platform);
  if (limit === null) return undefined;
  if (heldSlotsForKey(platform, keyId, Date.now()) < limit) {
    const lease = leases.get(leaseId);
    if (lease) lease.heldSlot = true;
    return undefined;
  }
  return timeoutMs => waitForKeyConcurrency(leaseId, platform, keyId, timeoutMs);
}

/**
 * Take this route's turn in its key's queue. Resolves true when a slot was granted — the
 * lease holds it from then on — and false when the wait ran out.
 *
 * `timeoutMs` is the caller's remaining time budget, decided where the deadline lives
 * (the fallback loop): queuing must not keep a request alive past the deadline every
 * surface already enforces, so there is no independent queue timeout. A budget of zero
 * or less means the caller is already out of time and queues nobody.
 */
export function waitForKeyConcurrency(
  leaseId: number,
  platform: string,
  keyId: number,
  timeoutMs: number,
): Promise<boolean> {
  const lease = leases.get(leaseId);
  if (lease === undefined) return Promise.resolve(false);
  if (lease.waiting) return lease.waiting.promise; // already queued: same outcome
  const limit = getKeyConcurrencyPerKey(platform);
  if (limit === null) {
    // No cap after all: dispatch at once, holding no slot to count against anything.
    return Promise.resolve(true);
  }
  if (timeoutMs <= 0) return Promise.resolve(false);
  const budget = Math.min(timeoutMs, MAX_KEY_CONCURRENCY_WAIT_MS);

  // Claim the slot here rather than at selection: selection is synchronous and holds
  // nothing, so a request that is only a candidate must not consume the capacity of a
  // key it may never dispatch to.
  if (heldSlotsForKey(platform, keyId, Date.now()) < limit) {
    lease.heldSlot = true;
    return Promise.resolve(true);
  }

  const queueId = slotQueueKey(platform, keyId);
  let queue = slotQueues.get(queueId);
  if (!queue) {
    queue = [];
    slotQueues.set(queueId, queue);
  }

  let resolveWait: (granted: boolean) => void = () => {};
  const promise = new Promise<boolean>(resolve => { resolveWait = resolve; });
  let settled = false;
  const waiter: SlotWaiter = { queue: queueId, resolve: settle, promise };
  const queuedLease = lease;

  function settle(granted: boolean): void {
    if (settled) return;
    settled = true;
    if (waiter.timer) clearTimeout(waiter.timer);
    queuedLease.waiting = undefined;
    if (granted) queuedLease.heldSlot = true;
    resolveWait(granted);
  }

  lease.waiting = waiter;
  queue.push(leaseId);
  waiter.timer = setTimeout(() => {
    dequeueWaiter(leaseId, queueId);
    settle(false);
  }, budget);
  if (typeof waiter.timer.unref === 'function') waiter.timer.unref();
  return promise;
}

/** Removes a parked waiter from its queue. Safe to call twice. */
function dequeueWaiter(leaseId: number, queueId: string): void {
  const queue = slotQueues.get(queueId);
  if (!queue) return;
  const idx = queue.indexOf(leaseId);
  if (idx >= 0) queue.splice(idx, 1);
  if (queue.length === 0) slotQueues.delete(queueId);
}

/**
 * A slot just freed: give it to the longest-waiting request for this key, verifying the
 * cap again first. A request that needed no waiting can have taken the slot in the
 * meantime, and one release must not hand the same slot to two waiters.
 */
function handSlotToNextWaiter(platform: string, keyId: number): void {
  const queueId = slotQueueKey(platform, keyId);
  const queue = slotQueues.get(queueId);
  if (!queue || queue.length === 0) return;
  const limit = getKeyConcurrencyPerKey(platform);
  if (limit === null) return;
  if (heldSlotsForKey(platform, keyId, Date.now()) >= limit) return;
  const leaseId = queue[0];
  const lease = leases.get(leaseId);
  dequeueWaiter(leaseId, queueId);
  if (lease === undefined) {
    // The route was released while queued (client gone / attempt abandoned): the queue
    // must not stay headed by a waiter that no longer exists.
    handSlotToNextWaiter(platform, keyId);
    return;
  }
  const waiter = lease.waiting;
  if (waiter) {
    lease.waiting = undefined;
    waiter.resolve(true);
  } else {
    lease.heldSlot = true;
  }
}

/** Take a lease for an attempt about to be dispatched. Returns the id to release.
 *  The lease counts against the provisional usage gates immediately; it occupies one of
 *  the key's concurrency slots only once `queueForKeyConcurrency` (or the wait it returns)
 *  grants one, so a candidate that never dispatches — or one parked in the queue — cannot
 *  short the key. */
export function acquireLease(
  platform: string,
  modelId: string,
  keyId: number,
  tokens: number,
  now = Date.now(),
): number {
  pruneLeases(now);
  const id = nextLeaseId++;
  leases.set(id, { platform, modelId, keyId, tokens, createdAt: now, heldSlot: false });
  return id;
}

/** Release a lease: free the slot it held and hand that slot to the key's longest-waiting
 *  request. Idempotent, so overlapping cleanup paths cannot double-free. */
export function releaseLease(leaseId: number): void {
  const lease = leases.get(leaseId);
  if (lease === undefined) return;
  const waiter = lease.waiting;
  lease.waiting = undefined;
  if (waiter) {
    // Released while parked: the route is gone, so its wait ends now rather than running
    // out at the end of its budget, and the queue drops it instead of handing the slot
    // to a waiter nobody is waiting for.
    dequeueWaiter(leaseId, waiter.queue);
    waiter.resolve(false);
  }
  const heldSlot = lease.heldSlot;
  leases.delete(leaseId);
  if (heldSlot) handSlotToNextWaiter(lease.platform, lease.keyId);
}

/** Test seam: drop all leases, queued waiters and slot timers. */
export function resetLeases(): void {
  for (const lease of leases.values()) {
    const waiter = lease.waiting;
    if (waiter) {
      waiter.resolve(false);
      if (waiter.timer) clearTimeout(waiter.timer);
    }
  }
  leases.clear();
  slotQueues.clear();
  nextLeaseId = 1;
}

// ── Provisional usage ─────────────────────────────────────────────────────────
// Every gate below adds in-flight leases on top of the recorded counters. This is
// what closes the check-then-act race: routeRequest is synchronous but usage is
// only written after the awaited provider call, so N concurrent requests all read
// the same pre-check and every one of them passes — then they collectively blow
// through the limit and collect real 429s. Counting leases makes the second
// caller see the first one's request.
//
// A lease is released just after the success write, so for a brief instant a
// completed request is counted twice. That errs toward under-dispatching by one,
// which is the safe direction for a free tier, and lasts microseconds.

function provisionalRequests(platform: string, modelId: string, keyId: number, now: number): number {
  pruneLeases(now);
  let count = 0;
  for (const lease of leases.values()) {
    if (lease.platform === platform && lease.modelId === modelId && lease.keyId === keyId) count++;
  }
  return count;
}

function provisionalTokens(platform: string, modelId: string, keyId: number, now: number): number {
  pruneLeases(now);
  let total = 0;
  for (const lease of leases.values()) {
    if (lease.platform === platform && lease.modelId === modelId && lease.keyId === keyId) total += lease.tokens;
  }
  return total;
}

/** In-flight requests for a provider account+key across every model — the
 *  provider-wide analogue, for the account-level gates. */
function provisionalProviderRequests(platform: string, keyId: number, now: number): number {
  return inFlightForKey(platform, keyId, now);
}

function provisionalProviderTokens(platform: string, keyId: number, now: number): number {
  pruneLeases(now);
  let total = 0;
  for (const lease of leases.values()) {
    if (lease.platform === platform && lease.keyId === keyId) total += lease.tokens;
  }
  return total;
}

// Retention sweep for rate_limit_usage. The only index on the table is
// idx_rate_limit_usage_lookup(platform, model_id, key_id, kind, created_at_ms),
// which a bare `created_at_ms <= ?` predicate cannot use — the prune is a full
// table scan. Running it inside every insert put that scan on the hot request
// path, so it is throttled: rows are kept for a DAY and every counter query is
// bounded by its own `created_at_ms > ?` filter, so letting expired rows linger
// for up to a minute costs nothing but a few stale rows.
const USAGE_PRUNE_INTERVAL_MS = MINUTE;
let lastUsagePruneMs = 0;

/** True when the row actually reached the DB. Callers use this to decide
 *  whether the in-memory windows have to carry the count instead. */
function recordUsage(
  platform: string,
  modelId: string,
  keyId: number,
  kind: UsageKind,
  tokens: number,
  now: number,
): boolean {
  return withDb(db => {
    db.prepare(`
      INSERT INTO rate_limit_usage (platform, model_id, key_id, kind, tokens, created_at_ms)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(platform, modelId, keyId, kind, tokens, now);
    // `now < lastUsagePruneMs` covers a clock step backwards (NTP correction,
    // a suspended host resuming) — without it a jump forward would wedge the
    // prune off until real time caught up again.
    if (now - lastUsagePruneMs >= USAGE_PRUNE_INTERVAL_MS || now < lastUsagePruneMs) {
      lastUsagePruneMs = now;
      db.prepare('DELETE FROM rate_limit_usage WHERE created_at_ms <= ?').run(now - DAY);
    }
    return true;
  }) ?? false;
}

function countPersistedRequests(
  platform: string,
  modelId: string,
  keyId: number,
  windowMs: number,
  now: number,
): number | undefined {
  return withDb(db => {
    const row = db.prepare(`
      SELECT COUNT(*) AS used
        FROM rate_limit_usage
       WHERE platform = ?
         AND model_id = ?
         AND key_id = ?
         AND kind = 'request'
         AND created_at_ms > ?
    `).get(platform, modelId, keyId, now - windowMs) as { used: number };
    return row.used;
  });
}

function sumPersistedTokens(
  platform: string,
  modelId: string,
  keyId: number,
  windowMs: number,
  now: number,
): number | undefined {
  return withDb(db => {
    const row = db.prepare(`
      SELECT COALESCE(SUM(tokens), 0) AS used
        FROM rate_limit_usage
       WHERE platform = ?
         AND model_id = ?
         AND key_id = ?
         AND kind = 'tokens'
         AND created_at_ms > ?
    `).get(platform, modelId, keyId, now - windowMs) as { used: number };
    return row.used;
  });
}

function memoryRequestCount(key: string, windowMs: number, now: number): number {
  const w = getWindow(key);
  w.timestamps = pruneTimestamps(w.timestamps, windowMs, now);
  return w.timestamps.length;
}

function memoryTokenCount(key: string, windowMs: number, now: number): number {
  const w = getWindow(key);
  w.tokenTimestamps = w.tokenTimestamps.filter(t => t.ts > now - windowMs);
  return w.tokenTimestamps.reduce((sum, t) => sum + t.tokens, 0);
}

function requestCount(
  platform: string,
  modelId: string,
  keyId: number,
  windowMs: number,
  now: number,
): number {
  const persisted = countPersistedRequests(platform, modelId, keyId, windowMs, now);
  if (persisted !== undefined) return persisted;
  const type = windowMs === MINUTE ? 'rpm' : 'rpd';
  return memoryRequestCount(`${platform}:${modelId}:${keyId}:${type}`, windowMs, now);
}

function tokenCount(
  platform: string,
  modelId: string,
  keyId: number,
  windowMs: number,
  now: number,
): number {
  const persisted = sumPersistedTokens(platform, modelId, keyId, windowMs, now);
  if (persisted !== undefined) return persisted;
  const type = windowMs === MINUTE ? 'tpm' : 'tpd';
  return memoryTokenCount(`${platform}:${modelId}:${keyId}:${type}`, windowMs, now);
}

export function canMakeRequest(
  platform: string,
  modelId: string,
  keyId: number,
  limits: { rpm: number | null; rpd: number | null; tpm: number | null; tpd: number | null },
): boolean {
  const now = Date.now();
  // In-flight requests count against both windows: a lease means the request is
  // happening now, so it belongs to this minute and to today.
  const inFlight = provisionalRequests(platform, modelId, keyId, now);

  if (limits.rpm !== null) {
    if (requestCount(platform, modelId, keyId, MINUTE, now) + inFlight >= limits.rpm) return false;
  }

  if (limits.rpd !== null) {
    if (requestCount(platform, modelId, keyId, dailyWindowMs(platform, now), now) + inFlight >= limits.rpd) return false;
  }

  return true;
}

export function canUseTokens(
  platform: string,
  modelId: string,
  keyId: number,
  estimatedTokens: number,
  limits: { tpm: number | null; tpd: number | null },
): boolean {
  const now = Date.now();
  // Tokens already promised to in-flight attempts on this model+key.
  const inFlight = provisionalTokens(platform, modelId, keyId, now);

  if (limits.tpm !== null) {
    const used = tokenCount(platform, modelId, keyId, MINUTE, now);
    if (used + inFlight + estimatedTokens > limits.tpm) return false;
  }

  if (limits.tpd !== null) {
    const used = tokenCount(platform, modelId, keyId, dailyWindowMs(platform, now), now);
    if (used + inFlight + estimatedTokens > limits.tpd) return false;
  }

  return true;
}

// ── Window utilization for the routing guardrail (#899) ──────────────────────
// Everything above answers a yes/no question on the hot path: may THIS key
// serve THIS request. The router also needs a graded one — "how much of its
// window quota has this model already burned" — so it can steer traffic away
// from a model at 95% of its daily cap before that cap actually rejects
// anything. See rateWindowHeadroomFactor in scoring.ts for what is done with
// the number.
//
// Cost is the whole design constraint: this runs per chain entry per request,
// and the naive shape is four counts per model × key. So it is one grouped scan
// of rate_limit_usage plus one read of api_keys, memoised for a few seconds and
// shared by every entry of every chain — the same trade getKeyQuotaHeadroom
// makes in provider-quota.ts. Per-entry work is then pure in-memory arithmetic
// over the model's own limit columns, which the router already has in hand.

export interface WindowLimits {
  rpm: number | null;
  rpd: number | null;
  tpm: number | null;
  tpd: number | null;
}

interface KeyWindowUsage { rpm: number; rpd: number; tpm: number; tpd: number }
const NO_WINDOW_USAGE: KeyWindowUsage = { rpm: 0, rpd: 0, tpm: 0, tpd: 0 };

interface EligibleKey { id: number; baseUrl: string | null; scope: Set<string> | null }

interface WindowUsageSnapshot {
  db: unknown;
  at: number;
  usage: Map<string, KeyWindowUsage>;
  keysByPlatform: Map<string, EligibleKey[]>;
  baseUrlByKeyId: Map<number, string | null>;
}

/** Utilization moves on the timescale of a rate-limit window, not a request, so
 *  a few seconds of staleness is invisible to a guardrail while the query count
 *  drops to ~one per burst. The hard gates above are unaffected — they still
 *  read live counts, so nothing here can let a request through a real limit. */
const WINDOW_USAGE_TTL_MS = 5_000;

// The Db handle is part of the cache identity, so reconnecting (tests, a
// restore) invalidates the snapshot rather than serving another database's
// numbers.
let windowUsageSnapshot: WindowUsageSnapshot | null = null;

function usageCacheKey(platform: string, modelId: string, keyId: number): string {
  return `${platform}\u0000${modelId}\u0000${keyId}`;
}

function buildWindowUsageSnapshot(now: number): WindowUsageSnapshot | null {
  return withDb(db => {
    // One grouped scan replaces four counts per model × key. Same windows the
    // gates above enforce: a sliding minute for rpm/tpm, a sliding day for
    // rpd/tpd (from the provider's documented reset, see dailyWindowMs). Rows
    // older than a day are pruned on write, but the WHERE keeps this correct
    // even when a prune has not run yet.
    const day = dailyWindowSql(now);
    const rows = db.prepare(`
      SELECT platform, model_id, key_id,
             SUM(CASE WHEN kind = 'request' AND created_at_ms > ? THEN 1 ELSE 0 END) AS rpm_used,
             SUM(CASE WHEN kind = 'request' AND ${day.sql} THEN 1 ELSE 0 END) AS rpd_used,
             SUM(CASE WHEN kind = 'tokens' AND created_at_ms > ? THEN tokens ELSE 0 END) AS tpm_used,
             SUM(CASE WHEN kind = 'tokens' AND ${day.sql} THEN tokens ELSE 0 END) AS tpd_used
        FROM rate_limit_usage
       WHERE created_at_ms > ?
       GROUP BY platform, model_id, key_id
    `).all(now - MINUTE, ...day.params, now - MINUTE, ...day.params, now - DAY) as Array<{
      platform: string; model_id: string; key_id: number;
      rpm_used: number; rpd_used: number; tpm_used: number; tpd_used: number;
    }>;

    const usage = new Map<string, KeyWindowUsage>();
    for (const r of rows) {
      usage.set(usageCacheKey(r.platform, r.model_id, r.key_id), {
        rpm: r.rpm_used, rpd: r.rpd_used, tpm: r.tpm_used, tpd: r.tpd_used,
      });
    }

    // Mirror the router's key eligibility (selectKeyForModel): enabled +
    // healthy/unknown, and the model scope must admit the model. The custom
    // endpoint check needs base_url for every row, disabled ones included, so
    // that map is built from the unfiltered read.
    const keyRows = db.prepare(
      'SELECT id, platform, base_url, model_scope_json, enabled, status FROM api_keys'
    ).all() as Array<{
      id: number; platform: string; base_url: string | null;
      model_scope_json: string | null; enabled: number; status: string;
    }>;

    const baseUrlByKeyId = new Map<number, string | null>();
    const keysByPlatform = new Map<string, EligibleKey[]>();
    for (const k of keyRows) {
      baseUrlByKeyId.set(k.id, k.base_url);
      if (k.enabled !== 1 || (k.status !== 'healthy' && k.status !== 'unknown')) continue;
      const list = keysByPlatform.get(k.platform) ?? [];
      list.push({ id: k.id, baseUrl: k.base_url, scope: parseModelScope(k.model_scope_json) });
      keysByPlatform.set(k.platform, list);
    }

    return { db, at: now, usage, keysByPlatform, baseUrlByKeyId };
  }) ?? null;
}

function getWindowUsageSnapshot(now: number): WindowUsageSnapshot | null {
  let db;
  try {
    db = getDb();
  } catch {
    return null;
  }
  const cached = windowUsageSnapshot;
  if (cached && cached.db === db && now - cached.at < WINDOW_USAGE_TTL_MS && now >= cached.at) {
    return cached;
  }
  const built = buildWindowUsageSnapshot(now);
  windowUsageSnapshot = built;
  return built;
}

/** Drop the memoised window snapshot. Tests use it to make a write visible
 *  immediately; production relies on the TTL. */
export function invalidateWindowUsage(): void {
  windowUsageSnapshot = null;
}

/** The busiest window of one key: the ratio that would reject its next request
 *  first. A key metered on several windows takes the WORST of them, because the
 *  binding constraint is what 429s. */
function keyWindowPressure(usage: KeyWindowUsage, limits: WindowLimits): number {
  let worst = 0;
  const ratios: Array<[number, number | null]> = [
    [usage.rpm, limits.rpm],
    [usage.rpd, limits.rpd],
    [usage.tpm, limits.tpm],
    [usage.tpd, limits.tpd],
  ];
  for (const [used, limit] of ratios) {
    if (limit == null || limit <= 0) continue;
    const r = used / limit;
    if (r > worst) worst = r;
  }
  return worst;
}

/**
 * Share of its binding rate-limit window a model has already consumed, as a
 * 0..1 fraction (0 idle, 1 exhausted). null = no opinion: the model declares no
 * window limits, has no routable key to measure, or the database is unreachable.
 *
 * Which key's numbers to report matters, and the answer is the same one the
 * dashboard's usage badge settled on (#921): the guardrail asks "how close is
 * this model to being unroutable", so it must follow the key the router would
 * pick NEXT, not the worst key on the account. A platform with one exhausted
 * key and one idle key routes perfectly well, so we take the ELIGIBLE key with
 * the MOST headroom.
 *
 * In-flight leases are deliberately not counted. They exist to close the
 * check-then-act race on the hard gates; this is a steering signal averaged over
 * a whole window, and folding a per-request quantity into a cached snapshot
 * would buy noise, not accuracy.
 */
export function modelWindowUsedFraction(
  model: { platform: string; modelId: string; keyId?: number | null },
  limits: WindowLimits,
  now = Date.now(),
): number | null {
  if (limits.rpm == null && limits.rpd == null && limits.tpm == null && limits.tpd == null) return null;
  const snap = getWindowUsageSnapshot(now);
  if (!snap) return null;

  const pool = snap.keysByPlatform.get(model.platform);
  if (!pool || pool.length === 0) return null; // nothing routable → a number would be fiction

  // A custom model belongs to one endpoint; only that endpoint's credentials can
  // serve it. Legacy rows (key_id NULL) keep the any-key match.
  const endpointBaseUrl = model.platform === 'custom' && model.keyId != null
    ? snap.baseUrlByKeyId.get(model.keyId) ?? null
    : null;

  let best: number | null = null;
  for (const k of pool) {
    if (!scopeAllows(k.scope, model.modelId)) continue;
    if (model.platform === 'custom' && model.keyId != null) {
      if (endpointBaseUrl == null ? k.id !== model.keyId : k.baseUrl !== endpointBaseUrl) continue;
    }
    const usage = snap.usage.get(usageCacheKey(model.platform, model.modelId, k.id)) ?? NO_WINDOW_USAGE;
    const pressure = keyWindowPressure(usage, limits);
    if (best === null || pressure < best) best = pressure;
    if (best === 0) break; // an untouched key is as good as it gets
  }
  if (best === null) return null; // every key scoped away from this model
  return Math.min(1, best);
}

// ── Provider-wide daily request caps (#162) ──
// Some providers enforce one daily REQUEST quota across the WHOLE account,
// shared by every model — not per model. OpenRouter's free tier is the classic
// case: ~1000 requests/day total (50/day if you've bought <10 credits) no
// matter how many different free models you spread them across. The
// per-(platform,model,key) rpd ledger can't see that, so without a provider-wide
// gate the router happily fires (models × rpd) requests and earns surprise 429s.
//
// Defaults below; override per provider with an env var, e.g.
//   PROVIDER_DAILY_REQUEST_CAP_OPENROUTER=50   (set 0 to disable the cap)
const DEFAULT_PROVIDER_DAILY_REQUEST_CAPS: Record<string, number> = {
  openrouter: 1000,
  // ModelScope's free tier moved to magic-grain (魔粒) metering in 2026-08:
  // ~250 魔粒/day account-wide at ~2 魔粒 per request (observed 2026-08-14)
  // ≈ 125 requests/day. 100 leaves margin for validation probes and for drift
  // between our ledger and the provider's own daily boundary (#581).
  modelscope: 100,
  // The international site publishes the same credits and prices (2026-12-27).
  modelscopeintl: 100,
  // Requesty's free tier is 200 requests/day per account, shared by every free
  // model (requesty.ai/free-models, no card). The catalog rows each carry
  // rpd 200, so without this gate the router could spend 200 per model. 180
  // leaves the same margin as ModelScope for cooldown probes and drift from
  // Requesty's own daily reset.
  requesty: 180,
  // NagaAI: every :free model, chat and speech, shares 100 requests/day per
  // account. 90 leaves the same kind of margin.
  nagaai: 90,
};

const DEFAULT_PROVIDER_DAILY_TOKEN_CAPS: Record<string, number> = {
  // NavyAI's free plan is one shared 150K-token/day pool per key. Individual
  // models carry token_multiplier values, so the provider-visible drain can be
  // higher than the OpenAI usage.total_tokens returned by /chat/completions.
  navy: 150_000,
};

// Per-minute caps that apply to the whole provider account rather than one model.
// The per-model rpm_limit cannot express these: NVIDIA NIM meters ~40 requests a
// minute across the entire account, so glm-4.7, minimax-m3 and deepseek all draw
// from one bucket. Without an account-level gate the router sees each model's own
// rpm as unspent — and a model row whose rpm_limit is NULL escapes pre-throttling
// entirely — so it keeps dispatching and eats real 429s.
const DEFAULT_PROVIDER_MINUTE_REQUEST_CAPS: Record<string, number> = {
  nvidia: 40,
  // APINex Free: 5 requests/minute per key shared across every model
  // (apinex.bond/api/public/rate-limits `rpmFree`), not 5 per model.
  apinex: 5,
  // Gonka Broker: `settings.maxRpm` from /test-auth on a free key (2026-12-25),
  // shared by chat and embeddings.
  gonkabroker: 6,
  // NagaAI: every :free model shares 10 requests/minute per account.
  nagaai: 10,
};

function readKeyDailyCap(keyId: number, column: 'daily_request_cap' | 'daily_token_cap'): number | null | undefined {
  return withDb(db => {
    try {
      const row = db.prepare(`SELECT ${column} AS cap FROM api_keys WHERE id = ?`).get(keyId) as { cap: number } | undefined;
      if (!row) return undefined;
      // 0 = no per-key override; fall back to platform env/default.
      if (!Number.isFinite(row.cap) || row.cap <= 0) return undefined;
      return row.cap;
    } catch {
      return undefined;
    }
  });
}

export function getProviderDailyRequestCap(platform: string, keyId?: number): number | null {
  if (keyId != null) {
    const override = readKeyDailyCap(keyId, 'daily_request_cap');
    if (override !== undefined) return override;
  }
  const raw = process.env[`PROVIDER_DAILY_REQUEST_CAP_${platform.toUpperCase()}`];
  if (raw !== undefined && raw.trim() !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return n === 0 ? null : n;
  }
  return DEFAULT_PROVIDER_DAILY_REQUEST_CAPS[platform] ?? null;
}

/** Account-wide requests-per-minute cap, or null when the provider has none.
 *  `PROVIDER_MINUTE_REQUEST_CAP_<PLATFORM>=0` disables the gate for that platform. */
export function getProviderMinuteRequestCap(platform: string): number | null {
  const raw = process.env[`PROVIDER_MINUTE_REQUEST_CAP_${platform.toUpperCase()}`];
  if (raw !== undefined && raw.trim() !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return n === 0 ? null : n;
  }
  return DEFAULT_PROVIDER_MINUTE_REQUEST_CAPS[platform] ?? null;
}

export function getProviderDailyTokenCap(platform: string, keyId?: number): number | null {
  if (keyId != null) {
    const override = readKeyDailyCap(keyId, 'daily_token_cap');
    if (override !== undefined) return override;
  }
  const raw = process.env[`PROVIDER_DAILY_TOKEN_CAP_${platform.toUpperCase()}`];
  if (raw !== undefined && raw.trim() !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return n === 0 ? null : n;
  }
  return DEFAULT_PROVIDER_DAILY_TOKEN_CAPS[platform] ?? null;
}

function countPersistedProviderRequests(
  platform: string,
  keyId: number,
  windowMs: number,
  now: number,
): number | undefined {
  return withDb(db => {
    const row = db.prepare(`
      SELECT COUNT(*) AS used
        FROM rate_limit_usage
       WHERE platform = ?
         AND key_id = ?
         AND kind = 'request'
         AND created_at_ms > ?
    `).get(platform, keyId, now - windowMs) as { used: number };
    return row.used;
  });
}

// Total requests today for a provider account+key, summed across every model.
// "Today" is the window since midnight UTC, not a sliding 24h: real provider
// account caps (OpenRouter, NVIDIA) reset on a wall-clock day boundary, so a
// sliding window keeps a provider benched well past its actual reset — a burst
// at 23:00 UTC would still be counted against the account at 22:00 the next day.
export function providerDailyRequestCount(platform: string, keyId: number, now = Date.now()): number {
  const windowMs = msSinceUtcMidnight(now);
  const persisted = countPersistedProviderRequests(platform, keyId, windowMs, now);
  if (persisted !== undefined) return persisted;
  // DB-unavailable fallback: sum the per-model rpd windows for this platform+key.
  // Window key format is "platform:modelId:keyId:rpd" (modelId may contain ':').
  let total = 0;
  for (const [key, w] of windows) {
    if (key.startsWith(`${platform}:`) && key.endsWith(`:${keyId}:rpd`)) {
      total += pruneTimestamps(w.timestamps, windowMs, now).length;
    }
  }
  return total;
}

// False when this provider account+key has hit its shared daily request cap, so
// the router skips every model on that provider for this key until UTC-ish reset.
export function canUseProvider(platform: string, keyId: number, now = Date.now()): boolean {
  const cap = getProviderDailyRequestCap(platform, keyId);
  if (cap === null) return true;
  const used = providerDailyRequestCount(platform, keyId, now) + provisionalProviderRequests(platform, keyId, now);
  return used < cap;
}

/** Requests in the last minute for a provider account+key, across every model. */
export function providerMinuteRequestCount(platform: string, keyId: number, now = Date.now()): number {
  const persisted = countPersistedProviderRequests(platform, keyId, MINUTE, now);
  if (persisted !== undefined) return persisted;
  // DB-unavailable fallback: sum the per-model rpm windows for this platform+key.
  let total = 0;
  for (const [key, w] of windows) {
    if (key.startsWith(`${platform}:`) && key.endsWith(`:${keyId}:rpm`)) {
      total += pruneTimestamps(w.timestamps, MINUTE, now).length;
    }
  }
  return total;
}

// False when this provider account+key has spent its shared per-minute request
// budget, so the router skips every model on that provider rather than learning
// the limit again from a 429 on each one in turn.
export function canUseProviderMinute(platform: string, keyId: number, now = Date.now()): boolean {
  const cap = getProviderMinuteRequestCap(platform);
  if (cap === null) return true;
  const used = providerMinuteRequestCount(platform, keyId, now) + provisionalProviderRequests(platform, keyId, now);
  return used < cap;
}

type ModelQuotaRow = { tpd_limit: number | null; monthly_token_budget: string | null };

function multiplierFromQuotaRow(row: ModelQuotaRow | undefined, dailyCap: number): number {
  if (!row) return 1;

  const fromLabel = row.monthly_token_budget?.match(/(?:^|[\u00b7(\s])(\d+(?:\.\d+)?)x\b/i);
  if (fromLabel) {
    const n = Number(fromLabel[1]);
    if (Number.isFinite(n) && n > 0) return n;
  }

  const tpd = row.tpd_limit;
  if (tpd != null && tpd > 0 && tpd < dailyCap) return dailyCap / tpd;
  return 1;
}

function getProviderTokenMultiplier(platform: string, modelId: string, dailyCap: number): number {
  if (platform !== 'navy') return 1;
  return withDb(db => {
    const row = db.prepare(`
      SELECT tpd_limit, monthly_token_budget
        FROM models
       WHERE platform = ? AND model_id = ?
       LIMIT 1
    `).get(platform, modelId) as ModelQuotaRow | undefined;
    return multiplierFromQuotaRow(row, dailyCap);
  }) ?? 1;
}

function providerBilledTokens(platform: string, modelId: string, rawTokens: number, dailyCap?: number | null): number {
  if (rawTokens <= 0) return 0;
  const cap = dailyCap === undefined ? getProviderDailyTokenCap(platform) : dailyCap;
  if (cap === null) return rawTokens;
  const multiplier = getProviderTokenMultiplier(platform, modelId, cap);
  return Math.ceil(rawTokens * multiplier);
}

function sumPersistedProviderTokens(
  platform: string,
  keyId: number,
  windowMs: number,
  now: number,
): number | undefined {
  const dailyCap = getProviderDailyTokenCap(platform, keyId);
  if (dailyCap === null) return 0;

  return withDb(db => {
    const rows = db.prepare(`
      SELECT rlu.model_id, COALESCE(SUM(rlu.tokens), 0) AS used,
             m.tpd_limit, m.monthly_token_budget
        FROM rate_limit_usage rlu
        LEFT JOIN models m ON m.platform = rlu.platform AND m.model_id = rlu.model_id
       WHERE rlu.platform = ?
         AND rlu.key_id = ?
         AND rlu.kind = 'tokens'
         AND rlu.created_at_ms > ?
       GROUP BY rlu.model_id
    `).all(platform, keyId, now - windowMs) as (ModelQuotaRow & { model_id: string; used: number })[];

    return rows.reduce((sum, row) => {
      const multiplier = platform === 'navy' ? multiplierFromQuotaRow(row, dailyCap) : 1;
      return sum + Math.ceil(row.used * multiplier);
    }, 0);
  });
}

// Midnight-UTC boundary, for the same reason as providerDailyRequestCount.
export function providerDailyTokenCount(platform: string, keyId: number, now = Date.now()): number {
  const windowMs = msSinceUtcMidnight(now);
  const persisted = sumPersistedProviderTokens(platform, keyId, windowMs, now);
  if (persisted !== undefined) return persisted;

  const cap = getProviderDailyTokenCap(platform, keyId);
  let total = 0;
  const suffix = `:${keyId}:tpd`;
  for (const [key, w] of windows) {
    if (!key.startsWith(`${platform}:`) || !key.endsWith(suffix)) continue;
    const modelId = key.slice(platform.length + 1, -suffix.length);
    // Read-only: the tpd window is shared with the per-model 24h token check, so
    // narrowing it to the midnight boundary here must not prune the stored entries.
    const raw = w.tokenTimestamps
      .filter(t => t.ts > now - windowMs)
      .reduce((sum, t) => sum + t.tokens, 0);
    total += providerBilledTokens(platform, modelId, raw, cap);
  }
  return total;
}

export function canUseProviderTokens(
  platform: string,
  keyId: number,
  modelId: string,
  estimatedTokens: number,
  now = Date.now(),
): boolean {
  const cap = getProviderDailyTokenCap(platform, keyId);
  if (cap === null) return true;
  const used = providerDailyTokenCount(platform, keyId, now)
    + providerBilledTokens(platform, modelId, provisionalProviderTokens(platform, keyId, now), cap);
  return used + providerBilledTokens(platform, modelId, estimatedTokens, cap) <= cap;
}

// ── Degraded-mode memory windows ─────────────────────────────────────────────
// The in-memory windows are a FALLBACK for the persisted counters: requestCount
// / tokenCount / providerDailyRequestCount all prefer the DB and only consult
// memory when the DB refuses to answer. So on a healthy server nothing ever
// reads these arrays — and pruning happens only on the read path, which means
// nothing ever trimmed them either: every recorded request leaked one timestamp
// (and one {ts, tokens} object) for the lifetime of the process.
//
// Record in memory only when the persisted write actually failed, and prune the
// window as we push so a long DB outage cannot grow it past its own width
// either. Degraded-mode behavior is unchanged: the same timestamps land in the
// same windows whenever the DB is the one that could not record them.
function pushMemoryRequest(key: string, windowMs: number, now: number) {
  const w = getWindow(key);
  w.timestamps = pruneTimestamps(w.timestamps, windowMs, now);
  w.timestamps.push(now);
}

function pushMemoryTokens(key: string, windowMs: number, now: number, tokens: number) {
  const w = getWindow(key);
  w.tokenTimestamps = w.tokenTimestamps.filter(t => t.ts > now - windowMs);
  w.tokenTimestamps.push({ ts: now, tokens });
}

export function recordRequest(platform: string, modelId: string, keyId: number) {
  const now = Date.now();

  if (!recordUsage(platform, modelId, keyId, 'request', 0, now)) {
    pushMemoryRequest(`${platform}:${modelId}:${keyId}:rpm`, MINUTE, now);
    pushMemoryRequest(`${platform}:${modelId}:${keyId}:rpd`, DAY, now);
  }

  clearNullLimitHits(platform, modelId, keyId);
  clearCooldownHits(platform, modelId, keyId);
}

export function recordTokens(
  platform: string,
  modelId: string,
  keyId: number,
  tokens: number,
) {
  const now = Date.now();

  if (!recordUsage(platform, modelId, keyId, 'tokens', tokens, now)) {
    pushMemoryTokens(`${platform}:${modelId}:${keyId}:tpm`, MINUTE, now, tokens);
    pushMemoryTokens(`${platform}:${modelId}:${keyId}:tpd`, DAY, now, tokens);
  }
}

// Cooldown: when a provider returns 429, block that model+key for a period
const cooldowns = new Map<string, number>(); // key -> expiry timestamp

// ── Cooldown provenance ───────────────────────────────────────────────────────
// Recorded at setCooldown time so the cooldown-probe recovery job (services/
// cooldown-probe.ts) can tell OUR guesses apart from provider-stated facts:
//   'heuristic'     — our own pessimistic bench (transient 90s, escalation
//                     ladder, auth-failure bench, empty-completion). Often
//                     outlives the actual outage, so probe-eligible.
//   'authoritative' — backed by an explicit provider retry time (Retry-After
//                     that determined the expiry, daily-quota reset). A fact,
//                     not a guess: never probed.
//   'credit'        — 402 out-of-credits. A key-validation probe succeeding is
//                     no evidence the account was topped up, so never probed.
//   'tier'          — 403 model-not-on-tier. Same reasoning: the key validates
//                     fine while the model stays gated, so never probed.
//   'checkin'       — APINex daily website check-in. Operator-resumable, but
//                     never allowed to overwrite a provider-confirmed hold.
export type CooldownSource = 'heuristic' | 'authoritative' | 'credit' | 'tier' | 'checkin';

// Escalating cooldown: track hits per key over a rolling 24h window so a
// daily-quota exhaustion (OpenRouter free: 50/day, Cohere free: 33/day, etc.)
// quarantines the key for the rest of the day instead of looping through
// the 2-minute cooldown 20 times per request and consuming every fallback slot.
// In-memory only — state resets on restart, which is fine (a clean restart
// will re-escalate on the next 429 if the quota is genuinely exhausted).
// A successful request clears the counter (recordRequest → clearCooldownHits),
// same reversibility contract as nullLimitHits: a served request proves the
// quota is NOT exhausted right now, so the next failure starts the ladder over
// instead of inheriting up-to-24h steps from stale hits. While a daily quota is
// genuinely spent no successes can occur (the counters/cooldowns gate routing),
// so the intended escalation-across-the-day behavior is untouched.
const cooldownHits = new Map<string, number[]>(); // key -> timestamps of recent cooldown set events
const HOUR = 60 * MINUTE;
const COOLDOWN_DURATIONS = [
  2 * MINUTE,   // 1st hit in 24h
  10 * MINUTE,  // 2nd
  HOUR,         // 3rd
  DAY,          // 4th and beyond
];

/** The stored cap: the global one, or one provider's when `platform` is given. Reports
 *  only what was saved — unlike `getKeyConcurrencyPerKey` it never resolves the cascade
 *  or falls back to the env vars — so `null` means "no override stored". A stored 0
 *  (unlimited for that provider) reads back as 0. */
export function getMaxConcurrencyPerKey(platform?: string): number | null {
  const key = platform ? platformConcurrencyKey(platform) : MAX_CONCURRENCY_KEY;
  let raw: string | undefined;
  try {
    raw = getSetting(key);
  } catch {
    return null; // DB not ready — nothing to show
  }
  if (raw === undefined || raw.trim() === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > MAX_CONCURRENCY_PER_KEY_LIMIT) return null;
  return n;
}

/** Every provider that overrides the global cap, as `platform -> cap`. Read straight
 *  from the settings table so the dashboard list and the routing decision cannot drift
 *  apart into two different pictures of the same config. */
export function listMaxConcurrencyPerKeyOverrides(): Record<string, number> {
  const prefix = `${MAX_CONCURRENCY_KEY}_`;
  // LIKE treats `_` as a single-character wildcard, so the setting name is escaped to
  // match itself: without it the global key would also be reported as an override.
  const pattern = `${prefix.replace(/_/g, '\\_')}%`;
  let rows: { key: string; value: string }[];
  try {
    rows = getDb().prepare("SELECT key, value FROM settings WHERE key LIKE ? ESCAPE '\\'")
      .all(pattern) as { key: string; value: string }[];
  } catch {
    return {};
  }
  const overrides: Record<string, number> = {};
  for (const row of rows) {
    const platform = row.key.slice(prefix.length);
    if (!platform) continue;
    const n = Number(row.value);
    if (Number.isInteger(n) && n >= 0 && n <= MAX_CONCURRENCY_PER_KEY_LIMIT) overrides[platform] = n;
  }
  return overrides;
}

/** Stores the cap — globally, or for one provider. `null` removes the stored value so
 *  the next level (global setting, then env) decides; `0` is stored as an explicit
 *  "unlimited", which is how one provider opts out of a global cap. */
export function setMaxConcurrencyPerKey(value: number | null, platform?: string): void {
  const db = getDb();
  const key = platform ? platformConcurrencyKey(platform) : MAX_CONCURRENCY_KEY;
  if (value === null) {
    db.prepare('DELETE FROM settings WHERE key = ?').run(key);
    return;
  }
  if (!Number.isInteger(value) || value < 0 || value > MAX_CONCURRENCY_PER_KEY_LIMIT) {
    throw new Error(`max concurrency per key must be an integer between 0 and ${MAX_CONCURRENCY_PER_KEY_LIMIT}`);
  }
  setSetting(key, String(value));
}
// The ladder above assumes a provider whose 429s mean what they say. Relay
// endpoints often don't: a "busy" blip clears in minutes, yet a handful of them
// per key walked every key+model pair of a pool onto a 24h bench with no way
// back but the per-key reset button. `routing_cooldown_ceiling_ms` caps how
// long OUR rate-limit guesses may bench a route. It never shortens a
// provider-stated retry time (Retry-After, daily-quota reset): those are facts,
// and re-hammering a provider that told us when to come back would only burn
// quota. Nor does it shorten the terminal 402/403 benches below (#2400): out of
// credits or off-tier needs a top-up or a plan change, and a 10-minute cap had
// such a key retried about 144 times a day. Unset = unchanged behaviour (the
// ladder tops out at a day).
export const COOLDOWN_CEILING_KEY = 'routing_cooldown_ceiling_ms';
export const MIN_COOLDOWN_CEILING_MS = MINUTE;
export const MAX_COOLDOWN_CEILING_MS = DAY;

/** The configured ceiling in ms, or null when unset/invalid (no cap). Read
 *  through a try/catch like every other DB touch in this module so a failure
 *  before the DB is ready degrades to "no cap" instead of throwing mid-route. */
export function getCooldownCeilingMs(): number | null {
  let raw: string | undefined;
  try { raw = getSetting(COOLDOWN_CEILING_KEY); } catch { return null; }
  if (raw === undefined || raw.trim() === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < MIN_COOLDOWN_CEILING_MS || n > MAX_COOLDOWN_CEILING_MS) return null;
  return n;
}

/** null clears the ceiling (back to the uncapped ladder). */
export function setCooldownCeilingMs(value: number | null): void {
  if (value === null) {
    getDb().prepare('DELETE FROM settings WHERE key = ?').run(COOLDOWN_CEILING_KEY);
    return;
  }
  if (!Number.isInteger(value) || value < MIN_COOLDOWN_CEILING_MS || value > MAX_COOLDOWN_CEILING_MS) {
    throw new Error(`cooldown ceiling must be an integer between ${MIN_COOLDOWN_CEILING_MS} and ${MAX_COOLDOWN_CEILING_MS} ms`);
  }
  setSetting(COOLDOWN_CEILING_KEY, String(value));
}

/** Apply the operator ceiling to one of OUR heuristic rate-limit bench
 *  durations. Not for the terminal 402/403 benches (#2400). */
export function capCooldownMs(durationMs: number): number {
  const ceiling = getCooldownCeilingMs();
  return ceiling === null ? durationMs : Math.min(durationMs, ceiling);
}

export function getNextCooldownDuration(platform: string, modelId: string, keyId: number): number {
  const key = `${platform}:${modelId}:${keyId}`;
  const now = Date.now();
  const hits = (cooldownHits.get(key) ?? []).filter(t => t > now - DAY);
  hits.push(now);
  cooldownHits.set(key, hits);
  const idx = Math.min(hits.length - 1, COOLDOWN_DURATIONS.length - 1);
  return capCooldownMs(COOLDOWN_DURATIONS[idx]!);
}

function clearCooldownHits(platform: string, modelId: string, keyId: number): void {
  cooldownHits.delete(`${platform}:${modelId}:${keyId}`);
}

// Short cooldown for a transient (per-minute) 429 — recovers within ~one window.
const TRANSIENT_COOLDOWN_MS = 90 * 1000;

// Ceiling for the null-limits escalation path. A provider that publishes no
// RPD/TPD gives us no counter to check, so "daily-exhausted" there is inferred
// from repeated 429s alone — and per-minute jitter under load looks exactly the
// same as a spent daily quota. Letting that guess climb the full ladder means a
// short burst of RPM 429s can quarantine a model+key for 24h with nothing able
// to contradict it (a benched route serves no request, so no success arrives to
// clear the counter). Cap the guess at the ladder's 10-minute step; a genuinely
// dead route just re-benches every 10 minutes instead of hammering the 90s loop.
// Real RPD/TPD exhaustion is measured, not guessed, and keeps the full ladder.
const UNKNOWN_LIMIT_MAX_COOLDOWN_MS = 10 * MINUTE;

// Long cooldown for a 402 Payment Required (provider/key out of credits). Unlike
// a 429, this won't clear on the next minute/day window — it needs a top-up or
// billing reset. Bench the model+key for a full day so the router fails over to
// other providers instead of re-hammering a dead key every retry. Re-escalates
// on the next 402 after expiry if still unpaid; a restart re-benches on first hit.
export const PAYMENT_REQUIRED_COOLDOWN_MS = DAY;

// Monthly free credit comes back on the 1st, so a 402 bench never runs past it:
// a key that ran dry at 22:00 on the last day used to sit out 22 hours of the
// new month (#2779). The margin gives the provider time to book the new credit.
const MONTHLY_RENEWAL_MARGIN_MS = 5 * MINUTE;

/** The 402 bench: a day, or until just after 00:00 UTC on the 1st when that is
 *  sooner. The operator ceiling does not apply (#2400): it bounds rate-limit
 *  guesses, and an empty balance will not refill in minutes. */
export function getPaymentRequiredCooldownMs(now = Date.now()): number {
  const d = new Date(now - MONTHLY_RENEWAL_MARGIN_MS);
  const renewal = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) + MONTHLY_RENEWAL_MARGIN_MS;
  return Math.min(PAYMENT_REQUIRED_COOLDOWN_MS, Math.max(renewal - now, TRANSIENT_COOLDOWN_MS));
}

// Long cooldown for a 403 Forbidden on a key that already passed validateKey
// (so it is not a dead key — the health checker disables those). A request-time
// 403 means this key's tier can't reach this specific model (e.g. gpt-4o on
// GitHub Models' free tier, subscription-only models on Cloudflare). That won't
// change within a minute window, so bench this model+key for a full day and let
// the router fail over to a model the key can actually serve. See issue #256.
export const MODEL_FORBIDDEN_COOLDOWN_MS = DAY;

/** The 403 tier bench. Like the 402 bench, not capped by the operator
 *  ceiling (#2400): a key's tier does not change within minutes. */
export function getModelForbiddenCooldownMs(): number {
  return MODEL_FORBIDDEN_COOLDOWN_MS;
}

// When RPD/TPD limits are NULL (provider's published daily quota is unknown or
// not yet seeded — common for ollama, cloudflare, nvidia, huggingface, mistral,
// kilo, llm7, pollinations), we cannot check a counter against a cap. Fall back
// to a hit-count heuristic: after 2+ 429s within this rolling window, treat as
// "effectively daily-exhausted" and escalate — but only as far as
// UNKNOWN_LIMIT_MAX_COOLDOWN_MS, since the verdict is a guess. Without this,
// these providers
// stay stuck at TRANSIENT_COOLDOWN_MS forever even when every request is a
// 429 (observed in production: ollama 130× 429s in 1h with all 90s cooldowns
// expired before the next request). Cheaper than waiting for the operator to
// seed per-provider limits (Option A), still reversible — a successful call
// clears the hit window via the normal path.
//
// Separate counter from `cooldownHits` (used by getNextCooldownDuration's
// escalation ladder). The shared Map would make this state path-coupled to
// the ladder index, which would over-skip steps because the ladder also
// pushes a hit on each call.
const NULL_LIMIT_HIT_THRESHOLD = 2;
const NULL_LIMIT_HIT_WINDOW_MS = HOUR;
const nullLimitHits = new Map<string, number[]>(); // key -> timestamps

function recordNullLimitHit(platform: string, modelId: string, keyId: number, now: number): void {
  const key = `${platform}:${modelId}:${keyId}`;
  const hits = nullLimitHits.get(key) ?? [];
  hits.push(now);
  nullLimitHits.set(key, hits);
}

function clearNullLimitHits(platform: string, modelId: string, keyId: number): void {
  nullLimitHits.delete(`${platform}:${modelId}:${keyId}`);
}

export function recentHitCount(
  platform: string,
  modelId: string,
  keyId: number,
  now: number,
  windowMs: number = NULL_LIMIT_HIT_WINDOW_MS,
): number {
  const key = `${platform}:${modelId}:${keyId}`;
  const hits = nullLimitHits.get(key) ?? [];
  return hits.filter(t => t > now - windowMs).length;
}

// Decide how long to bench a model+key after an upstream 429. Escalate to the
// long quarantine (getNextCooldownDuration, up to 24h) when the model is at its
// DAILY limit (RPD/TPD counter ≥ cap), OR — when limits are unknown — when
// recentHitCount crosses the heuristic threshold. Either way, a long bench
// avoids hammering a truly-dead key.
//
// A transient RPM/TPM 429 with healthy daily counters gets a short fixed
// cooldown and does NOT count toward escalation. This is the common case for
// providers with a tight per-minute token budget but a large daily quota —
// e.g. groq gpt-oss-120b has rpd=1000 yet tpm=8000, so a single burst of large
// prompts 429s on TPM while the daily quota is barely touched. Daily counters
// are persisted (countPersistedRequests / sumPersistedTokens), so this verdict
// is stable across restarts.
export interface CooldownDecision {
  durationMs: number;
  source: CooldownSource;
}

// ── Local-endpoint exemption (#592) ──────────────────────────────────────────
// A key whose base_url points at this machine or the LAN (custom-platform
// Ollama / llama.cpp / LM Studio) has no provider quota to protect: every
// cooldown longer than a few seconds just strands what is usually the user's
// ONLY route to that model, turning a slow local generation (timeout) into an
// "All models exhausted" 429. Such keys are capped at this short bench and
// never enter the escalation ladder. Source stays 'heuristic' so the
// cooldown-probe recovery job may clear even that early.
export const LOCAL_ENDPOINT_COOLDOWN_MS = 5_000;

// base_url is immutable per key id (routes/keys.ts matches custom rows ON
// base_url — a new endpoint gets a new row, #212), so the verdict can be
// cached for the life of the process. Built-in platforms have base_url NULL
// → non-local. A DB that isn't ready yet is NOT cached, so a later call can
// still decide properly.
const keyLocality = new Map<number, boolean>(); // keyId -> is local endpoint

export function isLocalEndpointKey(keyId: number): boolean {
  const cached = keyLocality.get(keyId);
  if (cached !== undefined) return cached;
  const baseUrl = withDb(db => {
    const row = db.prepare('SELECT base_url FROM api_keys WHERE id = ?')
      .get(keyId) as { base_url: string | null } | undefined;
    return row?.base_url ?? '';
  });
  if (baseUrl === undefined) return false; // DB not ready — don't cache
  const local = isLoopbackOrPrivateUrl(baseUrl || null);
  keyLocality.set(keyId, local);
  return local;
}

/** Test hook: the locality verdict is cached per key id for the process
 *  lifetime (see above); tests that rewrite api_keys rows need a reset. */
export function resetKeyLocalityCache(): void {
  keyLocality.clear();
}

export interface CooldownLimitOptions {
  /** Whether the triggering failure is an actual provider quota signal (a real
   *  429 / rate-limit-classified error — see isRateLimitSignal in
   *  lib/error-classify.ts). Timeouts, 5xx and transport errors are retryable
   *  but carry no quota information, so they must not feed the null-limits
   *  exhaustion heuristic below (#592) — they get the short transient bench.
   *  Defaults to true: legacy callers without error context (fusion's
   *  empty-completion benches) keep their pre-#592 behavior. */
  quotaSignal?: boolean;
}

export function getCooldownDurationForLimit(
  platform: string,
  modelId: string,
  keyId: number,
  limits: { rpd: number | null; tpd: number | null },
  retryAfterMs?: number | null,
  opts?: CooldownLimitOptions,
): number {
  return getCooldownDecisionForLimit(platform, modelId, keyId, limits, retryAfterMs, opts).durationMs;
}

/**
 * Same verdict as getCooldownDurationForLimit, plus the provenance the
 * cooldown-probe recovery job needs: 'authoritative' when an explicit provider
 * Retry-After actually determined the expiry (a fact — never probed early),
 * 'heuristic' when the duration is our own transient/escalation guess (probe-
 * eligible). A Retry-After SHORTER than our bench does not make the cooldown
 * authoritative: everything past the provider's own retry time is our guess.
 */
export function getCooldownDecisionForLimit(
  platform: string,
  modelId: string,
  keyId: number,
  limits: { rpd: number | null; tpd: number | null },
  retryAfterMs?: number | null,
  opts?: CooldownLimitOptions,
): CooldownDecision {
  // Local inference endpoint (loopback/RFC1918 base_url): no quota exists, so
  // neither the transient 90s bench nor the escalation ladder applies — a
  // failure there means "busy right now", and a few seconds is all the pool
  // needs before retrying the user's (usually only) local route. Applies even
  // to a literal 429 (local servers emit them under concurrent load) and
  // ignores any Retry-After: both describe momentary busyness, not a quota.
  if (isLocalEndpointKey(keyId)) {
    return { durationMs: LOCAL_ENDPOINT_COOLDOWN_MS, source: 'heuristic' };
  }
  const quotaSignal = opts?.quotaSignal ?? true;
  const now = Date.now();
  const rpdExhausted =
    limits.rpd !== null && requestCount(platform, modelId, keyId, dailyWindowMs(platform, now), now) >= limits.rpd;
  const tpdExhausted =
    limits.tpd !== null && tokenCount(platform, modelId, keyId, dailyWindowMs(platform, now), now) >= limits.tpd;
  // No daily quota published → use repeated-429 heuristic: 2+ 429s in the
  // last hour is treated as effectively daily-exhausted. This unsticks
  // providers that publish no daily cap (ollama, cloudflare, etc.) from the
  // 90s-cooldown-loop without requiring operator-side limit seeding.
  // Gated on quotaSignal (#592): only a REAL 429/rate-limit error is evidence
  // of quota exhaustion. Timeouts and 5xx used to feed this counter too, so
  // two slow generations on a null-limits route escalated 2m→10m→…→24h.
  const unknownLimits = limits.rpd === null && limits.tpd === null;
  let heuristicallyExhausted = false;
  if (unknownLimits && quotaSignal) {
    // The current hit is recorded first so the threshold can be reached across
    // consecutive 429s, but only for providers where counters cannot decide.
    recordNullLimitHit(platform, modelId, keyId, now);
    heuristicallyExhausted =
      recentHitCount(platform, modelId, keyId, now) >= NULL_LIMIT_HIT_THRESHOLD;
  }
  const dailyExhausted = rpdExhausted || tpdExhausted;
  let base = TRANSIENT_COOLDOWN_MS;
  if (dailyExhausted || heuristicallyExhausted) {
    // The ladder step is taken either way, so a route whose real limits get
    // seeded (or learned) later resumes escalating where it left off rather
    // than restarting at 2 minutes.
    base = getNextCooldownDuration(platform, modelId, keyId);
    // Guessed exhaustion (no published RPD/TPD) never benches past the cap.
    if (!dailyExhausted) base = Math.min(base, UNKNOWN_LIMIT_MAX_COOLDOWN_MS);
    // A few 429s at the cap climb the ladder to 24h, which kept a model paused
    // for hours after its fresh allowance arrived, so where the provider
    // documents its daily reset the pause ends there.
    else {
      const reset = nextDailyReset(platform, now);
      if (reset !== null) base = Math.min(base, Math.max(reset - now, TRANSIENT_COOLDOWN_MS));
    }
  }
  // Honor an upstream Retry-After as a floor: never bench shorter than our own
  // heuristic, but extend (capped at a day) when the provider explicitly asks
  // to wait longer than we otherwise would.
  if (retryAfterMs != null && retryAfterMs > base) {
    return { durationMs: Math.min(retryAfterMs, DAY), source: 'authoritative' };
  }
  return { durationMs: base, source: 'heuristic' };
}

function persistedCooldownExpiry(
  platform: string,
  modelId: string,
  keyId: number,
): number | null | undefined {
  return withDb(db => {
    const row = db.prepare(`
      SELECT expires_at_ms
        FROM rate_limit_cooldowns
       WHERE platform = ?
         AND model_id = ?
         AND key_id = ?
    `).get(platform, modelId, keyId) as { expires_at_ms: number } | undefined;
    return row?.expires_at_ms ?? null;
  });
}

function persistCooldown(
  platform: string,
  modelId: string,
  keyId: number,
  expiresAtMs: number,
  source: CooldownSource,
  setAtMs: number,
): boolean | undefined {
  // Same shape as the check-in guard. An expired row is free to replace. An
  // unexpired row is replaced only when the new bench is at least as long, and
  // a heuristic guess must not take over authoritative, credit or tier
  // provenance (#1877). A missing row is not a hold: callers that delete the
  // row (and the check-in path, which has its own statement) still insert.
  return withDb(db => {
    const result = db.prepare(`
      INSERT INTO rate_limit_cooldowns (platform, model_id, key_id, expires_at_ms, source, set_at_ms)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(platform, model_id, key_id) DO UPDATE SET
        expires_at_ms = excluded.expires_at_ms,
        source = excluded.source,
        set_at_ms = excluded.set_at_ms
      WHERE rate_limit_cooldowns.expires_at_ms <= excluded.set_at_ms
         OR (
           excluded.expires_at_ms >= rate_limit_cooldowns.expires_at_ms
           AND (
             excluded.source != 'heuristic'
             OR rate_limit_cooldowns.source IN ('heuristic', 'checkin')
           )
         )
    `).run(platform, modelId, keyId, expiresAtMs, source, setAtMs);
    return Number(result.changes ?? 0) > 0;
  });
}

function clearPersistedCooldown(platform: string, modelId: string, keyId: number) {
  withDb(db => {
    db.prepare(`
      DELETE FROM rate_limit_cooldowns
       WHERE platform = ?
         AND model_id = ?
         AND key_id = ?
    `).run(platform, modelId, keyId);
  });
}

/**
 * Delete every already-expired cooldown, on disk and in memory, and return how
 * many rows went. Expiry is otherwise purely lazy: isOnCooldown drops a row only
 * when something asks about that exact (platform, model, key), so a row whose
 * model was retired, whose key was deleted, or that simply outlived a process
 * that had every route benched is never collected — the table only grows, and
 * every cooldown query (status rollups, the probe scan, penalty inspector) pays
 * for the dead rows. Called once at boot (index.ts) so a restart starts clean.
 */
export function cleanupExpiredCooldowns(now = Date.now()): number {
  const cleared = withDb(db => {
    const result = db.prepare('DELETE FROM rate_limit_cooldowns WHERE expires_at_ms <= ?').run(now);
    return Number(result.changes ?? 0);
  }) ?? 0;

  // Only the expired entries: this is a sweep, not clearCooldownsForKey — an
  // active bench must survive it.
  for (const [key, expiry] of [...cooldowns]) {
    if (expiry <= now) cooldowns.delete(key);
  }
  return cleared;
}

export function setCooldown(
  platform: string,
  modelId: string,
  keyId: number,
  durationMs = 60_000,
  source: CooldownSource = 'heuristic',
) {
  const key = `${platform}:${modelId}:${keyId}:cooldown`;
  const now = Date.now();
  const expiresAtMs = now + durationMs;
  if (source === 'checkin') {
    // The account-wide check-in bench also visits sibling routes that may
    // already have real credit, tier or Retry-After holds. Preserve their
    // provenance AND expiry, otherwise "Resume key" would clear those facts.
    // Write and check atomically; if persistence fails, do not relabel an
    // in-memory hold whose source we cannot establish.
    const written = withDb(db => db.transaction(() => {
      const stored = db.prepare(`
        SELECT 1 FROM rate_limit_cooldowns
         WHERE platform = ? AND model_id = ? AND key_id = ?
      `).get(platform, modelId, keyId);
      if (!stored && (cooldowns.get(key) ?? 0) > now) return false;
      const result = db.prepare(`
        INSERT INTO rate_limit_cooldowns (platform, model_id, key_id, expires_at_ms, source, set_at_ms)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(platform, model_id, key_id) DO UPDATE SET
          expires_at_ms = excluded.expires_at_ms,
          source = excluded.source,
          set_at_ms = excluded.set_at_ms
        WHERE rate_limit_cooldowns.expires_at_ms <= excluded.set_at_ms
           OR rate_limit_cooldowns.source IN ('heuristic', 'checkin')
      `).run(platform, modelId, keyId, expiresAtMs, source, now);
      return Number(result.changes ?? 0) > 0;
    })());
    if (written) cooldowns.set(key, expiresAtMs);
    return;
  }
  // Never shorten an unexpired bench, and never let a heuristic guess replace
  // an authoritative, credit or tier hold (#1877). Update memory only when
  // the row accepted the write. If the database is down, keep any longer
  // in-memory hold and do not let a heuristic relabel it; a fresh bench with
  // nothing held still lands in memory so routing backs off without the row.
  const written = persistCooldown(platform, modelId, keyId, expiresAtMs, source, now);
  if (written) {
    cooldowns.set(key, expiresAtMs);
    return;
  }
  if (written === undefined) {
    const current = cooldowns.get(key) ?? 0;
    if (current > now && (expiresAtMs <= current || source === 'heuristic')) return;
    cooldowns.set(key, expiresAtMs);
  }
}

export function isOnCooldown(platform: string, modelId: string, keyId: number): boolean {
  const key = `${platform}:${modelId}:${keyId}:cooldown`;
  const now = Date.now();
  const persistedExpiry = persistedCooldownExpiry(platform, modelId, keyId);
  if (persistedExpiry !== undefined && persistedExpiry !== null) {
    if (now > persistedExpiry) {
      cooldowns.delete(key);
      clearPersistedCooldown(platform, modelId, keyId);
      return false;
    }
    cooldowns.set(key, persistedExpiry);
    return true;
  }

  const expiry = cooldowns.get(key);
  if (!expiry) return false;
  if (now > expiry) {
    cooldowns.delete(key);
    return false;
  }
  return true;
}

/** Why an active model/key is benched. Used only after the existing cooldown gate rejects a route. */
export function getCooldownSource(platform: string, modelId: string, keyId: number): CooldownSource | null {
  return withDb(db => {
    const row = db.prepare(`
      SELECT source FROM rate_limit_cooldowns
       WHERE platform = ? AND model_id = ? AND key_id = ? AND expires_at_ms > ?
    `).get(platform, modelId, keyId, Date.now()) as { source: CooldownSource } | undefined;
    return row?.source ?? null;
  }) ?? null;
}

// How far around the start of a bench its request-log row is looked for. The row
// is written just before the bench, in the same tick; created_at has whole
// seconds, and a slow disk may put a moment between the two.
const REFUSAL_LOG_BEFORE_MS = 10_000;
const REFUSAL_LOG_AFTER_MS = 1_000;

/**
 * The provider's own words when an active bench stands for a refused account or
 * plan (#2706), else null. No request is sent while the bench lasts, so the
 * reason comes from the request-log row of the failure that set it: that row is
 * persisted like the bench is, and already redacted. When the row is gone
 * (pruned), the bench reads as an ordinary cooldown.
 */
export function getAccountRefusal(platform: string, modelId: string, keyId: number, now = Date.now()): string | null {
  return withDb(db => {
    const bench = db.prepare(`
      SELECT set_at_ms FROM rate_limit_cooldowns
       WHERE platform = ? AND model_id = ? AND key_id = ? AND expires_at_ms > ? AND source = 'tier'
    `).get(platform, modelId, keyId, now) as { set_at_ms: number | null } | undefined;
    if (bench?.set_at_ms == null) return null;
    const logTime = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
    // The unary + keeps SQLite on the created_at index: the window is a few
    // rows, a key's or a platform's whole history is not.
    const rows = db.prepare(`
      SELECT error FROM requests
       WHERE created_at BETWEEN ? AND ?
         AND +platform = ? AND model_id = ? AND +key_id = ? AND status = 'error'
       ORDER BY id DESC
    `).all(
      logTime(bench.set_at_ms - REFUSAL_LOG_BEFORE_MS), logTime(bench.set_at_ms + REFUSAL_LOG_AFTER_MS),
      platform, modelId, keyId,
    ) as { error: string | null }[];
    return rows.find(row => isAccountRefusalError({ status: 403, message: row.error }))?.error ?? null;
  }) ?? null;
}

/**
 * The provider's own words when an active credit bench stands for an upstream
 * HTTP 402 / insufficient-credits refusal (#2780), else null. Excludes
 * account-suspension benches (which also use source 'credit') and APINex
 * daily check-in gates. Falls back from exact model match to key-wide match
 * within the bench window so shared-wallet / streak cross-platform benches
 * still expose the triggering 402 wording.
 */
export function getPaymentRequiredRefusal(platform: string, modelId: string, keyId: number, now = Date.now()): string | null {
  return withDb(db => {
    const bench = db.prepare(`
      SELECT set_at_ms FROM rate_limit_cooldowns
       WHERE platform = ? AND model_id = ? AND key_id = ? AND expires_at_ms > ? AND source = 'credit'
    `).get(platform, modelId, keyId, now) as { set_at_ms: number | null } | undefined;
    if (bench?.set_at_ms == null) return null;
    const logTime = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
    const start = logTime(bench.set_at_ms - REFUSAL_LOG_BEFORE_MS);
    const end = logTime(bench.set_at_ms + REFUSAL_LOG_AFTER_MS);
    const creditKind = (row: { error: string | null }): 'payment' | 'other_credit' | null => {
      if (!row.error) return null;
      if (platform === 'apinex' && /daily check-?in required/i.test(row.error)) return 'other_credit';
      if (isPaymentRequiredError({ message: row.error })) return 'payment';
      if (isAccountSuspendedError({ message: row.error })) return 'other_credit';
      return null;
    };
    const resolveCreditRow = (rows: { error: string | null }[]): { kind: 'payment' | 'other_credit'; error: string } | null => {
      for (const row of rows) {
        const kind = creditKind(row);
        if (kind !== null && row.error) return { kind, error: row.error };
      }
      return null;
    };
    const modelRows = db.prepare(`
      SELECT error FROM requests
       WHERE created_at BETWEEN ? AND ?
         AND +platform = ? AND model_id = ? AND +key_id = ? AND status = 'error'
       ORDER BY id DESC
    `).all(start, end, platform, modelId, keyId) as { error: string | null }[];
    const modelMatch = resolveCreditRow(modelRows);
    if (modelMatch !== null) return modelMatch.kind === 'payment' ? modelMatch.error : null;
    const keyRows = db.prepare(`
      SELECT error FROM requests
       WHERE created_at BETWEEN ? AND ?
         AND +platform = ? AND +key_id = ? AND status = 'error'
       ORDER BY id DESC
    `).all(start, end, platform, keyId) as { error: string | null }[];
    const keyMatch = resolveCreditRow(keyRows);
    return keyMatch?.kind === 'payment' ? keyMatch.error : null;
  }) ?? null;
}

export interface ActiveCooldown {
  source: CooldownSource;
  platform: string;
  modelId: string;
  keyId: number;
  expiresAtMs: number;
  remainingMs: number;
}

/**
 * Active cooldowns for the given keys, grouped by key id. Batched into one query
 * so the dashboard can render "why is this key idle?" without N round-trips.
 * Without this, a key benched by an escalated cooldown (up to 24h) is invisible:
 * it reads as healthy and enabled while the router silently skips it.
 */
export function getActiveCooldownsForKeys(
  keyIds: number[],
  now = Date.now(),
): Map<number, ActiveCooldown[]> {
  const grouped = new Map<number, ActiveCooldown[]>();
  if (keyIds.length === 0) return grouped;

  const unique = [...new Set(keyIds.filter(id => Number.isInteger(id)))];
  if (unique.length === 0) return grouped;

  const placeholders = unique.map(() => '?').join(', ');
  const rows = withDb(db => db.prepare(`
    SELECT platform, model_id, key_id, expires_at_ms, source
      FROM rate_limit_cooldowns
     WHERE expires_at_ms > ?
       AND key_id IN (${placeholders})
     ORDER BY expires_at_ms ASC
  `).all(now, ...unique) as { platform: string; model_id: string; key_id: number; expires_at_ms: number; source: CooldownSource }[]) ?? [];

  for (const row of rows) {
    const list = grouped.get(row.key_id) ?? [];
    list.push({
      source: row.source,
      platform: row.platform,
      modelId: row.model_id,
      keyId: row.key_id,
      expiresAtMs: row.expires_at_ms,
      remainingMs: Math.max(0, row.expires_at_ms - now),
    });
    grouped.set(row.key_id, list);
  }
  return grouped;
}

/**
 * Drop every cooldown for one key, in memory and on disk, and return how many
 * were cleared. Escalated cooldowns can bench a key for up to 24h off a single
 * bad window; an operator who has fixed the cause (raised a quota, waited out a
 * provider incident) otherwise has no way back except restarting and waiting.
 */
export function clearCooldownsForKey(keyId: number): number {
  if (!Number.isInteger(keyId)) return 0;

  const cleared = withDb(db => {
    const result = db.prepare('DELETE FROM rate_limit_cooldowns WHERE key_id = ?').run(keyId);
    return Number(result.changes ?? 0);
  }) ?? 0;

  // The in-memory map is authoritative when the DB read fails, so purge it too.
  // Key format is "platform:modelId:keyId:cooldown" and modelId may contain ':',
  // so match on the trailing segments rather than splitting.
  const suffix = `:${keyId}:cooldown`;
  let memoryCleared = 0;
  for (const key of [...cooldowns.keys()]) {
    if (key.endsWith(suffix)) {
      cooldowns.delete(key);
      cooldownHits.delete(key.slice(0, -':cooldown'.length));
      memoryCleared++;
    }
  }

  return Math.max(cleared, memoryCleared);
}

/**
 * Remove only APINex daily website-check-in cooldowns for a key.
 * The existing all-sources clear remains available to operators; this scoped
 * recovery must not lift credit, tier, or provider-confirmed rate limits.
 * Read the persisted source before touching in-memory state, so an unknown
 * source is never cleared optimistically when the database is unavailable.
 */
export function clearApinexCheckinCooldownsForKey(keyId: number): number {
  if (!Number.isInteger(keyId)) return 0;

  const removed = withDb(db => db.transaction(() => {
    const rows = db.prepare(`
      SELECT model_id FROM rate_limit_cooldowns
       WHERE platform = 'apinex' AND key_id = ? AND source = 'checkin'
    `).all(keyId) as { model_id: string }[];

    const result = db.prepare(`
      DELETE FROM rate_limit_cooldowns
       WHERE platform = 'apinex' AND key_id = ? AND source = 'checkin'
    `).run(keyId);
    return { modelIds: rows.map(row => row.model_id), count: Number(result.changes ?? 0) };
  })());

  if (!removed) return 0;
  for (const modelId of removed.modelIds) {
    const key = `apinex:${modelId}:${keyId}`;
    cooldowns.delete(`${key}:cooldown`);
    cooldownHits.delete(key);
  }
  return removed.count;
}

/**
 * Drop EVERY cooldown (all keys, all models), the escalation-ladder counters
 * and the null-limits hit windows — the "my whole pool is stuck" escape hatch
 * (#952). Returns how many active benches were lifted. Penalties and the
 * model-failure windows live elsewhere; services/penalty-inspector.ts
 * composes all three into one clear.
 */
export function clearAllCooldowns(now = Date.now()): number {
  const cleared = withDb(db => {
    const result = db.prepare('DELETE FROM rate_limit_cooldowns WHERE expires_at_ms > ?').run(now);
    // Expired rows are dead weight either way; sweep them in the same pass.
    db.prepare('DELETE FROM rate_limit_cooldowns WHERE expires_at_ms <= ?').run(now);
    return Number(result.changes ?? 0);
  }) ?? 0;
  let memoryCleared = 0;
  for (const expiry of cooldowns.values()) if (expiry > now) memoryCleared++;
  cooldowns.clear();
  cooldownHits.clear();
  nullLimitHits.clear();
  return Math.max(cleared, memoryCleared);
}

// ── Cooldown-probe surface (services/cooldown-probe.ts) ───────────────────────

export interface ProbeableCooldown {
  platform: string;
  modelId: string;
  keyId: number;
  expiresAtMs: number;
  // Null for rows persisted before the provenance migration; the prober treats
  // an unknown start time as "old enough to probe".
  setAtMs: number | null;
}

/**
 * Active cooldowns whose expiry is OUR OWN guess ('heuristic'), i.e. the only
 * ones probe-based early recovery may touch. Authoritative/credit/tier rows are
 * excluded at the query so the prober cannot even see them. Deliberately
 * DB-only, no in-memory fallback: the probe job is a best-effort optimisation,
 * and when the DB is unavailable the right amount of probing is none.
 */
export function getProbeableCooldowns(now = Date.now()): ProbeableCooldown[] {
  const rows = withDb(db => db.prepare(`
    SELECT platform, model_id, key_id, expires_at_ms, set_at_ms
      FROM rate_limit_cooldowns
     WHERE expires_at_ms > ?
       AND source = 'heuristic'
     ORDER BY expires_at_ms ASC
  `).all(now) as { platform: string; model_id: string; key_id: number; expires_at_ms: number; set_at_ms: number | null }[]) ?? [];

  return rows.map(row => ({
    platform: row.platform,
    modelId: row.model_id,
    keyId: row.key_id,
    expiresAtMs: row.expires_at_ms,
    setAtMs: row.set_at_ms,
  }));
}

/**
 * Clear ONE model+key cooldown before its timer expires, after a probe showed
 * the key is serving again. Narrower than clearCooldownsForKey (the operator
 * override): the escalation history in cooldownHits is deliberately kept, so a
 * key that 429s again right after an early recovery re-enters the ladder where
 * it left off instead of starting back at 2 minutes.
 */
export function clearCooldownEarly(platform: string, modelId: string, keyId: number): void {
  cooldowns.delete(`${platform}:${modelId}:${keyId}:cooldown`);
  clearPersistedCooldown(platform, modelId, keyId);
}

/**
 * Soonest moment any active cooldown expires, in ms since epoch, or null when
 * nothing is cooling down. Used to tell an exhausted caller roughly when to
 * retry (#423) instead of the bare "wait for rate limits to reset".
 */
export function getSoonestCooldownExpiry(now = Date.now()): number | null {
  return withDb(db => {
    const row = db.prepare(`
      SELECT MIN(expires_at_ms) AS soonest
        FROM rate_limit_cooldowns
       WHERE expires_at_ms > ?
    `).get(now) as { soonest: number | null } | undefined;
    return row?.soonest ?? null;
  }) ?? null;
}

export interface PausedKeysSummary {
  pausedKeyCount: number;
  soonestResumeAtMs: number | null;
  /** True when 0 or 1 keys are paused, or every paused key returns in the same minute. */
  allReturnSameMinute: boolean;
}

/**
 * Count distinct enabled keys currently paused by active rate-limit cooldowns
 * (excluding APINex website check-in benches) and find when the first one comes
 * back, plus whether all paused keys return in the same minute. Keeps synthetic
 * unit-test cooldown rows (whose key_id is not in api_keys) countable via the
 * LEFT JOIN.
 */
export function getPausedKeysSummary(
  now = Date.now(),
  filter?: { platform?: string; modelId?: string; keyIds?: readonly number[] },
): PausedKeysSummary {
  const keyIds = filter?.keyIds
    ? [...new Set(filter.keyIds.filter(id => Number.isInteger(id)))]
    : null;
  if (keyIds && keyIds.length === 0) {
    return { pausedKeyCount: 0, soonestResumeAtMs: null, allReturnSameMinute: true };
  }

  return withDb(db => {
    const clauses: string[] = [
      'c.expires_at_ms > ?',
      "c.source != 'checkin'",
      "(k.id IS NULL OR (k.enabled = 1 AND k.status IN ('healthy', 'unknown')))",
    ];
    const params: unknown[] = [now];
    if (filter?.platform) {
      clauses.push('c.platform = ?');
      params.push(filter.platform);
    }
    if (filter?.modelId) {
      clauses.push('c.model_id = ?');
      params.push(filter.modelId);
    }
    if (keyIds) {
      clauses.push(`c.key_id IN (${keyIds.map(() => '?').join(', ')})`);
      params.push(...keyIds);
    }

    const row = db.prepare(`
      SELECT COUNT(*) AS paused_keys,
             MIN(key_soonest) AS soonest,
             MAX(key_soonest) AS latest
        FROM (
          SELECT c.key_id, MIN(c.expires_at_ms) AS key_soonest
            FROM rate_limit_cooldowns c
            LEFT JOIN api_keys k ON k.id = c.key_id
           WHERE ${clauses.join(' AND ')}
           GROUP BY c.key_id
        )
    `).get(...params) as { paused_keys: number | null; soonest: number | null; latest: number | null } | undefined;

    const pausedKeyCount = Number(row?.paused_keys ?? 0);
    const soonestResumeAtMs = row?.soonest ?? null;
    const latestResumeAtMs = row?.latest ?? null;
    const allReturnSameMinute =
      pausedKeyCount <= 1 ||
      (soonestResumeAtMs != null &&
        latestResumeAtMs != null &&
        Math.floor(soonestResumeAtMs / 60_000) === Math.floor(latestResumeAtMs / 60_000));

    return {
      pausedKeyCount,
      soonestResumeAtMs,
      allReturnSameMinute,
    };
  }) ?? { pausedKeyCount: 0, soonestResumeAtMs: null, allReturnSameMinute: true };
}

/** One model on one key: the unit a cooldown applies to. */
export interface PausedRoute {
  platform: string;
  modelId: string;
  keyId: number;
}

/**
 * The same summary as getPausedKeysSummary, for the routes ONE request could
 * have used. The global count includes keys that cannot serve the request (a
 * text-only provider on an image request), and their return time told the client
 * to retry long before anything useful was back (#2653). Routes that are not on
 * a cooldown, or are benched for a website check-in, are ignored, and so are
 * refused accounts (#2706): the end of that bench brings nothing back.
 */
export function summarizePausedRoutes(routes: readonly PausedRoute[], now = Date.now()): PausedKeysSummary {
  const soonestByKey = new Map<number, number>();
  for (const { platform, modelId, keyId } of routes) {
    const expiry = persistedCooldownExpiry(platform, modelId, keyId)
      ?? cooldowns.get(`${platform}:${modelId}:${keyId}:cooldown`);
    if (!expiry || expiry <= now) continue;
    const known = soonestByKey.get(keyId);
    if (known !== undefined && known <= expiry) continue;
    if (getCooldownSource(platform, modelId, keyId) === 'checkin') continue;
    if (getAccountRefusal(platform, modelId, keyId, now) !== null) continue;
    if (getPaymentRequiredRefusal(platform, modelId, keyId, now) !== null) continue;
    soonestByKey.set(keyId, expiry);
  }
  const returns = [...soonestByKey.values()];
  const soonest = returns.length > 0 ? Math.min(...returns) : null;
  return {
    pausedKeyCount: returns.length,
    soonestResumeAtMs: soonest,
    allReturnSameMinute: soonest === null
      || Math.floor(soonest / 60_000) === Math.floor(Math.max(...returns) / 60_000),
  };
}

export function getRateLimitStatus(
  platform: string,
  modelId: string,
  keyId: number,
  limits: { rpm: number | null; rpd: number | null; tpm: number | null; tpd: number | null },
) {
  const now = Date.now();

  return {
    rpm: { used: requestCount(platform, modelId, keyId, MINUTE, now), limit: limits.rpm },
    rpd: { used: requestCount(platform, modelId, keyId, dailyWindowMs(platform, now), now), limit: limits.rpd },
    tpm: { used: tokenCount(platform, modelId, keyId, MINUTE, now), limit: limits.tpm },
  };
}

// ── Learning real provider limits from error bodies (self-correcting catalog) ──
// Free-tier limits drift and our seeded catalog is frequently wrong or null.
// When a provider rejects a request with its real limit in the body — Groq 413:
// "...on tokens per minute (TPM): Limit 30000, Requested 33476" — we can learn
// that ceiling and persist it so the canUseTokens / canMakeRequest pre-checks
// stop us BEFORE the next 413 instead of re-discovering it on every request.
// (Fork-validated: andersmmg's updateLimitsFromError parses the same Groq shape.)

// 'itpm' / 'otpm' are the directional per-minute limits some Groq orgs carry
// on top of the combined TPM: "input tokens per minute (ITPM)" counts prompt
// tokens only, "output tokens per minute (OTPM)" counts expected completion
// tokens only.
export type LearnedLimitKind = 'tpm' | 'itpm' | 'otpm' | 'tpd' | 'rpm' | 'rpd';
export interface LearnedLimit { kind: LearnedLimitKind; limit: number; }

// Order matters: check the per-DAY axes before per-MINUTE so "tokens per day"
// isn't shadowed by the "tpm" word-boundary alternative, the directional
// ITPM/OTPM axes before the combined TPM so "output tokens per minute" isn't
// read as TPM, and tokens before requests so a body mentioning both lands on
// the more specific token ceiling.
const LIMIT_AXIS_PATTERNS: Array<{ kind: LearnedLimitKind; re: RegExp }> = [
  { kind: 'tpd', re: /tokens?\s*per\s*day|\btpd\b/i },
  { kind: 'otpm', re: /output\s+tokens?\s*per\s*min(?:ute)?|\botpm\b/i },
  { kind: 'itpm', re: /input\s+tokens?\s*per\s*min(?:ute)?|\bitpm\b/i },
  { kind: 'tpm', re: /tokens?\s*per\s*min(?:ute)?|\btpm\b/i },
  { kind: 'rpd', re: /requests?\s*per\s*day|\brpd\b/i },
  { kind: 'rpm', re: /requests?\s*per\s*min(?:ute)?|\brpm\b/i },
];

/**
 * Pure parser: pull a provider-reported ceiling out of an error message. Returns
 * null unless BOTH a numeric "Limit N" and a confident axis (TPM/TPD/RPM/RPD)
 * are present — guessing the axis would write the wrong column and mis-route
 * every future request, so we refuse to guess.
 */
export function parseProviderLimit(message: string | undefined | null): LearnedLimit | null {
  if (!message) return null;
  const m = message.match(/\blimit[:\s]+([\d,]+)/i);
  if (!m) return null;
  const limit = Number(m[1]!.replace(/,/g, ''));
  if (!Number.isFinite(limit) || limit <= 0) return null;
  for (const { kind, re } of LIMIT_AXIS_PATTERNS) {
    if (re.test(message)) return { kind, limit };
  }
  return null;
}

// Whitelisted column names — the only values ever interpolated into the UPDATE
// below, so there is no injection surface despite the template literal.
// The router's tpm_limit gate scores input estimate + output reserve, so an
// ITPM ceiling is a safe (slightly conservative) bound for it. An OTPM ceiling
// has no column: it bounds the completion alone, and writing it into tpm_limit
// would size out every request whose PROMPT exceeds it — one OTPM 1000
// rejection permanently capped a 7000-ITPM Groq model at 1000 tokens. The
// rejected request is already skipped for this model (context-too-large path),
// which is all an OTPM rejection calls for.
const LIMIT_COLUMN: Record<LearnedLimitKind, string | null> = {
  tpm: 'tpm_limit', itpm: 'tpm_limit', otpm: null, tpd: 'tpd_limit', rpm: 'rpm_limit', rpd: 'rpd_limit',
};

/**
 * Persist a provider-reported limit onto the model row, but ONLY when it makes
 * us more conservative: fill a NULL (unknown) limit, or LOWER an existing one
 * that was too high. Never raises a limit — hitting a ceiling means our pre-check
 * already let too much through, so the true limit is at or below what we used.
 * Returns the learned limit when a row was actually changed, else null.
 * DB-guarded (no-op when the DB is unavailable), like the rest of this module.
 */
export function learnLimitFromError(modelDbId: number, err: { message?: string }): LearnedLimit | null {
  const parsed = parseProviderLimit(err?.message);
  if (!parsed) return null;
  const col = LIMIT_COLUMN[parsed.kind];
  if (col == null) return null;
  const result = withDb(db =>
    db.prepare(
      `UPDATE models SET ${col} = ? WHERE id = ? AND (${col} IS NULL OR ${col} > ?)`,
    ).run(parsed.limit, modelDbId, parsed.limit),
  );
  return result && result.changes > 0 ? parsed : null;
}

// ── Learning real context windows from context-length rejections (#1479) ──
// The catalog's context_window is the model's advertised window, but a relay
// can route to an endpoint with a smaller one. Observed live: OpenRouter's
// nvidia/nemotron-3-super-120b-a12b:free passed the pre-dispatch size gate and
// then answered "This endpoint's maximum context length is 262144 tokens".
// Without learning that ceiling, every later oversized request dispatches to
// the same endpoint and fails the same way.
//
// Each pattern is anchored on a context-window phrase from a real provider
// body, so a token count elsewhere in the message (the requested size, an
// output budget) is never read as the window.
const CONTEXT_WINDOW_PATTERNS: RegExp[] = [
  // OpenAI / OpenRouter / vLLM / DeepSeek: "maximum context length is 262144 tokens"
  // Fireworks: "maximum context length: 262141"; Ollama (MLX): "maximum context
  // length (32768 tokens)"
  /maximum context length(?: is| of|:| \()\s*([\d,]+)/i,
  // Mistral: "too large for model with 131072 maximum context length"
  /([\d,]+)\s+maximum context length/i,
  // Anthropic: "prompt is too long: 210000 tokens > 200000 maximum"
  /prompt is too long:\s*[\d,]+\s*tokens\s*>\s*([\d,]+)\s*maximum/i,
  // Google: "exceeds the maximum number of tokens allowed (1048576)"
  /exceeds the maximum number of tokens allowed\s*\(([\d,]+)\)/i,
  // A relay's free tier (#2520): "too long for a free model (limit 8000 input
  // tokens)". Never followed by "per minute": that is a throughput limit.
  INPUT_TOKEN_CAP,
  // Cerebras: "Current length is 70000 while limit is 65536"
  /current length is [\d,]+ while limit is ([\d,]+)/i,
  // vLLM: "The decoder prompt (length 40000) is longer than the maximum model
  // length of 32768", or "the model's context length is only 202752 tokens"
  /longer than the maximum model length of ([\d,]+)/i,
  /context length is only ([\d,]+)/i,
  // LM Studio: "loaded with context length of only 4096 tokens"
  /context length of only ([\d,]+)/i,
  // Anthropic: "exceed context limit: 196042 + 21333 > 200000"
  /exceed context limit:\s*[\d,]+\s*\+\s*[\d,]+\s*>\s*([\d,]+)/i,
  // Cloudflare: "exceeded this model context window limit (24000)"
  /context window limit \(([\d,]+)\)/i,
  // llama.cpp: "exceeds the available context size (4096 tokens)"
  /available context size \(([\d,]+)/i,
  // GitHub Copilot: "prompt token count of 174837 exceeds the limit of 168000"
  /prompt token count of [\d,]+ exceeds the limit of ([\d,]+)/i,
  // DashScope: "Range of input length should be [1, 202745]"
  /range of input length should be \[\d+,\s*(\d+)\]/i,
  // DeepInfra: "Requested input length 10452 exceeds maximum input length 8191"
  /exceeds maximum input length ([\d,]+)/i,
  // Moonshot: "exceeded model token limit: 262144 (requested: 314899)"
  /exceeded model token limit:\s*([\d,]+)/i,
  // TGI: "`inputs` must have less than 4095 tokens", or "`inputs` tokens +
  // `max_new_tokens` must be <= 32768"
  /`inputs` must have less than ([\d,]+) tokens/i,
  /`inputs` tokens \+ `max_new_tokens` must be <= ([\d,]+)/i,
  // xAI: "maximum prompt length is 500000 but the request contains 2516769 tokens"
  /maximum prompt length is ([\d,]+) but the request contains [\d,]+ tokens/i,
];
// A window below this is almost certainly a misread, and a wrong low value
// would size the model out of nearly every request until the next catalog sync.
export const MIN_LEARNED_CONTEXT_WINDOW = 1024;

// Share of a refused request's size recorded as the window when the provider
// names none. Below 1 so the next request of the same size is sized out too,
// even though the token estimate is approximate.
const UNKNOWN_WINDOW_FRACTION = 0.9;
// Per-minute / per-day wording marks a throughput ceiling, not a window.
const THROUGHPUT_REJECTION = /per (minute|day)|\btp[md]\b|rate.?limit/i;
// "Please reduce the length of the messages or completion" (Groq): prompt plus
// max_tokens was refused, and the caller's size counts at most
// OUTPUT_RESERVE_CAP of max_tokens. Without a named limit, the size of the
// prompt says nothing about the window.
const COMPLETION_COUNTED = /\bcompletion\b|\bmax_(?:completion_|output_|new_)?tokens\b/i;
// MiniMax and Z.AI don't say whether max_tokens was counted, so the size of the
// prompt says nothing certain here either.
const COMPLETION_MAYBE_COUNTED = /context window exceeds limit|tokens in request more than max tokens/i;

function windowFromRefusedSize(message: string | undefined | null, requestTokens: number | undefined): number | null {
  if (requestTokens == null || !Number.isFinite(requestTokens)) return null;
  if (message && (THROUGHPUT_REJECTION.test(message) || COMPLETION_COUNTED.test(message)
    || COMPLETION_MAYBE_COUNTED.test(message))) return null;
  // A byte cap on the HTTP body ("Request body exceeds 512KB") is the relay's
  // limit, not the model's: the model never read the prompt (#2489).
  if (isBodySizeLimitMessage(message)) return null;
  const window = Math.floor(requestTokens * UNKNOWN_WINDOW_FRACTION);
  return window >= MIN_LEARNED_CONTEXT_WINDOW ? window : null;
}

/** The context window a provider names when it rejects a prompt as too long,
 *  or null when the message names none. */
export function parseProviderContextWindow(message: string | undefined | null): number | null {
  if (!message) return null;
  for (const re of CONTEXT_WINDOW_PATTERNS) {
    const m = message.match(re);
    if (!m) continue;
    const window = Number(m[1]!.replace(/,/g, ''));
    if (Number.isFinite(window) && window >= MIN_LEARNED_CONTEXT_WINDOW) return window;
  }
  return null;
}

/**
 * Persist a provider-reported context window onto the model row, with the same
 * only-more-conservative rule as learnLimitFromError: fill an unknown window
 * or lower one that was too high, never raise it. The router's context gates
 * then size the model out of prompts it cannot hold before they dispatch.
 * Returns the learned window when the row changed, else null.
 *
 * When the rejection names no window (BazaarLink: "This request is too large
 * for a free tier", #1717) but the caller knows the size of the request that
 * was refused, the window is learned as UNKNOWN_WINDOW_FRACTION of that size:
 * the model provably cannot hold it, so later requests that big route
 * elsewhere instead of being re-shipped to it. Throughput rejections (Groq's
 * per-minute "Request too large ... TPM") are a tpm_limit, not a window, and
 * are left to learnLimitFromError. A byte cap on the request body teaches no
 * window either (#2489), nor does a refusal that counts the completion too.
 */
export function learnContextWindowFromError(
  modelDbId: number,
  err: { message?: string },
  requestTokens?: number,
): number | null {
  const window = parseProviderContextWindow(err?.message) ?? windowFromRefusedSize(err?.message, requestTokens);
  if (window == null) return null;
  const result = withDb(db =>
    db.prepare(
      'UPDATE models SET context_window = ? WHERE id = ? AND (context_window IS NULL OR context_window > ?)',
    ).run(window, modelDbId, window),
  );
  return result && result.changes > 0 ? window : null;
}
