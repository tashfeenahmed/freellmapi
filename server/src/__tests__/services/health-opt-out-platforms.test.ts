import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';

// #2752: HEALTH_CHECK_OPT_OUT_PLATFORMS lets an operator take a platform off
// the scheduled key-health pass (e.g. AINative Studio, whose keys kept
// receiving GET /models every ~5 minutes from an idle gateway) without
// disabling routing. Listed platforms get the #1599 no-poll semantics:
// checked once when new, an 'error' key re-asked at most hourly, manual
// checks and routing eligibility untouched.
const validateKey = vi.fn();
vi.mock('../../providers/index.js', async (importOriginal) => {
  const actual = await importOriginal() as any;
  return {
    ...actual,
    resolveProvider: (platform: string) => ({
      name: platform,
      supportsKeyPolling: true,
      supportsKeyValidation: true,
      hasQuotaProbe: false,
      validateKey,
    }),
  };
});

const { initDb, getDb } = await import('../../db/index.js');
const { encrypt } = await import('../../lib/crypto.js');
const {
  checkAllKeys,
  checkKeyHealth,
  probeKeyValidity,
  healthCheckOptOutPlatforms,
  isHealthCheckOptedOut,
  NO_POLL_ERROR_REPROBE_MS,
  RECENT_CHECK_SKIP_MS,
} = await import('../../services/health.js');

