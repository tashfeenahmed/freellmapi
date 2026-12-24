import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { routingExhaustionBody } from '../../lib/fallback-loop.js';
import { buildModelListing } from '../../services/model-listing.js';
import { routeRequest, setRoutingStrategy } from '../../services/router.js';

// One walk reads the keys and settings once, not once per model (#2600), and a
// custom model only ever looks at the keys of its own endpoint (#2596).

function addKey(endpoint: string, enabled = 1): number {
  const { encrypted, iv, authTag } = encrypt(`key-${endpoint}-${Math.random()}`);
  return Number(getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
    VALUES ('custom', '', ?, ?, ?, 'healthy', ?, ?)
  `).run(encrypted, iv, authTag, enabled, `https://${endpoint}.example.com/v1`).lastInsertRowid);
}

function addModels(count: number, keyId: number): void {
  const db = getDb();
  for (let i = 0; i < count; i++) {
    const id = db.prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, enabled, context_window, key_id)
      VALUES ('custom', ?, 'M', 1, 1, 1, 8192, ?)
    `).run(`m-${keyId}-${i}`, keyId).lastInsertRowid;
    db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, ?, 1)').run(id, i);
  }
}

function routeError(): Error & { diagnostics: string[] } {
  try {
    routeRequest(100);
  } catch (err) {
    return err as Error & { diagnostics: string[] };
  }
  throw new Error('expected no route');
}

function statementsFor(run: () => void): number {
  const spy = vi.spyOn(getDb(), 'prepare');
  run();
  const calls = spy.mock.calls.length;
  spy.mockRestore();
  return calls;
}

describe('routing walk', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    setRoutingStrategy('priority');
    const db = getDb();
    db.prepare("DELETE FROM settings WHERE key = 'active_profile_id'").run();
    for (const table of ['fallback_config', 'profile_models', 'models', 'api_keys']) db.prepare(`DELETE FROM ${table}`).run();
  });

  it('runs the same number of queries for 5 and for 200 unusable models', () => {
    addKey('on');
    const off = addKey('off', 0);
    addModels(5, off);
    const few = statementsFor(() => { routeError(); });
    addModels(195, addKey('off', 0));
    expect(statementsFor(() => { routeError(); })).toBeLessThanOrEqual(few + 2);
  });

  it('lists models with one read of the keys, not one for each model', () => {
    const key = addKey('own');
    addModels(40, key);
    getDb().prepare("UPDATE models SET display_name = model_id").run(); // else one group
    const spy = vi.spyOn(getDb(), 'prepare');
    buildModelListing();
    const keyReads = spy.mock.calls.filter(([sql]) => /FROM api_keys WHERE platform = \?/.test(sql)).length;
    spy.mockRestore();
    expect(keyReads).toBeLessThanOrEqual(2);
  });

  it('uses a key that was added a moment after a request found none', () => {
    const { lastInsertRowid: id } = getDb().prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, enabled, context_window)
      VALUES ('groq', 'new', 'M', 1, 1, 1, 8192)
    `).run();
    getDb().prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, 1, 1)').run(id);
    vi.stubEnv('NODE_ENV', 'production'); // the key counts are cached only outside tests
    try {
      routeError();
      const { encrypted, iv, authTag } = encrypt('k');
      getDb().prepare("INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled) VALUES ('groq', '', ?, ?, ?, 'healthy', 1)")
        .run(encrypted, iv, authTag);
      const route = routeRequest(100);
      expect(route.platform).toBe('groq');
      route.release?.();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('says that the key is off, not that waiting helps', () => {
    addKey('on');
    addModels(1, addKey('off', 0));
    const err = routeError();
    expect(err.message).toContain('Turn on or add an API key');
    expect(err.message).not.toContain('wait for rate limits');
    expect(err.diagnostics).toEqual([expect.stringContaining('no enabled+healthy key for its endpoint')]);
    expect(routingExhaustionBody(err).code).toBe('no_providers_configured');
  });

  it('sees a key that changed between two requests', () => {
    addKey('on');
    const key = addKey('own', 0);
    addModels(1, key);
    routeError();
    getDb().prepare('UPDATE api_keys SET enabled = 1 WHERE id = ?').run(key);
    const route = routeRequest(100);
    expect(route.keyId).toBe(key);
    route.release?.();
  });

  it('rotates over the keys of the endpoint only', () => {
    setRoutingStrategy('priority');
    addKey('other');
    const a = addKey('own');
    addKey('other');
    const b = addKey('own');
    addModels(1, a);
    const used = Array.from({ length: 4 }, () => { const r = routeRequest(100); r.release?.(); return r.keyId; });
    expect(new Set(used)).toEqual(new Set([a, b]));
  });
});
