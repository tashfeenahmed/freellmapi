import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';
import { getModelEgress } from '../../services/model-egress.js';
import { applyProxyEnabled, applyProxyUrl } from '../../lib/proxy.js';
import { routePinnedModel } from '../../services/router.js';
import { encrypt } from '../../lib/crypto.js';
import { up as addEgressTable } from '../../db/migrations/20261209_000002_model_egress.js';

// Per-model network route (#1947): the dashboard API.
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  execFileSync: () => '',
}));

let app: Express;
let dashToken = '';
const realFetch = globalThis.fetch;

async function request(method: string, path: string, body?: unknown) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const res = await realFetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(isGatedApiPath(path) ? { Authorization: `Bearer ${dashToken}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body: data };
}

function addModel(modelId: string): number {
  const db = getDb();
  const id = Number(db.prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, enabled)
    VALUES ('groq', ?, ?, 500, 500, 'Small', 1)
  `).run(modelId, `Test ${modelId}`).lastInsertRowid);
  db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, 900, 1)').run(id);
  return id;
}

function storedRow(id: number) {
  return getDb().prepare('SELECT * FROM model_egress WHERE model_db_id = ?').get(id) as Record<string, unknown> | undefined;
}

async function listedEgress(id: number) {
  const { body } = await request('GET', '/api/fallback');
  return (body as { modelDbId: number; egress: unknown }[]).find(r => r.modelDbId === id)?.egress;
}

