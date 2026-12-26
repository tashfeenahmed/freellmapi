import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import { getDb, initDb } from '../../db/index.js';
import { clientContextMiddleware } from '../../lib/client-context.js';
import { recordConsoleLine } from '../../lib/server-logs.js';
import { getRequestGroupId } from '../../routes/proxy.js';

// Every line that a request logs carries the id of that request (#2601).

function request(headers: Record<string, string> = {}): Request {
  return { headers, socket: { remoteAddress: '127.0.0.1' }, body: {} } as unknown as Request;
}

function run(req: Request, work: () => unknown): unknown {
  let result: unknown;
  clientContextMiddleware(req, {} as Response, (() => { result = work(); }) as NextFunction);
  return result;
}

function savedIds(): (string | null)[] {
  return (getDb().prepare('SELECT request_id FROM server_logs ORDER BY id').all() as { request_id: string | null }[]).map(r => r.request_id);
}

describe('request id on log lines', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    getDb().prepare('DELETE FROM server_logs').run();
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("uses the caller's X-Request-Id", () => {
    run(request({ 'x-request-id': 'caller-1' }), () => recordConsoleLine('warn', ['one']));
    expect(savedIds()).toEqual(['caller-1']);
  });

  it('generates one id and uses it for routing and for all lines, also after an await', async () => {
    const req = request();
    const id = await run(req, async () => {
      recordConsoleLine('warn', ['before']);
      await new Promise(resolve => setTimeout(resolve, 1));
      recordConsoleLine('error', ['after']);
      return getRequestGroupId(req);
    });
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(savedIds()).toEqual([id, id]);
  });

  it('keeps the ids of two requests apart, with client logging off too', async () => {
    vi.stubEnv('REQUEST_ANALYTICS_LOG_CLIENT', 'false');
    const both = ['a', 'b'].map(name => run(request({ 'x-request-id': name }), async () => {
      await new Promise(resolve => setTimeout(resolve, 1));
      recordConsoleLine('warn', [name]);
    }));
    await Promise.all(both);
    expect(savedIds()).toEqual(['a', 'b']);
  });

  it('leaves background lines without an id', () => {
    recordConsoleLine('warn', ['health check']);
    expect(savedIds()).toEqual([null]);
  });
});
