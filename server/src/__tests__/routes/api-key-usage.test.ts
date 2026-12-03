import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';

// Only routeRequest is mocked, so requests flow through the real auth, logging
// and aggregation path without provider keys (same approach as client-profiles).
const { mockRouteRequest } = vi.hoisted(() => ({ mockRouteRequest: vi.fn() }));
vi.mock('../../services/router.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/router.js')>();
  return { ...actual, routeRequest: mockRouteRequest };
});

import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey, regenerateUnifiedKey } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { hashClientProfileKey } from '../../lib/system-prompt.js';
import { getApiKeyPrefix, mintApiKey } from '../../lib/api-key-prefix.js';
import { mintDashboardToken } from '../helpers/auth.js';

const PROMPT_TOKENS = 3;
const COMPLETION_TOKENS = 1;

function fakeRoute() {
  return {
    provider: {
      name: 'fake',
      async chatCompletion() {
        return {
          id: 'c', object: 'chat.completion', created: 0, model: 'fake-model',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: PROMPT_TOKENS, completion_tokens: COMPLETION_TOKENS, total_tokens: 4 },
        };
      },
    },
    modelId: 'fake-model', modelDbId: 9999, apiKey: 'k', keyId: 1, platform: 'fake', displayName: 'Fake Model',
  };
}

async function call(
  app: Express,
  method: string,
  path: string,
  opts: { body?: unknown; token?: string } = {},
): Promise<{ status: number; body: any }> {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const { port } = server.address() as { port: number };
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
        ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  } finally {
    server.close();
  }
}

describe('API key prefix', () => {
  afterEach(() => { delete process.env.API_KEY_PREFIX; });

  it('defaults to vic_ and mints 48 hex chars after it', () => {
    expect(getApiKeyPrefix()).toBe('vic_');
    expect(mintApiKey()).toMatch(/^vic_[0-9a-f]{48}$/);
  });

  it('honors API_KEY_PREFIX', () => {
    process.env.API_KEY_PREFIX = 'acme-';
    expect(mintApiKey()).toMatch(/^acme-[0-9a-f]{48}$/);
  });

  it('rejects an unsafe API_KEY_PREFIX instead of minting broken keys', () => {
    process.env.API_KEY_PREFIX = 'bad prefix';
    expect(() => mintApiKey()).toThrow(/API_KEY_PREFIX/);
  });
});

