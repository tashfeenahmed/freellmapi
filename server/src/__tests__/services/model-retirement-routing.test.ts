// #2142: a model the provider retired upstream (410 / end of life, #634) must
// not be selected by ANY path while its switch is off — auto, explicit id
// (unify group dispatch), fusion, pin — yet the dashboard keeps listing it with
// the Retired badge and the user can switch it back on. These tests run the
// real in-memory DB, the real retirement entry point, the real catalog apply,
// the real router selectors and the real dashboard API.
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import type { Express } from 'express';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { createApp } from '../../app.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';
import {
  noteModelRetirementSignal,
  resetModelRetirementObservations,
} from '../../services/model-retirement.js';
import { getCatalogModelTombstone, recordCatalogModelTombstone } from '../../services/model-state.js';
import { applyCatalog } from '../../services/catalog-sync.js';
import {
  routeRequest,
  resolveModelGroupCandidates,
  resolveFusionCandidate,
  setRoutingStrategy,
} from '../../services/router.js';

const EOL = Object.assign(
  new Error("NVIDIA NIM API error 410: The model 'x' has reached its end of life and is no longer available."),
  { status: 410 },
);

let app: Express;
let dashToken = '';

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  app = createApp();
  dashToken = mintDashboardToken();
});

beforeEach(() => {
  resetModelRetirementObservations();
  setRoutingStrategy('priority');
  const db = getDb();
  db.prepare("DELETE FROM settings WHERE key IN ('active_profile_id', 'catalog_applied_version', 'catalog_applied_tier')").run();
  db.prepare('DELETE FROM api_keys').run();
});

function seed(platform: string, modelId: string, opts: { source?: string; rank?: number; priority?: number } = {}): number {
  const db = getDb();
  db.prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, enabled, source, context_window)
    VALUES (?, ?, ?, ?, 50, 1, ?, 128000)
  `).run(platform, modelId, `Test ${modelId}`, opts.rank ?? 50, opts.source ?? 'catalog');
  const { id } = db.prepare('SELECT id FROM models WHERE platform = ? AND model_id = ?').get(platform, modelId) as { id: number };
  db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, ?, 1)').run(id, opts.priority ?? 999);
  return id;
}

function addKey(platform: string) {
  const { encrypted, iv, authTag } = encrypt(`k-${platform}`);
  getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, 'test', ?, ?, ?, 'healthy', 1)
  `).run(platform, encrypted, iv, authTag);
}

function retire(id: number, platform: string, modelId: string) {
  return noteModelRetirementSignal({ modelDbId: id, platform, modelId }, EOL, {});
}

/** The model auto would route to, or null when nothing is routable. */
function autoPick(preferred?: number): number | null {
  try { return routeRequest(1000, undefined, preferred).modelDbId; } catch { return null; }
}

/** Can a client still reach this model by naming it (unify group dispatch)? */
function selectableById(id: number): boolean {
  return resolveModelGroupCandidates([id]).some(r => r.model_db_id === id);
}

function catalogListing(platform: string, modelId: string, enabled: boolean, version: string) {
  return {
    version,
    generatedAt: new Date().toISOString(),
    tier: 'live' as const,
    models: [{
      platform, modelId, displayName: `Test ${modelId}`, intelligenceRank: 50, speedRank: 50,
      sizeLabel: 'Medium', limits: { rpm: 30, rpd: 1000, tpm: 6000, tpd: null },
      monthlyTokenBudget: '~1M', contextWindow: 8192, enabled, supportsVision: false, supportsTools: true,
    }],
    quirks: [],
  } as unknown as Parameters<typeof applyCatalog>[1];
}

function markApplied(version: string) {
  const db = getDb();
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('catalog_applied_version', ?)").run(version);
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('catalog_applied_tier', 'live')").run();
}

