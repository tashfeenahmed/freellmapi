import { describe, it, expect, beforeAll } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { mintDashboardToken } from '../helpers/auth.js';

// #2375: GET /api/models must report the chain state routing actually uses.
// With a chain active, `auto` routes only the rows that chain holds
// (profile_models); a model the chain does not name is off for it, whatever
// the legacy fallback_config row says. The Models page (GET /api/fallback)
// already reads it that way; /api/models used to fall back to fallback_config.

let dashToken = '';

async function get(app: Express, path: string) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  try {
    const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
      headers: { Authorization: `Bearer ${dashToken}` },
    });
    return { status: res.status, body: await res.json() as any };
  } finally {
    server.close();
  }
}

function insertModel(modelId: string, priority: number): number {
  const db = getDb();
  const id = Number(db.prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, enabled)
    VALUES ('groq', ?, ?, 9100, 9100, 'Small', 1)
  `).run(modelId, modelId).lastInsertRowid);
  db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, ?, 1)').run(id, priority);
  return id;
}

describe('GET /api/models chain state (#2375)', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
  });

  it('reports a model the active chain does not hold as off, like the router and /api/fallback', async () => {
    const db = getDb();
    const inChain = insertModel('chain-state-in-chain', 9100);
    const notInChain = insertModel('chain-state-not-in-chain', 9101);

    // A hand-built chain: it holds only `inChain`, switched on.
    const profileId = Number(db.prepare(
      "INSERT INTO profiles (name, type, auto_include_new_models) VALUES ('hand-built-2375', 'custom', 0)",
    ).run().lastInsertRowid);
    db.prepare('INSERT INTO profile_models (profile_id, model_db_id, priority, enabled) VALUES (?, ?, 1, 1)')
      .run(profileId, inChain);
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('active_profile_id', ?)").run(String(profileId));

    const listed = await get(app, '/api/models');
    expect(listed.status).toBe(200);
    const byId = new Map<number, any>(listed.body.map((m: any) => [m.id, m]));
    expect(byId.get(inChain)?.fallbackEnabled).toBe(true);
    expect(byId.get(notInChain)?.fallbackEnabled).toBe(false);

    // Every model agrees with the Models page's own read of the same chain.
    const chain = await get(app, `/api/fallback?profile=${profileId}`);
    expect(chain.status).toBe(200);
    for (const row of chain.body as { modelDbId: number; enabled: boolean }[]) {
      expect(byId.get(row.modelDbId)?.fallbackEnabled).toBe(row.enabled);
    }
  });

  it('counts only keys routing can use in keyCount', async () => {
    const db = getDb();
    db.prepare('DELETE FROM api_keys WHERE platform = ?').run('cerebras');
    const insertKey = db.prepare(
      'INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    const add = (label: string, status: string, enabled: number) => {
      const { encrypted, iv, authTag } = encrypt(`sk-${label}`);
      insertKey.run('cerebras', label, encrypted, iv, authTag, status, enabled);
    };
    add('healthy', 'healthy', 1);
    add('unknown', 'unknown', 1);
    add('invalid', 'invalid', 1);
    add('disabled', 'healthy', 0);

    const listed = await get(app, '/api/models');
    const cerebras = listed.body.filter((m: any) => m.platform === 'cerebras' && m.source === 'catalog');
    expect(cerebras.length).toBeGreaterThan(0);
    // healthy + unknown; the invalid key and the switched-off key add nothing.
    for (const m of cerebras) expect(m.keyCount).toBe(2);
  });
});
