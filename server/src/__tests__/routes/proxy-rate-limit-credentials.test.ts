// Bug 1: every coding agent on this machine reaches the gateway from
// 127.0.0.1, and the proxy limiter keyed its one 120 RPM bucket by IP, so the
// agents (and any client stuck on a wrong key) starved each other. Valid
// credentials now count per credential; only a missing or invalid key counts
// per IP, and loopback skips that IP limit.
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import type { Express, Request } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { mintClientProfileKey, hashClientProfileKey } from '../../lib/system-prompt.js';
import { mintUrlToken } from '../../services/url-tokens.js';
import { proxyCredentialBucket, isLightProxyRequest } from '../../middleware/rateLimit.js';

const ENV = ['PROXY_RATE_LIMIT_RPM', 'PROXY_RATE_LIMIT_UNAUTH_RPM', 'PROXY_RATE_LIMIT_LIGHT_RPM', 'PROXY_RATE_LIMIT_EXEMPT_LOOPBACK'];
// A same-host reverse proxy relaying a remote client: the socket is loopback,
// the nearest hop is not, so the request is not local (lib/loopback.ts).
const REMOTE = { 'X-Forwarded-For': '203.0.113.9' };

async function withServer<T>(app: Express, fn: (call: (path: string, init?: { method?: string; headers?: Record<string, string>; body?: unknown }) => Promise<{ status: number; limit: string | null }>) => Promise<T>): Promise<T> {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const { port } = server.address() as { port: number };
  try {
    return await fn(async (path, init = {}) => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: init.method ?? 'POST',
        headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) },
        body: init.method === 'GET' ? undefined : JSON.stringify(init.body ?? { messages: 'not-an-array' }),
      });
      await res.text();
      return { status: res.status, limit: res.headers.get('x-ratelimit-limit') };
    });
  } finally {
    server.close();
  }
}

function insertProfile(name: string): string {
  const key = mintClientProfileKey();
  const { encrypted, iv, authTag } = encrypt(key);
  getDb().prepare('INSERT INTO client_profiles (name, token_hash, encrypted_key, iv, auth_tag, enabled) VALUES (?,?,?,?,?,1)')
    .run(name, hashClientProfileKey(key), encrypted, iv, authTag);
  return key;
}

const bearer = (key: string) => ({ Authorization: `Bearer ${key}` });

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
});

afterEach(() => {
  for (const name of ENV) delete process.env[name];
});