describe('model network route API (#1947)', () => {
  // Save and clear all proxy env vars (both upper- and lower-case) so
  // applyProxyUrl('') starts with no ambient proxy, regardless of host env.
  // readEnv() in proxy.ts checks both process.env[NAME] and process.env[name].
  const proxyEnvKeys = [
    'PROXY_URL', 'proxy_url',
    'ALL_PROXY', 'all_proxy',
    'HTTPS_PROXY', 'https_proxy',
    'HTTP_PROXY', 'http_proxy',
  ] as const;
  const savedProxyEnv: Partial<Record<typeof proxyEnvKeys[number], string>> = {};

  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    for (const key of proxyEnvKeys) {
      savedProxyEnv[key] = process.env[key];
      delete process.env[key];
    }
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
    applyProxyUrl('');
    applyProxyEnabled(true);
  });

  afterEach(() => {
    for (const key of proxyEnvKeys) {
      if (savedProxyEnv[key] !== undefined) process.env[key] = savedProxyEnv[key];
      else delete process.env[key];
    }
    vi.restoreAllMocks();
  });

  it('saves a proxy route encrypted and lists it with the password masked', async () => {
    const id = addModel('zz-egress-a');
    const saved = await request('PATCH', `/api/models/${id}`, {
      egress: { mode: 'proxy', proxyUrl: 'socks5h://alice:hunter2@127.0.0.1:7890' },
    });
    expect(saved.status).toBe(200);

    const row = storedRow(id)!;
    expect(row.mode).toBe('proxy');
    expect(JSON.stringify(row)).not.toContain('hunter2');
    expect(getModelEgress(getDb(), id)).toEqual({ mode: 'proxy', proxyUrl: 'socks5h://alice:hunter2@127.0.0.1:7890' });
    expect(await listedEgress(id)).toEqual({ mode: 'proxy', proxyUrl: 'socks5h://alice:***@127.0.0.1:7890' });
  });

  it('keeps the stored password when the masked URL is sent back', async () => {
    const id = addModel('zz-egress-b');
    await request('PATCH', `/api/models/${id}`, { egress: { mode: 'proxy', proxyUrl: 'socks5h://alice:hunter2@127.0.0.1:7890' } });
    await request('PATCH', `/api/models/${id}`, { egress: { mode: 'proxy', proxyUrl: 'socks5h://alice:***@127.0.0.1:7890' } });
    expect(getModelEgress(getDb(), id)?.proxyUrl).toBe('socks5h://alice:hunter2@127.0.0.1:7890');
  });

  it('saves a direct route and a proxy route with no URL (global address)', async () => {
    const direct = addModel('zz-egress-c');
    const global = addModel('zz-egress-d');
    await request('PATCH', `/api/models/${direct}`, { egress: { mode: 'direct' } });
    await request('PATCH', `/api/models/${global}`, { egress: { mode: 'proxy' } });
    expect(await listedEgress(direct)).toEqual({ mode: 'direct', proxyUrl: null });
    expect(await listedEgress(global)).toEqual({ mode: 'proxy', proxyUrl: null });
  });

  it('clears a route with null, back to inherit', async () => {
    const id = addModel('zz-egress-e');
    await request('PATCH', `/api/models/${id}`, { egress: { mode: 'direct' } });
    await request('PATCH', `/api/models/${id}`, { egress: null });
    expect(storedRow(id)).toBeUndefined();
    expect(await listedEgress(id)).toBeNull();
  });

  it('refuses a bad proxy URL with a 400 and changes nothing else', async () => {
    const id = addModel('zz-egress-f');
    const res = await request('PATCH', `/api/models/${id}`, {
      displayName: 'Renamed', egress: { mode: 'proxy', proxyUrl: 'ftp://nope' },
    });
    expect(res.status).toBe(400);
    expect(storedRow(id)).toBeUndefined();
    const name = (getDb().prepare('SELECT display_name FROM models WHERE id = ?').get(id) as { display_name: string }).display_name;
    expect(name).toBe('Test zz-egress-f');
  });

  it('saves a route together with other settings', async () => {
    const id = addModel('zz-egress-g');
    const res = await request('PATCH', `/api/models/${id}`, { displayName: 'Renamed', egress: { mode: 'direct' } });
    expect(res.status).toBe(200);
    expect(storedRow(id)?.mode).toBe('direct');
    const name = (getDb().prepare('SELECT display_name FROM models WHERE id = ?').get(id) as { display_name: string }).display_name;
    expect(name).toBe('Renamed');
  });

  it('removes the route with the model', async () => {
    const id = addModel('zz-egress-h');
    await request('PATCH', `/api/models/${id}`, { egress: { mode: 'direct' } });
    const del = await request('DELETE', `/api/models/${id}`);
    expect(del.status).toBe(200);
    expect(storedRow(id)).toBeUndefined();
  });

  it('tests a direct route against the provider endpoint', async () => {
    const id = addModel('zz-egress-i');
    applyProxyUrl('socks5h://127.0.0.1:9050');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.startsWith('http://127.0.0.1:')) return realFetch(input, init);
      return new Response('{}', { status: 401 });
    });
    const res = await request('POST', `/api/models/${id}/egress/test`, { egress: { mode: 'direct' } });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.status).toBe(401);
    expect(String(res.body.target)).toMatch(/^https:\/\/api\.groq\.com\//);
    const providerCalls = fetchSpy.mock.calls.filter(([u]) => String(u).includes('groq.com'));
    expect(providerCalls).toHaveLength(1);
    expect((providerCalls[0][1] as any)?.dispatcher).toBeUndefined();
  });

  it('reports a failing route without throwing', async () => {
    const id = addModel('zz-egress-j');
    const res = await request('POST', `/api/models/${id}/egress/test`, { egress: { mode: 'proxy' } });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toMatch(/no proxy address/);
  });

  it('validates the test request', async () => {
    const id = addModel('zz-egress-k');
    expect((await request('POST', `/api/models/${id}/egress/test`, { egress: { mode: 'proxy', proxyUrl: 'nope' } })).status).toBe(400);
    expect((await request('POST', '/api/models/999999/egress/test', { egress: null })).status).toBe(404);
  });

  it('puts the route on the routes the router builds', async () => {
    const db = getDb();
    const { encrypted, iv, authTag } = encrypt('sk-test');
    db.prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
      VALUES ('groq', 'test', ?, ?, ?, 'healthy', 1)
    `).run(encrypted, iv, authTag);
    const model = db.prepare("SELECT id FROM models WHERE platform = 'groq' LIMIT 1").get() as { id: number };
    db.prepare('UPDATE models SET enabled = 1, rpm_limit = NULL, rpd_limit = NULL, tpm_limit = NULL, tpd_limit = NULL WHERE id = ?').run(model.id);

    const before = routePinnedModel(model.id, 100);
    expect(before?.egress).toBeUndefined();
    before?.release?.();

    await request('PATCH', `/api/models/${model.id}`, { egress: { mode: 'proxy', proxyUrl: 'socks5h://127.0.0.1:7890' } });
    const after = routePinnedModel(model.id, 100);
    expect(after?.egress).toEqual({ mode: 'proxy', proxyUrl: 'socks5h://127.0.0.1:7890' });
    after?.release?.();
  });

  it('creates the table idempotently', () => {
    expect(() => addEgressTable(getDb())).not.toThrow();
  });
});
