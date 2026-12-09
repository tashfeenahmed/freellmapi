import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { streamKeepaliveMs, startStreamKeepalive, keepalivePinger, DEFAULT_KEEPALIVE_MS } from '../../lib/stream-keepalive.js';

// #1642: SSE keep-alive pings for the uncommitted streaming window. The
// helper carries the env parsing and the timer lifecycle; the route pumps
// wire it to a real response (covered by proxy-stream-keepalive.test.ts).

describe('streamKeepaliveMs (#1642)', () => {
  // Bug 6: on by default now that an attempt can fail over after a ping.
  it('defaults to 15s when STREAM_KEEPALIVE_MS is unset or blank', () => {
    expect(DEFAULT_KEEPALIVE_MS).toBe(15000);
    expect(streamKeepaliveMs({})).toBe(15000);
    expect(streamKeepaliveMs({ STREAM_KEEPALIVE_MS: '' })).toBe(15000);
    expect(streamKeepaliveMs({ STREAM_KEEPALIVE_MS: '   ' })).toBe(15000);
  });

  it('0 turns it off; negatives and garbage keep the default', () => {
    expect(streamKeepaliveMs({ STREAM_KEEPALIVE_MS: '0' })).toBe(0);
    expect(streamKeepaliveMs({ STREAM_KEEPALIVE_MS: '-5' })).toBe(15000);
    expect(streamKeepaliveMs({ STREAM_KEEPALIVE_MS: 'abc' })).toBe(15000);
    expect(streamKeepaliveMs({ STREAM_KEEPALIVE_MS: 'Infinity' })).toBe(15000);
  });

  it('accepts a positive interval and floors it at 1s', () => {
    expect(streamKeepaliveMs({ STREAM_KEEPALIVE_MS: '15000' })).toBe(15000);
    expect(streamKeepaliveMs({ STREAM_KEEPALIVE_MS: '1e9' })).toBe(1e9);
    expect(streamKeepaliveMs({ STREAM_KEEPALIVE_MS: '5' })).toBe(1000);
    expect(streamKeepaliveMs({ STREAM_KEEPALIVE_MS: '2500.7' })).toBe(2500);
  });
});

describe('startStreamKeepalive (#1642)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('does nothing when the interval is 0 (no timer is created)', () => {
    const keepalive = vi.fn();
    const stop = startStreamKeepalive(0, () => false, keepalive);
    vi.advanceTimersByTime(10_000);
    expect(keepalive).not.toHaveBeenCalled();
    expect(() => stop()).not.toThrow();
  });

  it('fires on each tick until the attempt settles', () => {
    let done = false;
    const keepalive = vi.fn();
    startStreamKeepalive(1000, () => done, keepalive);
    vi.advanceTimersByTime(3500);
    expect(keepalive).toHaveBeenCalledTimes(3);
    done = true;
    vi.advanceTimersByTime(5000);
    expect(keepalive).toHaveBeenCalledTimes(3);
  });

  it('stops after a write failure (dead socket)', () => {
    const keepalive = vi.fn(() => { throw new Error('socket gone'); });
    startStreamKeepalive(1000, () => false, keepalive);
    vi.advanceTimersByTime(5000);
    expect(keepalive).toHaveBeenCalledTimes(1);
  });

  it('stop() is idempotent and prevents further ticks', () => {
    const keepalive = vi.fn();
    const stop = startStreamKeepalive(1000, () => false, keepalive);
    vi.advanceTimersByTime(1500);
    expect(keepalive).toHaveBeenCalledTimes(1);
    stop();
    stop();
    vi.advanceTimersByTime(5000);
    expect(keepalive).toHaveBeenCalledTimes(1);
  });
});

describe('keepalivePinger (Bug 6)', () => {
  it('writes at most once a second, and never when off or done', () => {
    let t = 0;
    let done = false;
    const writes: number[] = [];
    const ping = keepalivePinger(15000, () => done, () => writes.push(t), () => t);
    ping(); // t=0
    t = 400; ping(); // throttled
    t = 1000; ping();
    t = 1500; ping(); // throttled
    expect(writes).toEqual([0, 1000]);
    done = true;
    t = 5000; ping();
    expect(writes).toEqual([0, 1000]);
    const off: number[] = [];
    keepalivePinger(0, () => false, () => off.push(1))();
    expect(off).toEqual([]);
  });

  it('lets a write failure propagate so the interval stops', () => {
    const ping = keepalivePinger(1000, () => false, () => { throw new Error('socket gone'); });
    expect(() => ping()).toThrow('socket gone');
  });
});