describe('HEALTH_CHECK_OPT_OUT_PLATFORMS (#2752)', () => {
  let nextId = 27520;
  let probedPlatforms: string[] = [];

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  beforeEach(() => {
    getDb().prepare('DELETE FROM api_keys').run();
    delete process.env.HEALTH_CHECK_OPT_OUT_PLATFORMS;
    probedPlatforms = [];
    validateKey.mockReset();
    validateKey.mockImplementation(async (_key: string, opts: { platform: string }) => {
      probedPlatforms.push(opts.platform);
      return true;
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    delete process.env.HEALTH_CHECK_OPT_OUT_PLATFORMS;
    vi.restoreAllMocks();
  });

  /** ageMs null = never checked. */
  function seedKey(platform: string, status: string, ageMs: number | null): number {
    const id = ++nextId;
    const enc = encrypt(`${platform}-${id}`);
    const checkedAt = ageMs === null ? null : new Date(Date.now() - ageMs).toISOString().replace('T', ' ').slice(0, 19);
    getDb().prepare(`
      INSERT INTO api_keys (id, platform, label, encrypted_key, iv, auth_tag, enabled, status, last_checked_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
    `).run(id, platform, `${platform}-${id}`, enc.encrypted, enc.iv, enc.authTag, status, checkedAt);
    return id;
  }

  function ageKey(id: number, ageMs: number): void {
    const checkedAt = new Date(Date.now() - ageMs).toISOString().replace('T', ' ').slice(0, 19);
    getDb().prepare('UPDATE api_keys SET last_checked_at = ? WHERE id = ?').run(checkedAt, id);
  }

  function statusOf(id: number): string {
    return (getDb().prepare('SELECT status FROM api_keys WHERE id = ?').get(id) as any).status;
  }

  const OLD = RECENT_CHECK_SKIP_MS + 60 * 1000;

  it('reporter scenario: no scheduled AINative probes, other provider unchanged', async () => {
    process.env.HEALTH_CHECK_OPT_OUT_PLATFORMS = 'ainative';
    const ainative = seedKey('ainative', 'healthy', OLD);
    const groq = seedKey('groq', 'healthy', OLD);

    for (let pass = 0; pass < 3; pass++) {
      const result = await checkAllKeys({ minSpacingMs: 0 });
      expect(result.checkedKeyIds).toEqual([groq]);
      expect(result.skippedKeyIds).toEqual([ainative]);
      // Make the groq key due again for the next scheduled pass.
      ageKey(groq, OLD);
    }
    expect(probedPlatforms).toEqual(['groq', 'groq', 'groq']);
    expect(statusOf(ainative)).toBe('healthy');
  });

  it('validates a never-checked opted-out key once, then skips it (forced passes too)', async () => {
    process.env.HEALTH_CHECK_OPT_OUT_PLATFORMS = 'ainative';
    const id = seedKey('ainative', 'unknown', null);

    expect((await checkAllKeys({ minSpacingMs: 0 })).checkedKeyIds).toEqual([id]);
    expect(statusOf(id)).toBe('healthy');

    expect((await checkAllKeys({ minSpacingMs: 0 })).skippedKeyIds).toEqual([id]);
    // The forced startup/post-wake pass is automatic, so it skips it too.
    expect((await checkAllKeys({ force: true })).skippedKeyIds).toEqual([id]);
    expect(probedPlatforms).toEqual(['ainative']);
  });

  it('re-asks about an opted-out key parked at error at most once per reprobe window', async () => {
    process.env.HEALTH_CHECK_OPT_OUT_PLATFORMS = 'ainative';
    const recent = seedKey('ainative', 'error', 10 * 60 * 1000);
    const stale = seedKey('ainative', 'error', NO_POLL_ERROR_REPROBE_MS + 60 * 1000);

    const pass = await checkAllKeys({ minSpacingMs: 0 });

    expect(pass.checkedKeyIds).toEqual([stale]);
    expect(pass.skippedKeyIds).toEqual([recent]);
  });

  it('manual "Check all" and "Check now" still validate an opted-out key', async () => {
    process.env.HEALTH_CHECK_OPT_OUT_PLATFORMS = 'ainative';
    const id = seedKey('ainative', 'healthy', OLD);

    expect((await checkAllKeys({ force: true, manual: true })).checkedKeyIds).toEqual([id]);
    expect(await checkKeyHealth(id)).toBe('healthy');
    expect(probedPlatforms).toEqual(['ainative', 'ainative']);
  });

  it('the cooldown probe sends nothing to an opted-out platform', async () => {
    process.env.HEALTH_CHECK_OPT_OUT_PLATFORMS = 'ainative';
    const ainative = seedKey('ainative', 'healthy', OLD);
    const groq = seedKey('groq', 'healthy', OLD);

    expect(await probeKeyValidity(ainative)).toBe('error');
    expect(probedPlatforms).toEqual([]);
    // Control: a platform that is not opted out is still probed.
    expect(await probeKeyValidity(groq)).toBe('valid');
    expect(probedPlatforms).toEqual(['groq']);
  });

  it('parsing: unset or empty keeps today\'s behaviour for every platform', async () => {
    for (const value of [undefined, '', '  , ']) {
      getDb().prepare('DELETE FROM api_keys').run();
      probedPlatforms = [];
      if (value === undefined) delete process.env.HEALTH_CHECK_OPT_OUT_PLATFORMS;
      else process.env.HEALTH_CHECK_OPT_OUT_PLATFORMS = value;
      const ainative = seedKey('ainative', 'healthy', OLD);
      const groq = seedKey('groq', 'healthy', OLD);

      const pass = await checkAllKeys({ minSpacingMs: 0 });

      expect(pass.checkedKeyIds.sort()).toEqual([ainative, groq].sort());
      expect(pass.skippedKeyIds).toEqual([]);
    }
  });

  it('parsing: case/space-insensitive, unknown names ignored, other platforms unaffected', async () => {
    // ' AINative , groq ' opts both out despite case and spacing.
    process.env.HEALTH_CHECK_OPT_OUT_PLATFORMS = ' AINative , groq ';
    const ainative = seedKey('ainative', 'healthy', OLD);
    const groq = seedKey('groq', 'healthy', OLD);
    let pass = await checkAllKeys({ minSpacingMs: 0 });
    expect(pass.checkedKeyIds).toEqual([]);
    expect(pass.skippedKeyIds.sort()).toEqual([ainative, groq].sort());

    // An unknown platform name changes nothing.
    process.env.HEALTH_CHECK_OPT_OUT_PLATFORMS = 'nosuchplatform';
    pass = await checkAllKeys({ minSpacingMs: 0 });
    expect(pass.checkedKeyIds.sort()).toEqual([ainative, groq].sort());

    // Opting out a different platform leaves AINative on the schedule.
    ageKey(ainative, OLD);
    ageKey(groq, OLD);
    process.env.HEALTH_CHECK_OPT_OUT_PLATFORMS = 'groq';
    pass = await checkAllKeys({ minSpacingMs: 0 });
    expect(pass.checkedKeyIds).toEqual([ainative]);
    expect(pass.skippedKeyIds).toEqual([groq]);

    expect(healthCheckOptOutPlatforms()).toEqual(new Set(['groq']));
    expect(isHealthCheckOptedOut('GROQ')).toBe(true);
    expect(isHealthCheckOptedOut('ainative')).toBe(false);
  });

  it('skipped passes leave routing status untouched (healthy and unknown stay routable)', async () => {
    process.env.HEALTH_CHECK_OPT_OUT_PLATFORMS = 'ainative';
    const healthy = seedKey('ainative', 'healthy', OLD);
    const unknown = seedKey('ainative', 'unknown', OLD);
    const invalid = seedKey('ainative', 'invalid', OLD);

    const pass = await checkAllKeys({ minSpacingMs: 0 });

    expect(pass.checkedKeyIds).toEqual([]);
    expect(statusOf(healthy)).toBe('healthy');
    expect(statusOf(unknown)).toBe('unknown');
    expect(statusOf(invalid)).toBe('invalid');
    expect(probedPlatforms).toEqual([]);
  });
});
