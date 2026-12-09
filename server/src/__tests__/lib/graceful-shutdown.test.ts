import { EventEmitter } from 'node:events';
import http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installGracefulShutdown, shutdownDrainTimeoutMs, DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS } from '../../lib/graceful-shutdown.js';

function fakeProcess() {
  const emitter = new EventEmitter();
  const exit = vi.fn();
  return { proc: { once: emitter.once.bind(emitter), exit } as any, emitter, exit };
}

describe('shutdownDrainTimeoutMs', () => {
  it('defaults to 120 s when unset, blank or invalid', () => {
    expect(DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS).toBe(120_000);
    expect(shutdownDrainTimeoutMs({})).toBe(120_000);
    expect(shutdownDrainTimeoutMs({ SHUTDOWN_DRAIN_TIMEOUT_MS: '' })).toBe(120_000);
    expect(shutdownDrainTimeoutMs({ SHUTDOWN_DRAIN_TIMEOUT_MS: 'later' })).toBe(120_000);
    expect(shutdownDrainTimeoutMs({ SHUTDOWN_DRAIN_TIMEOUT_MS: '-1' })).toBe(120_000);
  });

  it('reads a number; 0 means exit without waiting', () => {
    expect(shutdownDrainTimeoutMs({ SHUTDOWN_DRAIN_TIMEOUT_MS: '8000' })).toBe(8000);
    expect(shutdownDrainTimeoutMs({ SHUTDOWN_DRAIN_TIMEOUT_MS: '0' })).toBe(0);
  });
});

describe('installGracefulShutdown', () => {
  afterEach(() => {
    vi.useRealTimers();
    delete process.env.SHUTDOWN_DRAIN_TIMEOUT_MS;
  });

  // Bug 8: an agent's stream that needs longer than the old 8 s still finishes.
  it('waits up to 120 s by default for in-flight requests', async () => {
    vi.useFakeTimers();
    const busy = { close: vi.fn(), closeIdleConnections: vi.fn() } as unknown as http.Server;
    const { proc, emitter, exit } = fakeProcess();
    installGracefulShutdown({ servers: () => [busy], closeDb: vi.fn(), proc, logger: { log: vi.fn(), error: vi.fn() } });

    emitter.emit('SIGTERM');
    vi.advanceTimersByTime(8_000);
    expect(exit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(119_999 - 8_000);
    expect(exit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('SHUTDOWN_DRAIN_TIMEOUT_MS sets the drain window', async () => {
    vi.useFakeTimers();
    process.env.SHUTDOWN_DRAIN_TIMEOUT_MS = '30000';
    const busy = { close: vi.fn(), closeIdleConnections: vi.fn() } as unknown as http.Server;
    const { proc, emitter, exit } = fakeProcess();
    installGracefulShutdown({ servers: () => [busy], closeDb: vi.fn(), proc, logger: { log: vi.fn(), error: vi.fn() } });

    emitter.emit('SIGTERM');
    vi.advanceTimersByTime(29_999);
    expect(exit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('closes the server and the database on SIGTERM, then exits 0', async () => {
    const server = http.createServer((_req, res) => res.end('ok'));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { proc, emitter, exit } = fakeProcess();
    const closeDb = vi.fn();
    installGracefulShutdown({ servers: () => [server], closeDb, proc, logger: { log: vi.fn(), error: vi.fn() } });

    emitter.emit('SIGTERM');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    expect(closeDb).toHaveBeenCalledTimes(1);
    expect(server.listening).toBe(false);
  });

  it('exits non-zero when a request outlives the grace period', async () => {
    vi.useFakeTimers();
    const stuck = { close: vi.fn(), closeIdleConnections: vi.fn() } as unknown as http.Server;
    const { proc, emitter, exit } = fakeProcess();
    installGracefulShutdown({ servers: () => [stuck], closeDb: vi.fn(), proc, graceMs: 500, logger: { log: vi.fn(), error: vi.fn() } });

    emitter.emit('SIGINT');
    expect(exit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(500);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('handles the second signal of a double Ctrl-C only once', async () => {
    const { proc, emitter, exit } = fakeProcess();
    const closeDb = vi.fn();
    installGracefulShutdown({ servers: () => [], closeDb, proc, logger: { log: vi.fn(), error: vi.fn() } });
    emitter.emit('SIGTERM');
    emitter.emit('SIGINT');
    expect(closeDb).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
  });
});
