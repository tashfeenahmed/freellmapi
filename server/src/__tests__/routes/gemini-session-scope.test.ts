import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';

// Record the session argument the Gemini route hands to sticky routing.
const { sessionArgs } = vi.hoisted(() => ({ sessionArgs: [] as unknown[] }));
vi.mock('../../routes/proxy.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../routes/proxy.js')>();
  return {
    ...actual,
    getStickyModel: (...args: Parameters<typeof actual.getStickyModel>) => {
      sessionArgs.push(args[1]);
      return actual.getStickyModel(...args);
    },
  };
});

import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { resetKeyLocalityCache } from '../../services/ratelimit.js';
import type { SessionScope } from '../../routes/proxy.js';

/**
 * The Gemini route used x-goog-request-id as the session id. By Google's
 * naming that header is unique per request (gemini-cli and the genai SDKs
 * don't send it at all), so a client that did send it started a new session
 * on every call. The route now uses the same session scope as the other
 * surfaces (Bug 2).
 */

async function generate(app: Express, headers: Record<string, string>) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const port = (server.address() as any).port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1beta/models/auto:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': getUnifiedApiKey(), ...headers },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'gemini session scope test' }] }] }),
    });
    await res.text();
    return res.status;
  } finally {
    server.close();
  }
}

describe('Gemini route session scope', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    const { encrypted, iv, authTag } = encrypt('test-groq');
    getDb().prepare(
      `INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled) VALUES ('groq', 'groq', ?, ?, ?, 'healthy', 1)`,
    ).run(encrypted, iv, authTag);
    resetKeyLocalityCache();
    app = createApp();
  });

  afterEach(() => {
    sessionArgs.length = 0;
    vi.restoreAllMocks();
  });

  function mockUpstream() {
    const origFetch = global.fetch;
    vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      const urlStr = typeof url === 'string' ? url : url.toString();
      if (/127\.0\.0\.1|localhost/.test(urlStr)) return origFetch(url as any, init);
      return new Response(JSON.stringify({
        id: 'c1', object: 'chat.completion', created: 1, model: 'm',
        choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
  }

  it('ignores x-goog-request-id: two requests of one conversation share a session', async () => {
    mockUpstream();
    expect(await generate(app, { 'x-goog-request-id': 'req-1' })).toBe(200);
    expect(await generate(app, { 'x-goog-request-id': 'req-2' })).toBe(200);
    expect(sessionArgs).toHaveLength(2);
    for (const arg of sessionArgs) {
      const scope = arg as SessionScope;
      expect(typeof scope).toBe('object');
      expect(scope.credential).toBe('unified');
      expect(scope.lane).toBe('main');
      expect(scope.session).toBeUndefined();
    }
  });

  it('still honours an explicit x-session-id', async () => {
    mockUpstream();
    expect(await generate(app, { 'x-session-id': 'sess-42', 'x-goog-request-id': 'req-3' })).toBe(200);
    expect((sessionArgs[0] as SessionScope).session).toBe('sess-42');
  });
});
