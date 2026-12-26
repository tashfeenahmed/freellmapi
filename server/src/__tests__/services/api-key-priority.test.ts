import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { routeRequest, setKeySelectionStrategy } from '../../services/router.js';
import { reserveProviderCredential } from '../../services/provider-credential.js';
import { setCooldown, clearCooldownsForKey } from '../../services/ratelimit.js';
import { listCustomEndpoints } from '../../services/custom-endpoint.js';
import { listModerationModels } from '../../services/moderation.js';
import { setMonthlyBudgetCaps, recordMonthlyUsage } from '../../services/key-budget.js';
import { runRerank } from '../../services/rerank.js';
import { stubPublicDns } from '../helpers/dns.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';

let app: Express;
let dashToken = '';

async function request(method: string, path: string, body?: unknown) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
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

function addKey(platform: string, label: string, priority = 0, baseUrl: string | null = null): number {
  const secret = encrypt(`${platform}-${label}-priority-secret`);
  const inserted = getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, priority, base_url)
    VALUES (?, ?, ?, ?, ?, 'healthy', 1, ?, ?)
  `).run(platform, label, secret.encrypted, secret.iv, secret.authTag, priority, baseUrl);
  return Number(inserted.lastInsertRowid);
}

function clearAndSeedModel(platform: string, modelId: string): void {
  const db = getDb();
  db.prepare('DELETE FROM fallback_config').run();
  db.prepare('DELETE FROM profile_models').run();
  db.prepare('DELETE FROM models').run();
  db.prepare('DELETE FROM api_keys').run();
  db.prepare('DELETE FROM rate_limit_cooldowns').run();
  const profileId = Number((db.prepare("SELECT value FROM settings WHERE key = 'active_profile_id'").get() as { value: string }).value);
  const m = db.prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, enabled, context_window)
    VALUES (?, ?, ?, 1, 1, 1, 128000)
  `).run(platform, modelId, modelId);
  const modelDbId = Number(m.lastInsertRowid);
  db.prepare('INSERT INTO profile_models (profile_id, model_db_id, priority, enabled) VALUES (?, ?, 1, 1)').run(profileId, modelDbId);
  db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, 1, 1)').run(modelDbId);
}