describe('multiple API keys with per-key usage', () => {
  let app: Express;
  let dashToken: string;
  let unifiedKey: string;

  async function createKey(name: string): Promise<{ id: number; key: string }> {
    const { status, body } = await call(app, 'POST', '/api/client-profiles', { token: dashToken, body: { name } });
    expect(status).toBe(201);
    return body;
  }

  async function chat(token: string): Promise<number> {
    const { status } = await call(app, 'POST', '/v1/chat/completions', {
      token, body: { model: 'auto', messages: [{ role: 'user', content: 'hi' }] },
    });
    return status;
  }

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken('api-key-usage@example.com');
  });

  beforeEach(() => {
    mockRouteRequest.mockReset();
    mockRouteRequest.mockImplementation(() => fakeRoute());
    getDb().exec('DELETE FROM api_key_usage_hourly; DELETE FROM requests; DELETE FROM client_profiles;');
    unifiedKey = getUnifiedApiKey();
  });

  it('mints the unified key and client keys with the vic_ prefix', async () => {
    expect(getUnifiedApiKey()).toMatch(/^vic_[0-9a-f]{48}$/);
    expect(regenerateUnifiedKey()).toMatch(/^vic_[0-9a-f]{48}$/);
    const created = await createKey('mobile-app');
    expect(created.key).toMatch(/^vic_[0-9a-f]{48}$/);
  });

  it('keeps accepting client keys minted with the legacy sk-cp- prefix', async () => {
    const legacy = 'sk-cp-' + 'b'.repeat(48);
    const secret = encrypt(legacy);
    getDb().prepare(`INSERT INTO client_profiles (name, token_hash, encrypted_key, iv, auth_tag, enabled)
      VALUES ('legacy', ?, ?, ?, ?, 1)`).run(hashClientProfileKey(legacy), secret.encrypted, secret.iv, secret.authTag);
    expect(await chat(legacy)).toBe(200);
  });

  it('rejects an unknown vic_ key', async () => {
    expect(await chat('vic_' + 'f'.repeat(48))).toBe(401);
  });

  it('attributes each request to the key that made it and totals them', async () => {
    const a = await createKey('client-a');
    const b = await createKey('client-b');
    expect(await chat(a.key)).toBe(200);
    expect(await chat(a.key)).toBe(200);
    expect(await chat(unifiedKey)).toBe(200);

    const rows = getDb().prepare('SELECT client_api_key_id FROM requests ORDER BY id').all() as { client_api_key_id: number }[];
    expect(rows.map(r => r.client_api_key_id)).toEqual([a.id, a.id, 0]);

    const { status, body } = await call(app, 'GET', '/api/analytics/api-keys?range=24h', { token: dashToken });
    expect(status).toBe(200);
    const perCall = PROMPT_TOKENS + COMPLETION_TOKENS;
    expect(body.totals).toMatchObject({ requests: 3, successCount: 3, errorCount: 0, totalTokens: 3 * perCall });

    const byId = new Map<number, any>(body.keys.map((k: any) => [k.id, k]));
    expect(byId.get(a.id)).toMatchObject({
      kind: 'client', name: 'client-a', requests: 2, inputTokens: 2 * PROMPT_TOKENS, outputTokens: 2 * COMPLETION_TOKENS,
    });
    expect(byId.get(a.id).tokenShare).toBeCloseTo(2 / 3);
    expect(byId.get(0)).toMatchObject({ kind: 'unified', requests: 1, totalTokens: perCall });
    // Keys with no traffic are still listed, at zero.
    expect(byId.get(b.id)).toMatchObject({ requests: 0, totalTokens: 0, lastUsedHour: null });
    // Sorted by consumption.
    expect(body.keys[0].id).toBe(a.id);
    // The full key never leaks into the report.
    expect(JSON.stringify(body)).not.toContain(a.key);
  });

  it('keeps the history of a deleted key', async () => {
    const gone = await createKey('short-lived');
    expect(await chat(gone.key)).toBe(200);
    expect((await call(app, 'DELETE', `/api/client-profiles/${gone.id}`, { token: dashToken })).status).toBeLessThan(300);

    const { body } = await call(app, 'GET', '/api/analytics/api-keys?range=all', { token: dashToken });
    const row = body.keys.find((k: any) => k.id === gone.id);
    expect(row).toMatchObject({ deleted: true, requests: 1 });
    expect(body.totals.requests).toBe(1);
  });

  it('requires a dashboard session; an API key cannot read the report', async () => {
    expect((await call(app, 'GET', '/api/analytics/api-keys')).status).toBe(401);
    expect((await call(app, 'GET', '/api/analytics/api-keys', { token: unifiedKey })).status).toBe(401);
  });

  it('GET /v1/usage shows a client key only its own month-to-date usage', async () => {
    const a = await createKey('self-a');
    const b = await createKey('self-b');
    await chat(a.key);
    await chat(b.key);
    await chat(b.key);

    const { status, body } = await call(app, 'GET', '/v1/usage', { token: a.key });
    expect(status).toBe(200);
    expect(body.apiKey).toEqual({ id: a.id, name: 'self-a', kind: 'client' });
    expect(body).toMatchObject({ object: 'usage', requests: 1, totalTokens: PROMPT_TOKENS + COMPLETION_TOKENS });
    // Nothing about other clients or the provider accounts.
    expect(body.byApiKey).toBeUndefined();
    expect(body.byKey).toBeUndefined();
    expect(body.byPlatform).toBeUndefined();
  });

  it('GET /v1/usage with the unified key adds the per-API-key breakdown', async () => {
    const a = await createKey('breakdown-a');
    await chat(a.key);
    const { status, body } = await call(app, 'GET', '/v1/usage', { token: unifiedKey });
    expect(status).toBe(200);
    const row = body.byApiKey.find((k: any) => k.id === a.id);
    expect(row).toMatchObject({ name: 'breakdown-a', requests: 1 });
  });
});
