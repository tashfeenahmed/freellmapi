import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { startRetentionSweep, RETENTION_SWEEP_INTERVAL_MS } from '../../services/request-retention.js';
import type { Scheduler } from '../../lib/scheduler.js';

// Retention used to run only from the request path (logRequest), so a server
// that proxies nothing never pruned server_logs, quota observations or the
// other bounded logs that health passes and console capture keep writing.
// startRetentionSweep runs the same prune from a scheduled tick.

function makeScheduler() {
  const every: { ms: number; fn: () => void | Promise<void> }[] = [];
  let cancelled = 0;
  const scheduler: Scheduler = {
    every(ms, fn) {
      every.push({ ms, fn });
      return () => { cancelled++; };
    },
    after() {
      throw new Error('not used');
    },
  };
  return { scheduler, every, cancelled: () => cancelled };
}

function countServerLogs(): number {
  return (getDb().prepare('SELECT COUNT(*) AS n FROM server_logs').get() as { n: number }).n;
}

describe('scheduled retention sweep', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    delete process.env.SERVER_LOGS_RETENTION_DAYS;
    delete process.env.SERVER_LOGS_MAX_ROWS;
    initDb(':memory:');
    getDb().prepare('DELETE FROM server_logs').run();
    // Later than any time another test may have pushed the 60s gate to.
    vi.useFakeTimers({ toFake: ['Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('registers one job on the scheduler and does no work at registration', () => {
    const { scheduler, every } = makeScheduler();
    vi.setSystemTime(new Date('2031-01-10T00:00:00Z'));
    getDb().prepare(`INSERT INTO server_logs (level, source, message, created_at_ms) VALUES ('warn', 'test', 'old', ?)`)
      .run(Date.parse('2031-01-01T00:00:00Z'));

    startRetentionSweep(scheduler);

    expect(every).toHaveLength(1);
    expect(every[0].ms).toBe(RETENTION_SWEEP_INTERVAL_MS);
    // Boot stays quiet: the first prune waits for the first tick.
    expect(countServerLogs()).toBe(1);
  });

  it('prunes old server_logs on a tick with no request logged', async () => {
    const { scheduler, every } = makeScheduler();
    vi.setSystemTime(new Date('2032-01-10T00:00:00Z'));
    const insert = getDb().prepare(`INSERT INTO server_logs (level, source, message, created_at_ms) VALUES ('error', 'test', ?, ?)`);
    insert.run('older than 7 days', Date.parse('2032-01-01T00:00:00Z'));
    insert.run('recent', Date.parse('2032-01-09T00:00:00Z'));

    startRetentionSweep(scheduler);
    await every[0].fn();

    const rows = getDb().prepare('SELECT message FROM server_logs').all() as Array<{ message: string }>;
    expect(rows.map(r => r.message)).toEqual(['recent']);
  });

  it('shares the 60s gate with the request path: a second tick inside the window does nothing', async () => {
    const { scheduler, every } = makeScheduler();
    vi.setSystemTime(new Date('2033-01-10T00:00:00Z'));
    startRetentionSweep(scheduler);
    await every[0].fn();

    getDb().prepare(`INSERT INTO server_logs (level, source, message, created_at_ms) VALUES ('warn', 'test', 'old', ?)`)
      .run(Date.parse('2033-01-01T00:00:00Z'));
    vi.setSystemTime(new Date('2033-01-10T00:00:30Z'));
    await every[0].fn();
    expect(countServerLogs()).toBe(1);

    vi.setSystemTime(new Date('2033-01-10T00:01:01Z'));
    await every[0].fn();
    expect(countServerLogs()).toBe(0);
  });

  it('a failing prune does not throw out of the tick', async () => {
    const { scheduler, every } = makeScheduler();
    vi.setSystemTime(new Date('2034-01-10T00:00:00Z'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    getDb().close();
    try {
      startRetentionSweep(scheduler);
      expect(() => every[0].fn()).not.toThrow();
      expect(error).toHaveBeenCalled();
    } finally {
      error.mockRestore();
      initDb(':memory:');
    }
  });

  it('returns the scheduler cancel handle', () => {
    const { scheduler, cancelled } = makeScheduler();
    const stop = startRetentionSweep(scheduler);
    stop();
    expect(cancelled()).toBe(1);
  });
});