describe('configurable API key priority within providers (#2632)', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('prefers priority 1 -> 2 -> unprioritized (0) under auto, round-robin, and least-remaining', () => {
    clearAndSeedModel('cerebras', 'priority-test-model');
    const unprioritized = addKey('cerebras', 'default-0', 0);
    const second = addKey('cerebras', 'backup-2', 2);
    const first = addKey('cerebras', 'primary-1', 1);

    for (const strategy of ['auto', 'round-robin', 'least-remaining'] as const) {
      setKeySelectionStrategy(strategy);
      const r1 = routeRequest(100);
      expect(r1.keyId).toBe(first);
      r1.release?.();

      setCooldown('cerebras', 'priority-test-model', first, 60_000);
      const r2 = routeRequest(100);
      expect(r2.keyId).toBe(second);
      r2.release?.();

      setCooldown('cerebras', 'priority-test-model', second, 60_000);
      const r3 = routeRequest(100);
      expect(r3.keyId).toBe(unprioritized);
      r3.release?.();

      clearCooldownsForKey(first);
      clearCooldownsForKey(second);
    }
  });

  it('orders reserveProviderCredential deterministically by priority', () => {
    clearAndSeedModel('groq', 'embed-priority');
    addKey('groq', 'p0', 0);
    addKey('groq', 'p2', 2);
    const p1 = addKey('groq', 'p1', 1);

    for (let i = 0; i < 8; i++) {
      const res = reserveProviderCredential({ platform: 'groq', key_id: null }, 50);
      expect(res.credential?.id).toBe(p1);
      res.credential?.release();
    }
  });

  it('supports PUT /api/keys/reorder, GET ordering, PATCH priority, and appends new keys at max+1', async () => {
    const db = getDb();
    db.prepare('DELETE FROM api_keys').run();
    const k1 = addKey('groq', 'first', 0);
    const k2 = addKey('groq', 'second', 0);
    const k3 = addKey('groq', 'third', 0);
    const other = addKey('cerebras', 'other-plat', 0);

    // Reject duplicate IDs.
    expect((await request('PUT', '/api/keys/reorder', { platform: 'groq', keyIds: [k1, k1] })).status).toBe(400);
    // Reject cross-platform IDs.
    expect((await request('PUT', '/api/keys/reorder', { platform: 'groq', keyIds: [k1, other] })).status).toBe(400);
    // Reject missing IDs.
    expect((await request('PUT', '/api/keys/reorder', { platform: 'groq', keyIds: [k1, 999999] })).status).toBe(400);

    // Valid reorder: k3 -> 1, k1 -> 2, k2 -> 3.
    const ok = await request('PUT', '/api/keys/reorder', { platform: 'groq', keyIds: [k3, k1, k2] });
    expect(ok.status).toBe(200);

    const list = await request('GET', '/api/keys');
    expect(list.status).toBe(200);
    const groqKeys = (list.body as Array<{ id: number; platform: string; priority: number }>)
      .filter(k => k.platform === 'groq');
    expect(groqKeys.map(k => [k.id, k.priority])).toEqual([[k3, 1], [k1, 2], [k2, 3]]);

    // Adding a new key to an already-prioritized provider appends at priority = 4.
    const added = await request('POST', '/api/keys', { platform: 'groq', key: 'gsk_new_append_key_1234', label: 'fourth' });
    expect(added.status).toBe(201);
    const newRow = db.prepare('SELECT priority FROM api_keys WHERE id = ?').get(added.body.id) as { priority: number };
    expect(newRow.priority).toBe(4);

    // PATCH resets priority back to 0.
    const patched = await request('PATCH', `/api/keys/${k3}`, { priority: 0 });
    expect(patched.status).toBe(200);
    const resetRow = db.prepare('SELECT priority FROM api_keys WHERE id = ?').get(k3) as { priority: number };
    expect(resetRow.priority).toBe(0);
  });

  it('rejects reordering custom keys from different endpoints', async () => {
    getDb().prepare('DELETE FROM api_keys').run();
    const a1 = addKey('custom', 'relay-a', 0, 'https://relay-a.example/v1');
    const b1 = addKey('custom', 'relay-b', 0, 'https://relay-b.example/v1');
    const res = await request('PUT', '/api/keys/reorder', { platform: 'custom', keyIds: [a1, b1] });
    expect(res.status).toBe(400);
  });

  it('appends omitted keys without priority collision on partial PUT /api/keys/reorder', async () => {
    const db = getDb();
    db.prepare('DELETE FROM api_keys').run();
    const k1 = addKey('groq', 'k1', 1);
    const k2 = addKey('groq', 'k2', 2);
    const k3 = addKey('groq', 'k3', 3);

    const groqRes = await request('PUT', '/api/keys/reorder', { platform: 'groq', keyIds: [k3, k2] });
    expect(groqRes.status).toBe(200);
    expect(groqRes.body).toEqual({ ok: true, keyIds: [k3, k2, k1] });
    const priorityOf = (id: number) =>
      (db.prepare('SELECT priority FROM api_keys WHERE id = ?').get(id) as { priority: number }).priority;
    expect([priorityOf(k3), priorityOf(k2), priorityOf(k1)]).toEqual([1, 2, 3]);

    const a1 = addKey('custom', 'a1', 1, 'https://relay-a.example/v1');
    const a2 = addKey('custom', 'a2', 2, 'https://relay-a.example/v1');
    const b1 = addKey('custom', 'b1', 1, 'https://relay-b.example/v1');

    const customRes = await request('PUT', '/api/keys/reorder', { platform: 'custom', keyIds: [a2] });
    expect(customRes.status).toBe(200);
    expect(customRes.body).toEqual({ ok: true, keyIds: [a2, a1] });
    expect([priorityOf(a2), priorityOf(a1), priorityOf(b1)]).toEqual([1, 2, 1]);
  });

  it('picks the highest-priority enabled key in listCustomEndpoints', () => {
    const db = getDb();
    db.prepare('DELETE FROM api_keys').run();
    addKey('custom', 'unprioritized', 0, 'https://relay-a.example/v1');
    addKey('custom', 'backup', 2, 'https://relay-a.example/v1');
    const primary = addKey('custom', 'primary', 1, 'https://relay-a.example/v1');

    const endpoints = listCustomEndpoints(db);
    expect(endpoints).toHaveLength(1);
    expect(endpoints[0].keyId).toBe(primary);
  });

  it('maintains per-tier round-robin cursors so skipped higher-priority keys never starve backups', () => {
    clearAndSeedModel('cerebras', 'cursor-tier-model');
    const primary = addKey('cerebras', 'primary-1', 1);
    const b1 = addKey('cerebras', 'backup-a', 0);
    const b2 = addKey('cerebras', 'backup-b', 0);
    setCooldown('cerebras', 'cursor-tier-model', primary, 60_000);

    try {
      for (const strategy of ['round-robin', 'auto'] as const) {
        setKeySelectionStrategy(strategy);
        const picked: number[] = [];
        for (let i = 0; i < 4; i++) {
          const r = routeRequest(100);
          picked.push(r.keyId);
          r.release?.();
        }
        expect(new Set(picked)).toEqual(new Set([b1, b2]));
        expect(picked[0]).not.toBe(picked[1]);
        expect(picked[1]).not.toBe(picked[2]);
        expect(picked[2]).not.toBe(picked[3]);
      }
    } finally {
      clearCooldownsForKey(primary);
    }
  });

  it('preserves custom endpoint precedence in rerank while ordering keys within each endpoint', async () => {
    stubPublicDns();
    const db = getDb();
    db.prepare('DELETE FROM api_keys').run();
    const a1 = addKey('custom', 'a1', 0, 'https://relay-a.example/v1');
    const b2 = addKey('custom', 'b2', 2, 'https://relay-b.example/v1');
    const b1 = addKey('custom', 'b1', 1, 'https://relay-b.example/v1');
    db.prepare("UPDATE api_keys SET created_at = '2026-01-01 00:00:00' WHERE id = ?").run(a1);
    db.prepare("UPDATE api_keys SET created_at = '2026-01-02 00:00:00' WHERE id IN (?, ?)").run(b2, b1);

    const calls: Array<{ url: string; auth: string }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(url), auth: headers.get('authorization') ?? '' });
      return new Response('boom', { status: 502 });
    });

    await runRerank(undefined, 'test', ['doc']).catch(() => {});
    expect(calls.map(c => c.url)).toEqual([
      'https://relay-a.example/v1/rerank',
      'https://relay-b.example/v1/rerank',
      'https://relay-b.example/v1/rerank',
    ]);
    expect(calls[1].auth).toBe('Bearer custom-b1-priority-secret');
    expect(calls[2].auth).toBe('Bearer custom-b2-priority-secret');
  });

  it('falls back to the next scoped moderation key with available monthly budget', () => {
    const db = getDb();
    db.prepare('DELETE FROM api_keys').run();
    const p1 = addKey('openai', 'primary-exhausted', 1);
    const p2 = addKey('openai', 'backup-available', 2);
    setMonthlyBudgetCaps(p1, { requestCap: 1 });
    recordMonthlyUsage(p1, 10);

    const models = listModerationModels();
    const openai = models.find(m => m.platform === 'openai');
    expect(openai?.keyId).toBe(p2);

    // When every scoped key is exhausted, retain the highest-priority key so
    // the existing exhaustion response is preserved.
    setMonthlyBudgetCaps(p2, { requestCap: 1 });
    recordMonthlyUsage(p2, 10);
    const allExhausted = listModerationModels().find(m => m.platform === 'openai');
    expect(allExhausted?.keyId).toBe(p1);
  });
});
