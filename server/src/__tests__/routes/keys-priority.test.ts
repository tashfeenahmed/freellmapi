import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { getDb, initDb } from '../../db/index.js';
import { up, down } from '../../db/migrations/20261226_000001_api_key_priority.js';
import { runMigrations } from '../../db/migrate/runner.js';
import { encrypt } from '../../lib/crypto.js';
import { setCooldown, clearAllCooldowns } from '../../services/ratelimit.js';
import { routeRequest, setKeySelectionStrategy, setRoutingStrategy } from '../../services/router.js';
import { mintDashboardToken } from '../helpers/auth.js';
import { addToActiveChain } from '../helpers/chain.js';

let app: Express;
let dashToken = '';

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  app = createApp();
  dashToken = mintDashboardToken();
});

beforeEach(() => {
  const db = getDb();
  clearAllCooldowns();
  db.prepare('DELETE FROM fallback_config').run();
  db.prepare('DELETE FROM api_keys').run();
  db.prepare('DELETE FROM models').run();
  setRoutingStrategy('priority');
  setKeySelectionStrategy('auto');
});

async function api(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  try {
    const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${dashToken}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  } finally {
    server.close();
  }
}

function insertKey(platform: string, label: string, priority = 0, baseUrl: string | null = null): number {
  const { encrypted, iv, authTag } = encrypt(`k-${label}`);
  const result = getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, priority, base_url)
    VALUES (?, ?, ?, ?, ?, 'healthy', 1, ?, ?)
  `).run(platform, label, encrypted, iv, authTag, priority, baseUrl);
  return Number(result.lastInsertRowid);
}

describe('api_keys priority (#2632)', () => {
  it('migration is idempotent on up() and cleanly reversible on down()', async () => {
    const db = new Database(':memory:');
    try {
      await runMigrations(db, 'up');
      expect(() => up(db)).not.toThrow();

      const cols = (db.prepare('PRAGMA table_info(api_keys)').all() as { name: string }[]).map(c => c.name);
      expect(cols).toContain('priority');

      down(db);
      const colsAfter = (db.prepare('PRAGMA table_info(api_keys)').all() as { name: string }[]).map(c => c.name);
      expect(colsAfter).not.toContain('priority');
    } finally {
      db.close();
    }
  });

  it('reorders keys via PUT /api/keys/reorder and returns them in priority order from GET /api/keys', async () => {
    const k1 = insertKey('groq', 'first');
    const k2 = insertKey('groq', 'second');
    const k3 = insertKey('groq', 'third');

    const res = await api('PUT', '/api/keys/reorder', {
      platform: 'groq',
      keyIds: [k3, k1, k2],
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, platform: 'groq', keyIds: [k3, k1, k2] });

    const list = await api('GET', '/api/keys');
    expect(list.status).toBe(200);
    expect(list.body.map((k: any) => [k.id, k.priority])).toEqual([
      [k3, 0],
      [k1, 1],
      [k2, 2],
    ]);
  });

  it('supports partial reorder without colliding remaining keys on the same platform', async () => {
    const a = insertKey('custom', 'epA', 0, 'https://a.example/v1');
    const b = insertKey('custom', 'epB-1', 1, 'https://b.example/v1');
    const c = insertKey('custom', 'epB-2', 2, 'https://b.example/v1');

    const res = await api('PUT', '/api/keys/reorder', {
      platform: 'custom',
      keyIds: [c, b],
    });
    expect(res.status).toBe(200);
    expect(res.body.keyIds).toEqual([c, b, a]);

    const list = await api('GET', '/api/keys');
    expect(list.body.map((k: any) => [k.id, k.priority])).toEqual([
      [c, 0],
      [b, 1],
      [a, 2],
    ]);
  });

  it('rejects duplicate ids or keys from another platform on PUT /api/keys/reorder', async () => {
    const groqKey = insertKey('groq', 'g1');
    const otherKey = insertKey('cerebras', 'c1');

    const dup = await api('PUT', '/api/keys/reorder', {
      platform: 'groq',
      keyIds: [groqKey, groqKey],
    });
    expect(dup.status).toBe(400);

    const wrong = await api('PUT', '/api/keys/reorder', {
      platform: 'groq',
      keyIds: [groqKey, otherKey],
    });
    expect(wrong.status).toBe(400);
  });

  it('allows setting priority directly via PATCH /api/keys/:id', async () => {
    const k1 = insertKey('groq', 'g1');
    const res = await api('PATCH', `/api/keys/${k1}`, { priority: 5 });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, priority: 5 });

    const list = await api('GET', '/api/keys');
    expect(list.body[0].priority).toBe(5);
  });

  it('router prefers higher-priority keys under auto and round-robin, and fails over on cooldown', () => {
    const db = getDb();
    const modelId = 'llama-priority-test';
    const modelDbId = Number(db.prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, enabled, source)
      VALUES ('groq', ?, 'Priority Test', 10, 10, 1, 'catalog')
    `).run(modelId).lastInsertRowid);
    db.prepare(`
      INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, 0, 1)
    `).run(modelDbId);
    addToActiveChain(modelDbId, 0);

    const low = insertKey('groq', 'low', 2);
    const high = insertKey('groq', 'high', 0);

    setKeySelectionStrategy('round-robin');
    const r1 = routeRequest(10, new Set(), undefined, false);
    expect(r1?.keyId).toBe(high);
    r1?.release?.();
    const r2 = routeRequest(10, new Set(), undefined, false);
    expect(r2?.keyId).toBe(high);
    r2?.release?.();

    setKeySelectionStrategy('auto');
    const r3 = routeRequest(10, new Set(), undefined, false);
    expect(r3?.keyId).toBe(high);
    r3?.release?.();

    // Cooldown on higher-priority key seamlessly falls back to lower-priority key.
    setCooldown('groq', modelId, high, 60_000, 'heuristic');
    const r4 = routeRequest(10, new Set(), undefined, false);
    expect(r4?.keyId).toBe(low);
    r4?.release?.();
  });
});
