import fs from 'fs';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import {
  canMakeRequest,
  canUseTokens,
  recordRequest,
  recordTokens,
  getRateLimitStatus,
  getNextCooldownDuration,
  getCooldownDurationForLimit,
  recentHitCount,
  canUseProvider,
  canUseProviderTokens,
  providerDailyRequestCount,
  getProviderDailyRequestCap,
  providerDailyTokenCount,
  getProviderDailyTokenCap,
} from '../../services/ratelimit.js';
import { parseRetryAfterMs } from '../../providers/base.js';

function removeDbFile(dbPath: string) {
  for (const suffix of ['', '-shm', '-wal']) {
    try {
      fs.unlinkSync(`${dbPath}${suffix}`);
    } catch {
      // Best-effort cleanup for temp SQLite files.
    }
  }
}

describe('Rate Limiter', () => {
  // Use unique identifiers per test to avoid cross-contamination
  let testId: number;

  beforeEach(() => {
    testId = Math.floor(Math.random() * 1_000_000);
  });

  describe('canMakeRequest', () => {
    it('should allow request when under RPM limit', () => {
      expect(canMakeRequest('groq', 'llama-70b', testId, {
        rpm: 30, rpd: null, tpm: null, tpd: null,
      })).toBe(true);
    });

    it('should deny request when RPM limit reached', () => {
      const limits = { rpm: 2, rpd: null, tpm: null, tpd: null };
      recordRequest('groq', 'llama-70b', testId);
      recordRequest('groq', 'llama-70b', testId);
      expect(canMakeRequest('groq', 'llama-70b', testId, limits)).toBe(false);
    });

    it('should deny request when RPD limit reached', () => {
      const limits = { rpm: null, rpd: 1, tpm: null, tpd: null };
      recordRequest('google', 'gemini', testId);
      expect(canMakeRequest('google', 'gemini', testId, limits)).toBe(false);
    });

    it('should allow request when limits are null (unlimited)', () => {
      expect(canMakeRequest('nvidia', 'nemotron', testId, {
        rpm: null, rpd: null, tpm: null, tpd: null,
      })).toBe(true);
    });
  });

  describe('canUseTokens', () => {
    it('should allow tokens when under TPM limit', () => {
      expect(canUseTokens('groq', 'llama-70b', testId, 500, {
        tpm: 6000, tpd: null,
      })).toBe(true);
    });

    it('should deny tokens when TPM limit would be exceeded', () => {
      recordTokens('cerebras', 'qwen3', testId, 50000);
      expect(canUseTokens('cerebras', 'qwen3', testId, 20000, {
        tpm: 60000, tpd: null,
      })).toBe(false);
    });

    it('should allow when limit is null', () => {
      expect(canUseTokens('nvidia', 'nemotron', testId, 100000, {
        tpm: null, tpd: null,
      })).toBe(true);
    });
  });

  describe('getRateLimitStatus', () => {
    it('should return current usage counts', () => {
      const limits = { rpm: 30, rpd: 1000, tpm: 6000, tpd: null };
      recordRequest('groq', 'test-model', testId);
      recordRequest('groq', 'test-model', testId);
      recordTokens('groq', 'test-model', testId, 500);

      const status = getRateLimitStatus('groq', 'test-model', testId, limits);
      expect(status.rpm.used).toBe(2);
      expect(status.rpm.limit).toBe(30);
      expect(status.rpd.used).toBe(2);
      expect(status.tpm.used).toBe(500);
    });
  });

  describe('escalating cooldown', () => {
    it('escalates the 2nd/3rd/4th hit within 24h to 10m / 1h / 24h', () => {
      const id = Math.floor(Math.random() * 1_000_000);
      const args = ['cerebras', `escalating-model-${id}`, id] as const;
      // 1st: 2 minutes
      expect(getNextCooldownDuration(...args)).toBe(2 * 60 * 1000);
      // 2nd: 10 minutes
      expect(getNextCooldownDuration(...args)).toBe(10 * 60 * 1000);
      // 3rd: 1 hour
      expect(getNextCooldownDuration(...args)).toBe(60 * 60 * 1000);
      // 4th: 24 hours
      expect(getNextCooldownDuration(...args)).toBe(24 * 60 * 60 * 1000);
      // 5th+ stays at 24h (quarantined until next quota window)
      expect(getNextCooldownDuration(...args)).toBe(24 * 60 * 60 * 1000);
    });

    it('counts independently per (platform, model, key)', () => {
      const id = Math.floor(Math.random() * 1_000_000);
      // Different keys for the same model should each start at 2m, not share state.
      expect(getNextCooldownDuration('groq', `m-${id}`, id)).toBe(2 * 60 * 1000);
      expect(getNextCooldownDuration('groq', `m-${id}`, id + 1)).toBe(2 * 60 * 1000);
      expect(getNextCooldownDuration('groq', `m-${id}-other`, id)).toBe(2 * 60 * 1000);
    });
  });

  describe('getCooldownDurationForLimit (daily vs transient 429)', () => {
    it('uses a short, non-escalating cooldown when the daily quota is NOT exhausted', () => {
      const id = Math.floor(Math.random() * 1_000_000);
      const args = ['groq', `transient-${id}`, id] as const;
      // groq-like: large daily quota, no requests recorded yet → transient (TPM/RPM)
      // 429s must stay at the short fixed cooldown and never escalate.
      expect(getCooldownDurationForLimit(...args, { rpd: 1000, tpd: null })).toBe(90 * 1000);
      expect(getCooldownDurationForLimit(...args, { rpd: 1000, tpd: null })).toBe(90 * 1000);
      expect(getCooldownDurationForLimit(...args, { rpd: 1000, tpd: null })).toBe(90 * 1000);
    });

    it('stays transient for the first 429 with null daily limits (heuristic threshold)', () => {
      const id = Math.floor(Math.random() * 1_000_000);
      // 1st 429 → transient (no signal yet). Subsequent 429s stay transient
      // until the threshold is crossed.
      expect(
        getCooldownDurationForLimit('mistral', `nolimit-${id}`, id, { rpd: null, tpd: null }),
      ).toBe(90 * 1000);
    });

    it('escalates null-limit 429s only as far as the unknown-limit 10m cap', () => {
      // Documented RPD path (see "escalates only once the daily request limit
      // is actually reached"): 1st call after counter ≥ limit → 2min (idx=0),
      // 2nd → 10min (idx=1), 3rd → HOUR (idx=2), 4th+ → DAY (idx=3).
      //
      // Null-limit path enters that ladder at the 2nd 429 (1st is transient —
      // no signal yet) but is capped at 10min: with no published RPD/TPD the
      // "exhausted" verdict is inferred from repeated 429s alone, and RPM
      // jitter is indistinguishable from a spent daily quota, so the guess is
      // never allowed to reach the 1h/24h quarantine steps.
      const id = Math.floor(Math.random() * 1_000_000);
      const platform = 'ollama';
      const model = `nolimit-esc-${id}`;
      // 1st 429 — no history → transient
      expect(getCooldownDurationForLimit(platform, model, id, { rpd: null, tpd: null })).toBe(90 * 1000);
      // 2nd 429 — heuristic threshold (2) crossed → 2min (ladder idx=0)
      expect(getCooldownDurationForLimit(platform, model, id, { rpd: null, tpd: null })).toBe(2 * 60 * 1000);
      // 3rd 429 → 10min (idx=1)
      expect(getCooldownDurationForLimit(platform, model, id, { rpd: null, tpd: null })).toBe(10 * 60 * 1000);
      // 4th 429 — ladder says HOUR, cap holds it at 10min
      expect(getCooldownDurationForLimit(platform, model, id, { rpd: null, tpd: null })).toBe(10 * 60 * 1000);
      // 5th 429 — ladder says DAY, cap holds it at 10min
      expect(getCooldownDurationForLimit(platform, model, id, { rpd: null, tpd: null })).toBe(10 * 60 * 1000);
      // 6th+ stays at the cap, never the 24h quarantine
      expect(getCooldownDurationForLimit(platform, model, id, { rpd: null, tpd: null })).toBe(10 * 60 * 1000);
    });

    it('keeps the full 24h ladder for a model with a real, exhausted RPD', () => {
      // The cap is for GUESSED exhaustion only. A published rpd whose counter
      // is spent is measured evidence, so the quarantine steps stay reachable.
      const id = Math.floor(Math.random() * 1_000_000);
      const platform = 'openrouter';
      const model = `daily-esc-${id}`;
      for (let i = 0; i < 3; i++) recordRequest(platform, model, id);
      const limits = { rpd: 3, tpd: null };
      expect(getCooldownDurationForLimit(platform, model, id, limits)).toBe(2 * 60 * 1000);
      expect(getCooldownDurationForLimit(platform, model, id, limits)).toBe(10 * 60 * 1000);
      expect(getCooldownDurationForLimit(platform, model, id, limits)).toBe(60 * 60 * 1000);
      expect(getCooldownDurationForLimit(platform, model, id, limits)).toBe(24 * 60 * 60 * 1000);
    });

    it('does NOT trigger the heuristic when limits are known (even after 5+ hits)', () => {
      // rpd=1000 known: counters track it, daily-exhausted check uses the
      // counter, not the hit count. The null-limits heuristic only fires
      // when BOTH rpd AND tpd are null. With a known cap, repeated 429s
      // stay transient (the counter-based path takes over instead).
      const id = Math.floor(Math.random() * 1_000_000);
      const platform = 'openrouter';
      const model = `known-${id}`;
      for (let i = 0; i < 5; i++) {
        expect(getCooldownDurationForLimit(platform, model, id, { rpd: 1000, tpd: null })).toBe(90 * 1000);
      }
      expect(recentHitCount(platform, model, id, Date.now())).toBe(0);
    });

    it('clears null-limit hit history after a successful request', () => {
      const id = Math.floor(Math.random() * 1_000_000);
      const platform = 'ollama';
      const model = `nolimit-success-${id}`;

      expect(getCooldownDurationForLimit(platform, model, id, { rpd: null, tpd: null })).toBe(90 * 1000);
      expect(getCooldownDurationForLimit(platform, model, id, { rpd: null, tpd: null })).toBe(2 * 60 * 1000);
      expect(recentHitCount(platform, model, id, Date.now())).toBe(2);

      recordRequest(platform, model, id);

      expect(recentHitCount(platform, model, id, Date.now())).toBe(0);
      expect(getCooldownDurationForLimit(platform, model, id, { rpd: null, tpd: null })).toBe(90 * 1000);
    });

    it('escalates only once the daily request limit is actually reached', () => {
      const id = Math.floor(Math.random() * 1_000_000);
      const platform = 'openrouter';
      const model = `daily-${id}`;
      // Below the daily limit → still transient.
      recordRequest(platform, model, id);
      expect(getCooldownDurationForLimit(platform, model, id, { rpd: 5, tpd: null })).toBe(90 * 1000);
      // Reach the daily limit → now it escalates (2m, then 10m, ...).
      for (let i = 0; i < 5; i++) recordRequest(platform, model, id);
      expect(getCooldownDurationForLimit(platform, model, id, { rpd: 5, tpd: null })).toBe(2 * 60 * 1000);
      expect(getCooldownDurationForLimit(platform, model, id, { rpd: 5, tpd: null })).toBe(10 * 60 * 1000);
    });
  });

  describe('persistent state', () => {
    it('preserves per-key usage and cooldowns after the limiter module reloads', async () => {
      process.env.ENCRYPTION_KEY = '0'.repeat(64);
      const dbPath = `/tmp/freeapi-ratelimit-${Date.now()}-${Math.random()}.db`;
      const keyId = 4242;
      let db: { close: () => void } | undefined;

      try {
        vi.resetModules();
        const dbModule = await import('../../db/index.js');
        db = dbModule.initDb(dbPath);
        const limiter = await import('../../services/ratelimit.js');

        limiter.recordRequest('groq', 'persistent-model', keyId);
        limiter.recordTokens('groq', 'persistent-model', keyId, 950);
        limiter.setCooldown('groq', 'persistent-model', keyId, 60_000);
        db.close();
        db = undefined;

        vi.resetModules();
        const dbModuleAfterReload = await import('../../db/index.js');
        db = dbModuleAfterReload.initDb(dbPath);
        const limiterAfterReload = await import('../../services/ratelimit.js');

        expect(limiterAfterReload.canMakeRequest('groq', 'persistent-model', keyId, {
          rpm: null, rpd: 1, tpm: null, tpd: null,
        })).toBe(false);
        expect(limiterAfterReload.canUseTokens('groq', 'persistent-model', keyId, 100, {
          tpm: null, tpd: 1000,
        })).toBe(false);
        expect(limiterAfterReload.isOnCooldown('groq', 'persistent-model', keyId)).toBe(true);
      } finally {
        db?.close();
        removeDbFile(dbPath);
      }
    });
  });

  describe('provider-wide daily request cap (#162)', () => {
    const ENV = 'PROVIDER_DAILY_REQUEST_CAP_OPENROUTER';
    let original: string | undefined;

    beforeEach(() => { original = process.env[ENV]; });
    afterEach(() => {
      if (original === undefined) delete process.env[ENV];
      else process.env[ENV] = original;
    });

    it('defaults to OpenRouter ~1000/day and allows env override / disable', () => {
      delete process.env[ENV];
      expect(getProviderDailyRequestCap('openrouter')).toBe(1000);
      // ModelScope: ~250 魔粒/day ÷ 2 per request ≈ 125/day upstream, shipped as 100 for margin.
      expect(getProviderDailyRequestCap('modelscope')).toBe(100);
      // Requesty: 200/day across all free models, shipped as 180 for margin.
      expect(getProviderDailyRequestCap('requesty')).toBe(180);
      expect(getProviderDailyRequestCap('groq')).toBeNull(); // no shared cap
      process.env[ENV] = '50';
      expect(getProviderDailyRequestCap('openrouter')).toBe(50);
      process.env[ENV] = '0'; // 0 disables the cap
      expect(getProviderDailyRequestCap('openrouter')).toBeNull();
    });

    it('counts requests across ALL of a provider\'s models for one key', () => {
      recordRequest('openrouter', 'deepseek/deepseek-v3.1:free', testId);
      recordRequest('openrouter', 'deepseek/deepseek-v3.1:free', testId);
      recordRequest('openrouter', 'qwen/qwen3-coder:free', testId);
      // Same key on a different provider must not bleed into the count.
      recordRequest('groq', 'llama-70b', testId);
      expect(providerDailyRequestCount('openrouter', testId)).toBe(3);
    });

    it('blocks the whole provider once the shared daily cap is hit', () => {
      process.env[ENV] = '3';
      recordRequest('openrouter', 'model-a', testId);
      recordRequest('openrouter', 'model-b', testId);
      expect(canUseProvider('openrouter', testId)).toBe(true); // 2 < 3
      recordRequest('openrouter', 'model-c', testId);
      expect(canUseProvider('openrouter', testId)).toBe(false); // 3 >= 3
    });

    it('shares the Requesty daily cap across its free models by default', () => {
      for (let i = 0; i < 179; i++) {
        recordRequest('requesty', i % 2 ? 'google/gemma-4-31b-it' : 'nvidia/nemotron-3-super-120b-a12b', testId);
      }
      expect(canUseProvider('requesty', testId)).toBe(true); // 179 < 180
      recordRequest('requesty', 'mistral/leanstral-1-5', testId);
      expect(canUseProvider('requesty', testId)).toBe(false); // 180 >= 180
    });
  });

  describe('per-key provider-wide daily cap override (#2307)', () => {
    beforeEach(() => {
      process.env.ENCRYPTION_KEY = '0'.repeat(64);
      initDb(':memory:');
      getDb().prepare('DELETE FROM rate_limit_usage').run();
      getDb().prepare('DELETE FROM api_keys').run();
      delete process.env.PROVIDER_DAILY_REQUEST_CAP_OPENROUTER;
      delete process.env.PROVIDER_DAILY_TOKEN_CAP_NAVY;
    });

    it('uses a per-key request cap when configured, sharing across models', () => {
      const info = getDb().prepare(`
        INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, daily_request_cap)
        VALUES ('openrouter', 'test', 'x', 'x', 'x', 'healthy', 1, 2)
      `).run();
      const keyId = Number(info.lastInsertRowid);

      recordRequest('openrouter', 'model-a', keyId);
      expect(canUseProvider('openrouter', keyId)).toBe(true);
      recordRequest('openrouter', 'model-b', keyId);
      expect(canUseProvider('openrouter', keyId)).toBe(false);
    });

    it('uses a per-key token cap when configured, sharing across models', () => {
      const info = getDb().prepare(`
        INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, daily_token_cap)
        VALUES ('navy', 'test', 'x', 'x', 'x', 'healthy', 1, 1000)
      `).run();
      const keyId = Number(info.lastInsertRowid);
      getDb().prepare(`
        INSERT INTO models (
          platform, model_id, display_name, intelligence_rank, speed_rank,
          size_label, rpm_limit, rpd_limit, tpm_limit, tpd_limit,
          monthly_token_budget, context_window, enabled, supports_vision, supports_tools
        ) VALUES ('navy','m1','M1',1,1,'L',20,NULL,NULL,NULL,'',NULL,1,0,1)
      `).run();

      recordTokens('navy', 'm1', keyId, 800);
      expect(canUseProviderTokens('navy', keyId, 'm1', 100)).toBe(true);
      expect(canUseProviderTokens('navy', keyId, 'm1', 300)).toBe(false);
    });
  });

  describe('provider-wide daily token cap (NavyAI)', () => {
    const ENV = 'PROVIDER_DAILY_TOKEN_CAP_NAVY';
    let original: string | undefined;
    let dbReady = false;

    function ensureDb() {
      if (dbReady) return;
      process.env.ENCRYPTION_KEY = '0'.repeat(64);
      initDb(':memory:');
      dbReady = true;
    }

    function seedNavyModel(modelId: string, tpdLimit: number, monthlyTokenBudget: string) {
      getDb().prepare(`
        INSERT INTO models (
          platform, model_id, display_name, intelligence_rank, speed_rank,
          size_label, rpm_limit, rpd_limit, tpm_limit, tpd_limit,
          monthly_token_budget, context_window, enabled, supports_vision,
          supports_tools
        ) VALUES (
          'navy', ?, ?, 1, 1, 'Large', 20, NULL, NULL, ?,
          ?, NULL, 1, 0, 1
        )
        ON CONFLICT(platform, model_id, endpoint_scope) DO UPDATE SET
          tpd_limit = excluded.tpd_limit,
          monthly_token_budget = excluded.monthly_token_budget
      `).run(modelId, `${modelId} (NavyAI)`, tpdLimit, monthlyTokenBudget);
    }

    beforeEach(() => {
      ensureDb();
      original = process.env[ENV];
      getDb().prepare('DELETE FROM rate_limit_usage').run();
      getDb().prepare("DELETE FROM models WHERE platform = 'navy'").run();
      delete process.env[ENV];
    });

    afterEach(() => {
      if (original === undefined) delete process.env[ENV];
      else process.env[ENV] = original;
    });

    it('defaults to NavyAI 150K tokens/day and allows env override / disable', () => {
      expect(getProviderDailyTokenCap('navy')).toBe(150_000);
      expect(getProviderDailyTokenCap('groq')).toBeNull();
      process.env[ENV] = '5000';
      expect(getProviderDailyTokenCap('navy')).toBe(5000);
      process.env[ENV] = '0';
      expect(getProviderDailyTokenCap('navy')).toBeNull();
    });

    it('counts NavyAI tokens across all models using catalog multiplier hints', () => {
      seedNavyModel('gpt-5.4', 33_333, '150K/day shared \u00b7 4.5x');
      seedNavyModel('llama-3.3-70b-instruct', 150_000, '150K/day shared \u00b7 1x');

      recordTokens('navy', 'gpt-5.4', testId, 1000);
      recordTokens('navy', 'llama-3.3-70b-instruct', testId, 1000);

      expect(providerDailyTokenCount('navy', testId)).toBe(5500);
    });

    it('blocks the provider key when multiplier-adjusted tokens would exceed the shared cap', () => {
      process.env[ENV] = '5000';
      seedNavyModel('gemini-2.5-flash', 75_000, '150K/day shared \u00b7 2x');

      recordTokens('navy', 'gemini-2.5-flash', testId, 2000);

      expect(canUseProviderTokens('navy', testId, 'gemini-2.5-flash', 400)).toBe(true);
      expect(canUseProviderTokens('navy', testId, 'gemini-2.5-flash', 600)).toBe(false);
    });
  });
});

