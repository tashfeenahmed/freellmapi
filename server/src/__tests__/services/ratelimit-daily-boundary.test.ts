import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import {
  providerDailyRequestCount,
  providerDailyTokenCount,
  canUseProvider,
  getActiveCooldownsForKeys,
  clearCooldownsForKey,
  setCooldown,
  isOnCooldown,
  canMakeRequest,
  canUseTokens,
  dailyWindowSql,
  getPaymentRequiredCooldownMs,
  getCooldownDecisionForLimit,
  pacificMidnight,
} from '../../services/ratelimit.js';
import { cooldownDecisionForError } from '../../lib/fallback-loop.js';
import type { RouteResult } from '../../services/router.js';

const HOUR = 60 * 60 * 1000;

function utcMidnight(now: number): number {
  return new Date(now).setUTCHours(0, 0, 0, 0);
}

/** Insert a usage row at an explicit timestamp, bypassing recordRequest so the
 *  test controls where the row sits relative to the UTC day boundary. */
function seedUsage(
  platform: string,
  modelId: string,
  keyId: number,
  kind: 'request' | 'tokens',
  tokens: number,
  atMs: number,
) {
  getDb().prepare(`
    INSERT INTO rate_limit_usage (platform, model_id, key_id, kind, tokens, created_at_ms)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(platform, modelId, keyId, kind, tokens, atMs);
}

describe('provider daily caps use a midnight-UTC boundary', () => {
  let keyId: number;

  beforeEach(() => {
    initDb(':memory:');
    keyId = Math.floor(Math.random() * 1_000_000);
  });

  it('excludes usage from before midnight UTC', () => {
    // "Now" is fixed at 02:00 UTC so there is a real yesterday to test against.
    const now = utcMidnight(Date.now()) + 2 * HOUR;
    const beforeMidnight = utcMidnight(now) - HOUR;      // 23:00 yesterday
    const afterMidnight = utcMidnight(now) + 30 * 60_000; // 00:30 today

    seedUsage('openrouter', 'm1', keyId, 'request', 0, beforeMidnight);
    seedUsage('openrouter', 'm1', keyId, 'request', 0, beforeMidnight + 60_000);
    seedUsage('openrouter', 'm1', keyId, 'request', 0, afterMidnight);

    // A sliding 24h window would count all three; only today's should count.
    expect(providerDailyRequestCount('openrouter', keyId, now)).toBe(1);
  });

  it('counts every request made since midnight UTC', () => {
    const now = utcMidnight(Date.now()) + 6 * HOUR;
    // Offset by 1ms: the usage window is half-open (created_at_ms > cutoff), so a
    // row stamped exactly at the boundary belongs to the day that just started.
    for (let i = 0; i < 4; i++) {
      seedUsage('openrouter', `m${i}`, keyId, 'request', 0, utcMidnight(now) + 1 + i * HOUR);
    }
    expect(providerDailyRequestCount('openrouter', keyId, now)).toBe(4);
  });

  it('releases a capped provider once the day boundary passes', () => {
    process.env.PROVIDER_DAILY_REQUEST_CAP_OPENROUTER = '2';
    try {
      const yesterdayEvening = utcMidnight(Date.now()) - 2 * HOUR;
      seedUsage('openrouter', 'm1', keyId, 'request', 0, yesterdayEvening);
      seedUsage('openrouter', 'm1', keyId, 'request', 0, yesterdayEvening + 60_000);

      // Evaluated at 23:59 yesterday the cap is spent...
      expect(canUseProvider('openrouter', keyId, yesterdayEvening + 2 * HOUR - 1)).toBe(false);
      // ...and immediately available again after the UTC reset, which a sliding
      // window would not do until a full 24h had elapsed.
      expect(canUseProvider('openrouter', keyId, utcMidnight(Date.now()) + 60_000)).toBe(true);
    } finally {
      delete process.env.PROVIDER_DAILY_REQUEST_CAP_OPENROUTER;
    }
  });

  it('applies the same boundary to token accounting', () => {
    const now = utcMidnight(Date.now()) + 3 * HOUR;
    seedUsage('navy', 'm1', keyId, 'tokens', 5_000, utcMidnight(now) - HOUR);
    seedUsage('navy', 'm1', keyId, 'tokens', 1_200, utcMidnight(now) + HOUR);

    expect(providerDailyTokenCount('navy', keyId, now)).toBe(1_200);
  });

  it('counts nothing at exactly midnight UTC', () => {
    const midnight = utcMidnight(Date.now());
    seedUsage('openrouter', 'm1', keyId, 'request', 0, midnight - 60_000);
    expect(providerDailyRequestCount('openrouter', keyId, midnight)).toBe(0);
  });
});

describe('cooldown visibility and manual clear', () => {
  beforeEach(() => {
    initDb(':memory:');
  });

  it('reports active cooldowns grouped by key with remaining time', () => {
    setCooldown('groq', 'llama-3.3-70b', 11, 60_000);
    setCooldown('groq', 'llama-3.1-8b', 11, 120_000);
    setCooldown('cerebras', 'qwen-3-coder', 12, 90_000);

    const grouped = getActiveCooldownsForKeys([11, 12]);

    expect(grouped.get(11)).toHaveLength(2);
    expect(grouped.get(12)).toHaveLength(1);
    const first = grouped.get(11)!.map(c => c.modelId).sort();
    expect(first).toEqual(['llama-3.1-8b', 'llama-3.3-70b']);
    for (const cd of grouped.get(11)!) {
      expect(cd.remainingMs).toBeGreaterThan(0);
      expect(cd.expiresAtMs).toBeGreaterThan(Date.now());
    }
  });

  it('omits expired cooldowns and keys with none', () => {
    setCooldown('groq', 'llama-3.3-70b', 21, -5_000); // already expired
    const grouped = getActiveCooldownsForKeys([21, 22]);
    expect(grouped.get(21)).toBeUndefined();
    expect(grouped.get(22)).toBeUndefined();
  });

  it('returns an empty map for an empty or invalid key list', () => {
    expect(getActiveCooldownsForKeys([]).size).toBe(0);
    expect(getActiveCooldownsForKeys([Number.NaN]).size).toBe(0);
  });

  it('clears every cooldown for one key and leaves other keys alone', () => {
    setCooldown('groq', 'llama-3.3-70b', 31, 10 * 60_000);
    setCooldown('groq', 'llama-3.1-8b', 31, 10 * 60_000);
    setCooldown('groq', 'llama-3.3-70b', 32, 10 * 60_000);

    expect(isOnCooldown('groq', 'llama-3.3-70b', 31)).toBe(true);

    const cleared = clearCooldownsForKey(31);

    expect(cleared).toBe(2);
    // Both the persisted row and the in-memory entry must be gone, or the next
    // isOnCooldown would re-hydrate the cooldown from whichever survived.
    expect(isOnCooldown('groq', 'llama-3.3-70b', 31)).toBe(false);
    expect(isOnCooldown('groq', 'llama-3.1-8b', 31)).toBe(false);
    expect(isOnCooldown('groq', 'llama-3.3-70b', 32)).toBe(true);
    expect(getActiveCooldownsForKeys([31]).size).toBe(0);
  });

  it('reports zero when a key has nothing to clear', () => {
    expect(clearCooldownsForKey(999_001)).toBe(0);
    expect(clearCooldownsForKey(Number.NaN)).toBe(0);
  });
});

describe('per-model daily limits follow the provider\'s reset', () => {
  const limits = { rpm: null, rpd: 20, tpm: null, tpd: null };
  let keyId: number;

  beforeEach(() => {
    initDb(':memory:');
    keyId = Math.floor(Math.random() * 1_000_000);
  });
  afterEach(() => vi.useRealTimers());

  it('gives Gemini its fresh allowance at midnight Pacific, not 24h after the last request', () => {
    // 20 requests (gemini-2.5-flash's rpd) spent between 23:00 and 23:59 PT.
    const midnightPT = pacificMidnight(Date.UTC(2026, 10, 20, 12), 0); // 2026-11-20 00:00 PST
    for (let i = 0; i < 20; i++) seedUsage('google', 'gemini-2.5-flash', keyId, 'request', 0, midnightPT - HOUR + i * 60_000);

    vi.useFakeTimers();
    vi.setSystemTime(midnightPT - 10 * 60_000); // 23:50 PT: still the same Google day
    expect(canMakeRequest('google', 'gemini-2.5-flash', keyId, limits)).toBe(false);
    vi.setSystemTime(midnightPT + 30 * 60_000); // 00:30 PT: Google has reset
    expect(canMakeRequest('google', 'gemini-2.5-flash', keyId, limits)).toBe(true);
  });

  it('keeps the sliding 24h day for providers that do not document a wall-clock reset', () => {
    const t = Date.UTC(2026, 10, 20, 12);
    for (let i = 0; i < 20; i++) seedUsage('groq', 'llama-3.3-70b', keyId, 'request', 0, t - HOUR + i * 60_000);
    vi.useFakeTimers();
    vi.setSystemTime(t + 2 * HOUR);
    expect(canMakeRequest('groq', 'llama-3.3-70b', keyId, limits)).toBe(false);
  });

  it('ends a Gemini daily-limit pause at the Pacific reset, however many 429s arrived', () => {
    const midnightPT = pacificMidnight(Date.UTC(2026, 10, 20, 12), 0);
    const model = 'gemini-2.5-flash';
    for (let i = 0; i < 20; i++) seedUsage('google', model, keyId, 'request', 0, midnightPT - 2 * HOUR + i * 60_000);

    vi.useFakeTimers();
    vi.setSystemTime(midnightPT - 30 * 60_000); // 23:30 PT
    // Four parallel requests fail at the cap. The fourth used to pause the model
    // for 24h, with a fresh allowance waiting since midnight.
    const durations = [1, 2, 3, 4].map(() => {
      const decision = getCooldownDecisionForLimit('google', model, keyId, limits);
      setCooldown('google', model, keyId, decision.durationMs, decision.source);
      return decision.durationMs;
    });
    expect(durations).toEqual([2 * 60_000, 10 * 60_000, 30 * 60_000, 30 * 60_000]);
    expect(isOnCooldown('google', model, keyId)).toBe(true);

    vi.setSystemTime(midnightPT + 60_000);
    expect(isOnCooldown('google', model, keyId)).toBe(false);
    expect(canMakeRequest('google', model, keyId, limits)).toBe(true);
  });

  it('keeps at least the short pause when the Pacific reset is seconds away', () => {
    const midnightPT = pacificMidnight(Date.UTC(2026, 10, 20, 12), 0);
    for (let i = 0; i < 20; i++) seedUsage('google', 'gemini-2.5-flash', keyId, 'request', 0, midnightPT - HOUR + i * 60_000);
    vi.useFakeTimers();
    vi.setSystemTime(midnightPT - 5_000);
    expect(getCooldownDecisionForLimit('google', 'gemini-2.5-flash', keyId, limits).durationMs).toBe(90_000);
  });

  it.each([
    // platform, spent at, still blocked at, first free moment
    ['openrouter', '2026-12-31T22:00:00Z', '2026-12-31T23:59:00Z', '2027-01-01T00:01:00Z'],
    ['blaze', '2026-12-31T22:00:00Z', '2026-12-31T23:59:00Z', '2027-01-01T00:01:00Z'],
    // NovAI's day starts at 00:00 China time, which is 16:00 UTC.
    ['novai', '2026-12-31T10:00:00Z', '2026-12-31T15:59:00Z', '2026-12-31T16:01:00Z'],
    ['novai', '2026-12-31T22:00:00Z', '2027-01-01T15:59:00Z', '2027-01-01T16:01:00Z'],
  ])('gives %s its fresh allowance at its documented reset (spent %s)', (platform, spent, blocked, free) => {
    const at = Date.parse(spent);
    for (let i = 0; i < 20; i++) seedUsage(platform, 'm', keyId, 'request', 0, at + i);
    seedUsage(platform, 'm', keyId, 'tokens', 1000, at);
    const tokenLimits = { tpm: null, tpd: 1000 };
    const ready = () => [canMakeRequest(platform, 'm', keyId, limits), canUseTokens(platform, 'm', keyId, 1, tokenLimits)];

    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(blocked));
    expect(ready()).toEqual([false, false]);
    vi.setSystemTime(Date.parse(free));
    expect(ready()).toEqual([true, true]);
  });

  it('counts the same day in the grouped dashboard scan as in the gate', () => {
    const now = Date.parse('2027-01-01T01:00:00Z');
    for (const platform of ['openrouter', 'novai', 'google', 'groq']) {
      seedUsage(platform, 'm', keyId, 'request', 0, now - 2 * HOUR);  // 23:00 UTC yesterday
    }
    const day = dailyWindowSql(now);
    const rows = getDb().prepare(
      `SELECT platform FROM rate_limit_usage WHERE key_id = ? AND ${day.sql} ORDER BY platform`,
    ).all(keyId, ...day.params) as { platform: string }[];
    // Only OpenRouter has reset since; the others are still in the same day.
    expect(rows.map(r => r.platform)).toEqual(['google', 'groq', 'novai']);
  });

  it('ends an OpenRouter daily-limit pause at 00:00 UTC, however many 429s arrived', () => {
    const t = Date.parse('2026-12-31T23:30:00Z');
    for (let i = 0; i < 20; i++) seedUsage('openrouter', 'm', keyId, 'request', 0, t - HOUR + i);
    vi.useFakeTimers();
    vi.setSystemTime(t);
    const durations = [1, 2, 3, 4].map(() => getCooldownDecisionForLimit('openrouter', 'm', keyId, limits).durationMs);
    expect(durations).toEqual([2 * 60_000, 10 * 60_000, 30 * 60_000, 30 * 60_000]);
  });

  it('pauses a spent NovAI day until 16:00 UTC and an undocumented one until 00:00 UTC', () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-12-31T10:00:00Z'));
    const spent = Object.assign(new Error('daily free limit reached'), { status: 429 });
    const pause = (platform: string) => cooldownDecisionForError(
      { platform, modelId: 'm', keyId, rpdLimit: null, tpdLimit: null } as RouteResult, spent).durationMs;
    expect(pause('novai')).toBe(6 * HOUR);
    expect(pause('groq')).toBe(14 * HOUR);
  });

  it('leaves the pause steps of sliding-day providers alone', () => {
    const t = Date.UTC(2026, 10, 20, 12);
    for (let i = 0; i < 20; i++) seedUsage('groq', 'llama-3.3-70b', keyId, 'request', 0, t - HOUR + i * 60_000);
    vi.useFakeTimers();
    vi.setSystemTime(t);
    const durations = [1, 2, 3, 4].map(() => getCooldownDecisionForLimit('groq', 'llama-3.3-70b', keyId, limits).durationMs);
    expect(durations).toEqual([2 * 60_000, 10 * 60_000, HOUR, 24 * HOUR]);
  });
});

describe('an out-of-credit pause ends when monthly credit renews (#2779)', () => {
  const at = (iso: string) => Date.parse(iso);
  const pausedUntil = (iso: string) => new Date(at(iso) + getPaymentRequiredCooldownMs(at(iso))).toISOString();

  it.each([
    ['2026-12-31T22:00:00Z', '2027-01-01T00:05:00.000Z'], // over the year end
    ['2027-02-28T12:00:00Z', '2027-03-01T00:05:00.000Z'],
    ['2027-01-01T00:02:00Z', '2027-01-01T00:05:00.000Z'], // credit not booked yet
    ['2027-01-01T00:05:00Z', '2027-01-02T00:05:00.000Z'], // still empty after it: a full day
    ['2027-01-15T22:00:00Z', '2027-01-16T22:00:00.000Z'], // mid-month: a full day
  ])('402 at %s is tried again at %s', (now, until) => {
    expect(pausedUntil(now)).toBe(until);
  });

  it('keeps a real pause when the renewal is seconds away', () => {
    expect(getPaymentRequiredCooldownMs(at('2027-01-01T00:04:59Z'))).toBe(90_000);
  });
});
