import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkLoopback, logLoopbackState, type LoopbackState } from '../loopback-check.js';

afterEach(() => vi.restoreAllMocks());

describe('checkLoopback', () => {
  it('passes on a computer whose loopback works', async () => {
    expect(await checkLoopback()).toBe('ok');
  });

  it('finds a connection that delivers only the first message', async () => {
    expect(await checkLoopback(200, (socket) => socket.once('data', (data) => socket.write(data)))).toBe('stalls');
  });

  it('tells a stall apart from a connection where nothing arrives', async () => {
    expect(await checkLoopback(200, (socket) => socket.resume())).toBe('blocked');
    expect(await checkLoopback(200, (socket) => socket.destroy())).toBe('blocked');
  });
});

describe('logLoopbackState', () => {
  const run = async (...states: LoopbackState[]) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const check = vi.fn(async () => states.shift()!);
    await logLoopbackState(check);
    return { checks: check.mock.calls.length, log: String(log.mock.calls), warn: String(warn.mock.calls) };
  };

  it('does not report one slow answer as a fault', async () => {
    expect(await run('stalls', 'ok')).toMatchObject({ checks: 2, log: expect.stringContaining('work'), warn: '' });
  });

  it('points to the fix when messages are lost twice', async () => {
    const { checks, warn } = await run('stalls', 'stalls');
    expect(checks).toBe(2);
    expect(warn).toContain('docs/en/troubleshooting/01-common-issues.md');
  });
});