describe('Cooldown duration with upstream Retry-After', () => {
  const noLimits = { rpd: null, tpd: null };
  let testId: number;
  beforeEach(() => { testId = Math.floor(Math.random() * 1_000_000); });

  it('uses the transient cooldown when no Retry-After is given', () => {
    expect(getCooldownDurationForLimit('groq', 'm', testId, noLimits)).toBe(90_000);
  });

  it('never benches shorter than the heuristic (ignores a shorter Retry-After)', () => {
    expect(getCooldownDurationForLimit('groq', 'm', testId, noLimits, 30_000)).toBe(90_000);
  });

  it('honors a Retry-After longer than the heuristic', () => {
    expect(getCooldownDurationForLimit('groq', 'm', testId, noLimits, 300_000)).toBe(300_000);
  });

  it('caps an absurd Retry-After at a day', () => {
    expect(getCooldownDurationForLimit('groq', 'm', testId, noLimits, 5 * 86_400_000)).toBe(86_400_000);
  });
});

describe('parseRetryAfterMs', () => {
  it('parses delta-seconds', () => {
    expect(parseRetryAfterMs('120')).toBe(120_000);
    expect(parseRetryAfterMs('0')).toBe(0);
  });

  it('parses fractional delta-seconds instead of reading them as a date', () => {
    expect(parseRetryAfterMs('1.5')).toBe(1_500);
    expect(parseRetryAfterMs('0.25')).toBe(250);
  });

  it('parses an HTTP-date into a positive future delay', () => {
    const ms = parseRetryAfterMs(new Date(Date.now() + 60_000).toUTCString());
    expect(ms).toBeGreaterThan(50_000);
    expect(ms).toBeLessThanOrEqual(60_000);
  });

  it('returns undefined for absent or unparseable values', () => {
    expect(parseRetryAfterMs(null)).toBeUndefined();
    expect(parseRetryAfterMs('')).toBeUndefined();
    expect(parseRetryAfterMs('soon')).toBeUndefined();
  });

  const DAY_MS = 24 * 60 * 60 * 1000;

  it('clamps an absurd delta-seconds value to 24h', () => {
    // Feeds the cooldown expiry directly, so an unclamped value benches the key
    // effectively forever.
    expect(parseRetryAfterMs('99999999999')).toBe(DAY_MS);
    expect(parseRetryAfterMs(String(DAY_MS / 1000 + 1))).toBe(DAY_MS);
  });

  it('clamps a far-future HTTP-date to 24h', () => {
    expect(parseRetryAfterMs(new Date(Date.now() + 30 * DAY_MS).toUTCString())).toBe(DAY_MS);
  });

  it('leaves values at or under 24h untouched', () => {
    expect(parseRetryAfterMs(String(DAY_MS / 1000))).toBe(DAY_MS);
    expect(parseRetryAfterMs('3600')).toBe(3_600_000);
  });
});