describe('proxy rate limit by credential (Bug 1)', () => {
  it('5 different valid credentials from 127.0.0.1 each get their own budget', async () => {
    process.env.PROXY_RATE_LIMIT_RPM = '2';
    const app = createApp();
    const urlA = mintUrlToken('agent-a').token;
    const urlB = mintUrlToken('agent-b').token;
    const credentials: Array<{ path: string; headers: Record<string, string> }> = [
      { path: '/v1/chat/completions', headers: bearer(getUnifiedApiKey()) },
      { path: '/v1/chat/completions', headers: bearer(insertProfile('codex')) },
      { path: '/v1/chat/completions', headers: { 'x-api-key': insertProfile('claude-code') } },
      { path: `/v1/t/${urlA}/chat/completions`, headers: {} },
      { path: `/v1/t/${urlB}/chat/completions`, headers: {} },
    ];
    await withServer(app, async call => {
      // 10 requests from one IP: the old per-IP limiter answered 429 from the 3rd.
      for (let round = 0; round < 2; round++) {
        for (const c of credentials) {
          const res = await call(c.path, { headers: c.headers });
          expect(res.status).not.toBe(429);
          expect(res.limit).toBe('2');
        }
      }
      for (const c of credentials) {
        expect((await call(c.path, { headers: c.headers })).status).toBe(429);
      }
    });
  });

  it('missing and invalid keys are still limited per IP, without touching a valid key', async () => {
    process.env.PROXY_RATE_LIMIT_RPM = '3';
    process.env.PROXY_RATE_LIMIT_UNAUTH_RPM = '2';
    const app = createApp();
    await withServer(app, async call => {
      expect((await call('/v1/chat/completions', { headers: { ...REMOTE, ...bearer('freellmapi-wrong') } })).status).toBe(401);
      expect((await call('/v1/chat/completions', { headers: REMOTE })).status).toBe(401);
      const limited = await call('/v1/chat/completions', { headers: { ...REMOTE, ...bearer('freellmapi-wrong') } });
      expect(limited.status).toBe(429);
      expect(limited.limit).toBe('2');
      // Model listing is no way around it: an unauthenticated caller stays on the IP bucket.
      expect((await call('/v1/models', { method: 'GET', headers: REMOTE })).status).toBe(429);
      // The owner's agents on the same address keep their own budget.
      const valid = await call('/v1/chat/completions', { headers: { ...REMOTE, ...bearer(getUnifiedApiKey()) } });
      expect(valid.status).not.toBe(429);
      expect(valid.limit).toBe('3');
    });
  });

  it('loopback peers skip the IP limit unless PROXY_RATE_LIMIT_EXEMPT_LOOPBACK=false', async () => {
    process.env.PROXY_RATE_LIMIT_RPM = '2';
    await withServer(createApp(), async call => {
      for (let i = 0; i < 5; i++) {
        expect((await call('/v1/chat/completions', { headers: bearer('freellmapi-wrong') })).status).toBe(401);
      }
    });
    process.env.PROXY_RATE_LIMIT_EXEMPT_LOOPBACK = 'false';
    await withServer(createApp(), async call => {
      expect((await call('/v1/chat/completions', { headers: bearer('freellmapi-wrong') })).status).toBe(401);
      expect((await call('/v1/chat/completions', { headers: bearer('freellmapi-wrong') })).status).toBe(401);
      expect((await call('/v1/chat/completions', { headers: bearer('freellmapi-wrong') })).status).toBe(429);
    });
  });

  it('model listing and token counting use their own bucket, not the chat budget', async () => {
    process.env.PROXY_RATE_LIMIT_RPM = '2';
    process.env.PROXY_RATE_LIMIT_LIGHT_RPM = '4';
    const key = getUnifiedApiKey();
    await withServer(createApp(), async call => {
      const countTokens = { headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, body: { model: 'auto', messages: [{ role: 'user', content: 'hi' }] } };
      const light = [
        await call('/v1/models', { method: 'GET', headers: bearer(key) }),
        await call('/v1/models', { method: 'GET', headers: bearer(key) }),
        await call('/v1/messages/count_tokens', countTokens),
        await call('/v1/messages/count_tokens', countTokens),
      ];
      for (const res of light) {
        expect(res.status).not.toBe(429);
        expect(res.limit).toBe('4');
      }
      expect((await call('/v1/models', { method: 'GET', headers: bearer(key) })).status).toBe(429);
      // The chat budget is untouched by all of that.
      expect((await call('/v1/chat/completions', { headers: bearer(key) })).status).not.toBe(429);
      expect((await call('/v1/chat/completions', { headers: bearer(key) })).status).not.toBe(429);
      expect((await call('/v1/chat/completions', { headers: bearer(key) })).status).toBe(429);
    });
  });

  it('reads Gemini ?key= only where asked, and classifies light paths', () => {
    const req = (over: Partial<Request>) => ({ params: {}, headers: {}, query: {}, method: 'POST', originalUrl: '/', ...over }) as unknown as Request;
    const gemini = req({ query: { key: getUnifiedApiKey() } as any });
    expect(proxyCredentialBucket(gemini, { queryKey: true })).toBe('unified');
    expect(proxyCredentialBucket(gemini)).toBeNull();
    expect(proxyCredentialBucket(req({ headers: { authorization: 'Bearer nope' } }))).toBeNull();

    expect(isLightProxyRequest(req({ method: 'GET', originalUrl: '/v1/models' }))).toBe(true);
    expect(isLightProxyRequest(req({ method: 'GET', originalUrl: '/v1/models/groq/compound-mini?x=1' }))).toBe(true);
    expect(isLightProxyRequest(req({ originalUrl: '/v1/messages/count_tokens' }))).toBe(true);
    expect(isLightProxyRequest(req({ originalUrl: '/v1beta/models/gemini-2.5-flash:countTokens' }))).toBe(true);
    expect(isLightProxyRequest(req({ method: 'GET', originalUrl: '/api/tags' }))).toBe(true);
    expect(isLightProxyRequest(req({ originalUrl: '/v1/chat/completions' }))).toBe(false);
    expect(isLightProxyRequest(req({ originalUrl: '/v1beta/models/gemini-2.5-flash:generateContent' }))).toBe(false);
  });
});