async function api(method: string, path: string, body?: unknown) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(r => server.once('listening', () => r()));
  const port = (server.address() as any).port;
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(isGatedApiPath(path) ? { Authorization: `Bearer ${dashToken}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body: data };
}

describe('router after an upstream retirement (#2142)', () => {
  it('auto, explicit pin, explicit id (unify) and fusion all stop selecting the retired model', () => {
    addKey('groq');
    // Rank 0 + priority 0: this model is the auto pick before retirement.
    const id = seed('groq', 'retire-me', { rank: 0, priority: 0 });

    expect(routeRequest().modelDbId).toBe(id);
    expect(selectableById(id)).toBe(true);
    expect(resolveFusionCandidate('retire-me')?.modelDbId).toBe(id);

    expect(retire(id, 'groq', 'retire-me')).toBe(true);

    expect(autoPick()).not.toBe(id);
    expect(autoPick(id)).not.toBe(id);
    expect(selectableById(id)).toBe(false);
    expect(resolveFusionCandidate('retire-me')).toBeNull();
  });

  it('applies the same rule inside an active profile chain', async () => {
    addKey('groq');
    const db = getDb();
    const id = seed('groq', 'retire-in-profile');
    const profileId = Number(db.prepare("INSERT INTO profiles (name) VALUES ('Retire chain')").run().lastInsertRowid);
    db.prepare('INSERT INTO profile_models (profile_id, model_db_id, priority, enabled) VALUES (?, ?, 0, 1)').run(profileId, id);
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('active_profile_id', ?)").run(String(profileId));

    retire(id, 'groq', 'retire-in-profile');
    expect(selectableById(id)).toBe(false);
    expect(resolveFusionCandidate('retire-in-profile')).toBeNull();

    // The user switches it back on in THIS chain: honoured by every selector.
    const put = await api('PUT', `/api/fallback?profile=${profileId}`, [{ modelDbId: id, priority: 0, enabled: true }]);
    expect(put.status).toBe(200);
    expect(selectableById(id)).toBe(true);
    expect(resolveFusionCandidate('retire-in-profile')?.modelDbId).toBe(id);
  });

  it('a model on a DIFFERENT platform with the same model id stays selectable', () => {
    addKey('groq');
    addKey('cerebras');
    const groqId = seed('groq', 'shared-id', { rank: 1 });
    const cerebrasId = seed('cerebras', 'shared-id', { rank: 2 });

    retire(groqId, 'groq', 'shared-id');

    expect(selectableById(groqId)).toBe(false);
    expect(selectableById(cerebrasId)).toBe(true);
    expect(getCatalogModelTombstone(getDb(), 'chat', 'cerebras', 'shared-id')).toBeUndefined();
    expect(resolveFusionCandidate('shared-id')?.modelDbId).toBe(cerebrasId);
  });

  it('custom models are never retired and stay selectable', () => {
    const db = getDb();
    db.prepare(`INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, enabled, source)
                VALUES ('custom', 'custom-eol', 'c', 50, 50, 1, 'user')`).run();
    const { id } = db.prepare("SELECT id FROM models WHERE platform='custom' AND model_id='custom-eol'").get() as { id: number };
    db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, 998, 1)').run(id);

    expect(retire(id, 'custom', 'custom-eol')).toBe(false);
    expect(getCatalogModelTombstone(db, 'chat', 'custom', 'custom-eol')).toBeUndefined();
    expect(selectableById(id)).toBe(true);
  });

  it('embedding rows with the same platform/model id are untouched', () => {
    const db = getDb();
    db.prepare(`INSERT INTO embedding_models (family, platform, model_id, display_name, dimensions, max_input_tokens, priority, enabled, source)
                VALUES ('test', 'groq', 'emb-shared', 'e', 768, 512, 1, 1, 'catalog')`).run();
    const id = seed('groq', 'emb-shared');
    retire(id, 'groq', 'emb-shared');
    expect(selectableById(id)).toBe(false);
    expect((db.prepare("SELECT enabled FROM embedding_models WHERE platform='groq' AND model_id='emb-shared'").get() as any).enabled).toBe(1);
  });
});

describe('an existing tombstone (#2142 early return)', () => {
  it('switches the model off again when an older build left the switch on, idempotently, keeping the reason', () => {
    const db = getDb();
    const id = seed('groq', 'old-build');
    // Older-build state: tombstone written, switch still on.
    recordCatalogModelTombstone(db, 'chat', 'groq', 'old-build', { source: 'upstream_eol', reason: 'old reason' });
    expect(selectableById(id)).toBe(true);

    const route = { modelDbId: id, platform: 'groq', modelId: 'old-build' };
    expect(noteModelRetirementSignal(route, EOL, {})).toBe(false);
    expect(selectableById(id)).toBe(false);
    expect(resolveFusionCandidate('old-build')).toBeNull();

    expect(noteModelRetirementSignal(route, EOL, {})).toBe(false);
    expect(selectableById(id)).toBe(false);
    expect(getCatalogModelTombstone(db, 'chat', 'groq', 'old-build')?.reason).toBe('old reason');
  });

  it('a user re-enable is honoured until the provider answers 410 again', async () => {
    const id = seed('groq', 're-enabled');
    retire(id, 'groq', 're-enabled');
    expect(selectableById(id)).toBe(false);

    await api('PUT', '/api/fallback', [{ modelDbId: id, priority: 999, enabled: true }]);
    expect(selectableById(id)).toBe(true);

    expect(retire(id, 'groq', 're-enabled')).toBe(false);
    expect(selectableById(id)).toBe(false);
  });

  it('never switches off a model whose tombstone is a USER delete', () => {
    const id = seed('groq', 'user-tombstone');
    recordCatalogModelTombstone(getDb(), 'chat', 'groq', 'user-tombstone');
    retire(id, 'groq', 'user-tombstone');
    expect(selectableById(id)).toBe(true);
    expect(getCatalogModelTombstone(getDb(), 'chat', 'groq', 'user-tombstone')?.source).toBe('user');
  });
});

describe('catalog sync vs. the retirement (#2142)', () => {
  it('a newer catalog that still lists the model enabled leaves it unselectable', () => {
    const id = seed('groq', 'relisted');
    retire(id, 'groq', 'relisted');
    expect(selectableById(id)).toBe(false);

    applyCatalog(getDb(), catalogListing('groq', 'relisted', true, '2099.04.04'));

    expect(getCatalogModelTombstone(getDb(), 'chat', 'groq', 'relisted')?.source).toBe('upstream_eol');
    expect(selectableById(id)).toBe(false);
    expect(resolveFusionCandidate('relisted')).toBeNull();
  });

  it('a catalog that drops the model and then lists it again makes it selectable', () => {
    const id = seed('groq', 'relisted-back');
    retire(id, 'groq', 'relisted-back');

    applyCatalog(getDb(), catalogListing('groq', 'something-else', true, '2099.04.05'));
    applyCatalog(getDb(), catalogListing('groq', 'relisted-back', true, '2099.04.06'));

    expect(getCatalogModelTombstone(getDb(), 'chat', 'groq', 'relisted-back')).toBeUndefined();
    const row = getDb().prepare("SELECT id FROM models WHERE platform = 'groq' AND model_id = 'relisted-back'").get() as { id: number };
    expect(row.id).not.toBe(id); // the drop removed the old row; the relist adds a fresh one
    expect(selectableById(row.id)).toBe(true);
    expect(resolveFusionCandidate('relisted-back')?.modelDbId).toBe(row.id);
  });

  it('a cached-catalog replay (same version) leaves the model unselectable', () => {
    const id = seed('groq', 'replayed');
    retire(id, 'groq', 'replayed');
    markApplied('2099.05.05');
    applyCatalog(getDb(), catalogListing('groq', 'replayed', true, '2099.05.05'));
    expect(getCatalogModelTombstone(getDb(), 'chat', 'groq', 'replayed')?.source).toBe('upstream_eol');
    expect(selectableById(id)).toBe(false);
    expect(resolveFusionCandidate('replayed')).toBeNull();
  });

  it('a newer catalog does NOT bring back a model the user switched off by hand', async () => {
    addKey('groq');
    const id = seed('groq', 'user-off', { rank: 0, priority: 0 });
    recordCatalogModelTombstone(getDb(), 'chat', 'groq', 'user-off', { source: 'upstream_eol', reason: 'old' });
    const patch = await api('PATCH', `/api/models/${id}`, { enabled: false });
    expect(patch.status).toBe(200);

    applyCatalog(getDb(), catalogListing('groq', 'user-off', true, '2099.06.06'));

    expect(selectableById(id)).toBe(false);
    expect(resolveFusionCandidate('user-off')).toBeNull();
    expect(autoPick()).not.toBe(id);
  });

  it('a newer catalog does NOT switch on a user-owned row that shares a leftover tombstone', () => {
    const db = getDb();
    recordCatalogModelTombstone(db, 'chat', 'groq', 'user-row', { source: 'upstream_eol', reason: 'old' });
    const id = seed('groq', 'user-row', { source: 'user' });
    db.prepare('UPDATE models SET enabled = 0 WHERE id = ?').run(id);
    db.prepare('UPDATE fallback_config SET enabled = 0 WHERE model_db_id = ?').run(id);

    applyCatalog(db, catalogListing('groq', 'user-row', true, '2099.07.07'));

    expect(selectableById(id)).toBe(false);
    expect((db.prepare('SELECT enabled FROM fallback_config WHERE model_db_id = ?').get(id) as { enabled: number }).enabled).toBe(0);
  });
});

describe('dashboard keeps the retirement visible and reversible (#634 contract)', () => {
  it('GET /api/fallback lists the retired model with retiredUpstream, and switching it on makes it selectable', async () => {
    const id = seed('groq', 'dashboard-row');
    retire(id, 'groq', 'dashboard-row');

    const listed = await api('GET', '/api/fallback');
    const row = (listed.body as Array<{ modelDbId: number; enabled: boolean; retiredUpstream?: boolean }>)
      .find(r => r.modelDbId === id);
    expect(row).toBeDefined();
    expect(row?.retiredUpstream).toBe(true);
    expect(row?.enabled).toBe(false);

    await api('PUT', '/api/fallback', [{ modelDbId: id, priority: 999, enabled: true }]);
    expect(selectableById(id)).toBe(true);
  });
});
