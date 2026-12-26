import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';

// Mock the providers module BEFORE importing the service so the test never
// hits the network. Hoisting is handled by vi.mock at module level.
const validateKeyMock = vi.fn<() => Promise<boolean>>(async () => {
  throw new Error('mocked transport failure');
});

vi.mock('../../providers/index.js', () => ({
  resolveProvider: () => ({
    validateKey: validateKeyMock,
  }),
}));

// Imported lazily so the mock above is wired first.
const { checkKeyHealth, markKeyHealthyFromRequest, clearLastHealthyStampState } = await import('../../services/health.js');

// The crash watchdog (cron bff5ae167d28, every 12h) greps /tmp/freellmapi.log for
// "[Health] Key N (... transport error" to attribute transport failures to the
// responsible provider. The format is part of an implicit contract — a refactor
// that drops the leading "[Health] Key N (" prefix or removes the platform/base
// context will silently break attribution. These tests pin the format.

// The trailing "— status preserved as '<status>'" records that a transport error
// deliberately no longer demotes the key; the error message is captured up to it.
const ERROR_RE = /^\[Health\] Key (\d+) \(([^,]+), base=([^)]+)\) transport error: (.+?)(?: — status preserved as '(\w+)')?$/;

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
});

describe('checkKeyHealth transport-error log format', () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let lastKeyId = 1000;

  beforeEach(() => {
    validateKeyMock.mockReset();
    validateKeyMock.mockImplementation(async () => {
      throw new Error('mocked transport failure');
    });
    consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleSpy.mockRestore();
    errorSpy.mockRestore();
    vi.restoreAllMocks();
  });

  function seedKey(platform: string, baseUrl: string | null): number {
    const id = ++lastKeyId;
    const db = initDb(':memory:');
    // Use a real encrypt() call so decrypt() in production code succeeds and the
    // mocked validateKey is what throws — exercising the actual transport-error
    // catch path.
    const enc = encrypt('sk-test-fake-api-key-for-health-log-test');
    db.prepare(
      `INSERT INTO api_keys (id, platform, label, encrypted_key, iv, auth_tag, enabled, status, base_url)
       VALUES (?, ?, ?, ?, ?, ?, 1, 'healthy', ?)`,
    ).run(id, platform, `test-${platform}-${id}`, enc.encrypted, enc.iv, enc.authTag, baseUrl);
    return id;
  }

  function firstLine(): string {
    const call = consoleSpy.mock.calls[0];
    return String(call[0]) + (call.length > 1 ? ' ' + call.slice(1).map(String).join(' ') : '');
  }

  it('emits a single line including platform and base_url', async () => {
    const id = seedKey('openai-compat', 'https://api.example.com/v1');
    const status = await checkKeyHealth(id);
    // A transport error is evidence about the network, not the key: the prior
    // status is kept so the key stays routable (selectKeyForModel only accepts
    // 'healthy'/'unknown', so demoting here would silently drop its capacity).
    expect(status).toBe('healthy');
    const persisted = getDb().prepare('SELECT status FROM api_keys WHERE id = ?').get(id) as { status: string };
    expect(persisted.status).toBe('healthy');

    expect(consoleSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).not.toHaveBeenCalled();
    const line = firstLine();
    expect(line).toMatch(ERROR_RE);
    const m = line.match(ERROR_RE)!;
    expect(m[1]).toBe(String(id));
    expect(m[2]).toBe('openai-compat');
    expect(m[3]).toBe('https://api.example.com/v1');
    expect(m[4]).toBe('mocked transport failure');
    const row = getDb().prepare('SELECT last_health_error FROM api_keys WHERE id = ?').get(id) as { last_health_error: string };
    expect(row.last_health_error).toBe('mocked transport failure');
  });

  it('falls back to base=default when base_url is null', async () => {
    const id = seedKey('nvidia', null);
    const status = await checkKeyHealth(id);
    expect(status).toBe('healthy');

    const line = firstLine();
    expect(line).toMatch(ERROR_RE);
    const m = line.match(ERROR_RE)!;
    expect(m[2]).toBe('nvidia');
    expect(m[3]).toBe('default');
  });

  it('preserves the "[Health] Key N (" prefix that the 12h watchdog greps', async () => {
    const id = seedKey('cloudflare', null);
    await checkKeyHealth(id);
    const line = firstLine();
    // The cron regex in scripts/freellmapi-watchdog.sh is anchored on this prefix.
    expect(line.startsWith(`[Health] Key ${id} (`)).toBe(true);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('deduplicates repeated identical preserved-status warnings and logs again after recovery or error change', async () => {
    const id = seedKey('openai-compat', 'https://api.example.com/v1');

    // First transient failure logs once at warn level.
    await checkKeyHealth(id);
    expect(consoleSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).not.toHaveBeenCalled();

    // Repeated identical failure while preserving status is suppressed.
    await checkKeyHealth(id);
    expect(consoleSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).not.toHaveBeenCalled();

    // A different error message logs once.
    validateKeyMock.mockImplementationOnce(async () => {
      throw Object.assign(new Error('HTTP 429 rate limited'), { status: 429 });
    });
    await checkKeyHealth(id);
    expect(consoleSpy).toHaveBeenCalledTimes(2);
    expect(errorSpy).not.toHaveBeenCalled();

    // After recovery, the original error logs again if it recurs.
    validateKeyMock.mockResolvedValueOnce(true);
    expect(await checkKeyHealth(id)).toBe('healthy');

    await checkKeyHealth(id);
    expect(consoleSpy).toHaveBeenCalledTimes(3);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  // #2376 follow-up: a key whose probe is always inconclusive (Typhoon, Router9
  // on a 429) usually still serves traffic. A served request between two probes
  // says nothing new about the probe, so it must not re-arm the warning, or a
  // busy key writes one row per health cycle again.
  it('keeps the warning suppressed when the key serves a request between identical probes', async () => {
    const id = seedKey('openai-compat', 'https://api.example.com/v1');

    await checkKeyHealth(id);
    expect(consoleSpy).toHaveBeenCalledTimes(1);

    clearLastHealthyStampState();
    markKeyHealthyFromRequest(id);
    await checkKeyHealth(id);
    markKeyHealthyFromRequest(id);
    await checkKeyHealth(id);
    expect(consoleSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('logs again when a served request changes the key status', async () => {
    const id = seedKey('openai-compat', 'https://api.example.com/v1');
    getDb().prepare("UPDATE api_keys SET status = 'unknown' WHERE id = ?").run(id);

    await checkKeyHealth(id);
    expect(consoleSpy).toHaveBeenCalledTimes(1);
    expect(firstLine()).toContain("status preserved as 'unknown'");

    // The request promotes 'unknown' to 'healthy': a new state, so the next
    // inconclusive probe is reported once more.
    markKeyHealthyFromRequest(id);
    await checkKeyHealth(id);
    expect(consoleSpy).toHaveBeenCalledTimes(2);
    expect(String(consoleSpy.mock.calls[1]![0])).toContain("status preserved as 'healthy'");
  });
});
