import { describe, it, expect, vi } from 'vitest';
import {
  isTransportError,
  classifyProcessError,
  handleProcessError,
  isBrokenPipeWrite,
  guardStdio,
  isGatewayAbortError,
  parseExitOnUnhandledRejection,
} from '../../lib/process-safety-net.js';
import { EventEmitter } from 'node:events';
import type { SafetyNetHooks } from '../../lib/process-safety-net.js';

describe('isTransportError', () => {
  it('matches Node socket error codes', () => {
    expect(isTransportError(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))).toBe(true);
    expect(isTransportError(Object.assign(new Error('x'), { code: 'ETIMEDOUT' }))).toBe(true);
    expect(isTransportError(Object.assign(new Error('x'), { code: 'EPIPE' }))).toBe(true);
  });

  it('matches undici codes nested under err.cause (the late-error shape)', () => {
    const err = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
    });
    expect(isTransportError(err)).toBe(true);
  });

  it('matches by message hint when no code is present', () => {
    expect(isTransportError(new Error('terminated'))).toBe(true);
    expect(isTransportError(new TypeError('fetch failed'))).toBe(true);
    expect(isTransportError(new Error('socket hang up'))).toBe(true);
  });

  it('does NOT match genuine programming bugs', () => {
    expect(isTransportError(new TypeError("Cannot read properties of undefined (reading 'x')"))).toBe(false);
    expect(isTransportError(Object.assign(new Error('assert'), { code: 'ERR_ASSERTION' }))).toBe(false);
    expect(isTransportError(new RangeError('Maximum call stack size exceeded'))).toBe(false);
  });

  it('handles null / undefined / cyclic causes safely', () => {
    expect(isTransportError(null)).toBe(false);
    expect(isTransportError(undefined)).toBe(false);
    const a: any = new Error('loop');
    a.cause = a; // cycle
    expect(isTransportError(a)).toBe(false);
  });
});

describe('classifyProcessError', () => {
  it('swallows transport errors and is fatal for everything else', () => {
    expect(classifyProcessError(Object.assign(new Error('x'), { code: 'ECONNRESET' }))).toBe('swallow');
    expect(classifyProcessError(new Error('real bug'))).toBe('fatal');
  });
});

describe('installProcessSafetyNet', () => {
  it('skips process.on registration when hasProcessHooks is false', async () => {
    vi.resetModules();
    const spy = vi.spyOn(process, 'on');
    const { installProcessSafetyNet } = await import('../../lib/process-safety-net.js');
    installProcessSafetyNet({ hasProcessHooks: false } satisfies SafetyNetHooks);
    expect(spy).not.toHaveBeenCalledWith('uncaughtException', expect.any(Function));
    expect(spy).not.toHaveBeenCalledWith('unhandledRejection', expect.any(Function));
    spy.mockRestore();
    vi.resetModules();
  });
});

describe('handleProcessError', () => {
  it('swallows a transport error without exiting', () => {
    const exit = vi.fn();
    const log = vi.fn();
    const decision = handleProcessError('uncaughtException', Object.assign(new Error('x'), { code: 'ECONNRESET' }), { exit, log });
    expect(decision).toBe('swallow');
    expect(exit).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledOnce();
  });

  it('exits(1) on a genuine uncaught exception, preserving fail-fast', () => {
    const exit = vi.fn();
    const log = vi.fn();
    const decision = handleProcessError('uncaughtException', new TypeError('boom'), { exit, log });
    expect(decision).toBe('fatal');
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  // Bug 7: one stray rejected promise used to exit the whole gateway and drop
  // every agent's open stream. A rejection is now logged and the process lives.
  it('logs a genuine unhandled rejection and keeps the process running', () => {
    const exit = vi.fn();
    const log = vi.fn();
    const err = new TypeError('boom');
    const decision = handleProcessError('unhandledRejection', err, { exit, log });
    expect(decision).toBe('logged');
    expect(exit).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('unhandledRejection'), err);
  });

  it('exits(1) on an unhandled rejection when exitOnUnhandledRejection opts back in', () => {
    const exit = vi.fn();
    const decision = handleProcessError('unhandledRejection', new TypeError('boom'), { exit, log: vi.fn(), exitOnUnhandledRejection: true });
    expect(decision).toBe('fatal');
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("never exits on the gateway's own abort/timeout rejections, even with the opt-in", () => {
    const clientAbort = Object.assign(new Error('client disconnected — upstream request canceled'), { clientAbort: true });
    const hedgeAbort = Object.assign(new Error('fallback time budget expired — upstream request canceled'), { hedgeAbort: true });
    const wrapped = Object.assign(new Error('stream failed'), { cause: hedgeAbort });
    const domAbort = new DOMException('This operation was aborted', 'AbortError');
    const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    const messageOnly = new Error('client disconnected — upstream request canceled');
    for (const err of [clientAbort, hedgeAbort, wrapped, domAbort, timeout, messageOnly]) {
      const exit = vi.fn();
      expect(handleProcessError('unhandledRejection', err, { exit, log: vi.fn(), exitOnUnhandledRejection: true })).toBe('swallow');
      expect(exit).not.toHaveBeenCalled();
    }
  });

  it('keeps uncaughtException fail-fast for abort-shaped errors (unchanged)', () => {
    const exit = vi.fn();
    const err = Object.assign(new Error('client disconnected — upstream request canceled'), { clientAbort: true });
    expect(handleProcessError('uncaughtException', err, { exit, log: vi.fn() })).toBe('fatal');
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });
});

describe('isGatewayAbortError', () => {
  it('matches the gateway abort markers, AbortError/TimeoutError names and their messages', () => {
    expect(isGatewayAbortError(Object.assign(new Error('x'), { clientAbort: true }))).toBe(true);
    expect(isGatewayAbortError(Object.assign(new Error('x'), { cause: Object.assign(new Error('y'), { hedgeAbort: true }) }))).toBe(true);
    expect(isGatewayAbortError(new DOMException('aborted', 'AbortError'))).toBe(true);
    expect(isGatewayAbortError(new Error('fallback time budget expired — upstream request canceled'))).toBe(true);
  });

  it('does not match ordinary bugs', () => {
    expect(isGatewayAbortError(new TypeError("Cannot read properties of undefined (reading 'x')"))).toBe(false);
    expect(isGatewayAbortError(null)).toBe(false);
  });
});

describe('FREELLMAPI_EXIT_ON_UNHANDLED_REJECTION', () => {
  it('parses true/1/yes as on and anything else as off', () => {
    expect(parseExitOnUnhandledRejection('true')).toBe(true);
    expect(parseExitOnUnhandledRejection(' YES ')).toBe(true);
    expect(parseExitOnUnhandledRejection('1')).toBe(true);
    expect(parseExitOnUnhandledRejection(undefined)).toBe(false);
    expect(parseExitOnUnhandledRejection('false')).toBe(false);
    expect(parseExitOnUnhandledRejection('')).toBe(false);
  });

  async function installedRejectionHandler(env: string | undefined, exit: (code: number) => void) {
    vi.resetModules();
    const prev = process.env.FREELLMAPI_EXIT_ON_UNHANDLED_REJECTION;
    if (env === undefined) delete process.env.FREELLMAPI_EXIT_ON_UNHANDLED_REJECTION;
    else process.env.FREELLMAPI_EXIT_ON_UNHANDLED_REJECTION = env;
    const handlers: Record<string, (arg: unknown) => void> = {};
    const onSpy = vi.spyOn(process, 'on').mockImplementation(((event: string, fn: (arg: unknown) => void) => {
      handlers[event] = fn;
      return process;
    }) as typeof process.on);
    const stdioOn = [vi.spyOn(process.stdout, 'on'), vi.spyOn(process.stderr, 'on')];
    try {
      const mod = await import('../../lib/process-safety-net.js');
      mod.installProcessSafetyNet({ exit, log: vi.fn() });
    } finally {
      onSpy.mockRestore();
      for (const s of stdioOn) s.mockRestore();
      if (prev === undefined) delete process.env.FREELLMAPI_EXIT_ON_UNHANDLED_REJECTION;
      else process.env.FREELLMAPI_EXIT_ON_UNHANDLED_REJECTION = prev;
      vi.resetModules();
    }
    return handlers.unhandledRejection!;
  }

  it('the installed handler keeps the process alive by default', async () => {
    const exit = vi.fn();
    const handler = await installedRejectionHandler(undefined, exit);
    handler(new Error('degradation update failed'));
    expect(exit).not.toHaveBeenCalled();
  });

  it('the installed handler exits(1) when the env var is true', async () => {
    const exit = vi.fn();
    const handler = await installedRejectionHandler('true', exit);
    handler(new Error('degradation update failed'));
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });
});

describe('dead stdio', () => {
  const epipeWrite = () => Object.assign(new Error('write EPIPE'), { code: 'EPIPE', syscall: 'write' });

  it('swallows a broken-pipe write without logging it (logging would write to the same dead pipe)', () => {
    const log = vi.fn();
    const exit = vi.fn();
    expect(isBrokenPipeWrite(epipeWrite())).toBe(true);
    expect(handleProcessError('uncaughtException', epipeWrite(), { log, exit })).toBe('swallow');
    expect(log).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it('still logs other swallowed transport errors', () => {
    const log = vi.fn();
    handleProcessError('uncaughtException', Object.assign(new Error('x'), { code: 'EPIPE', syscall: 'read' }), { log, exit: vi.fn() });
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('guardStdio drops dead-pipe stream errors and rethrows anything else', () => {
    const stream = new EventEmitter();
    guardStdio([stream]);
    expect(() => stream.emit('error', epipeWrite())).not.toThrow();
    expect(() => stream.emit('error', Object.assign(new Error('gone'), { code: 'ERR_STREAM_DESTROYED' }))).not.toThrow();
    expect(() => stream.emit('error', Object.assign(new Error('odd'), { code: 'EACCES' }))).toThrow('odd');
  });
});
