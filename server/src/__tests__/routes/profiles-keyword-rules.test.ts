import { describe, it, expect, beforeEach } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';
import {
  ensureAllModelsInProfiles,
  ensureModelInProfiles,
  matchesKeywords,
  normalizeKeywords,
  parseKeywords,
} from '../../services/profile-models.js';
import { resolveRoutingChain } from '../../services/router.js';
import { retireCatalogModelUpstream } from '../../services/model-state.js';
import { up as addKeywordColumns } from '../../db/migrations/20261209_000001_chain_keyword_rules.js';

// Keyword rules for named chains (#1868): a chain fills itself with the
// catalog models whose id contains a word, now and on every later sync.
let app: Express;
let dashToken = '';

async function request(method: string, path: string, body?: unknown) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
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

let seq = 0;
function addCatalogModel(modelId: string): number {
  const db = getDb();
  const inserted = db.prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, enabled)
    VALUES ('groq', ?, ?, 500, 500, 'Small', 1)
  `).run(modelId, `Test ${modelId}`);
  const id = Number(inserted.lastInsertRowid);
  db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, ?, 1)').run(id, 900 + seq++);
  return id;
}

/** model ids of the chain's switched-on rows. */
function enabledIds(profileId: number): string[] {
  return (getDb().prepare(`
    SELECT m.model_id FROM profile_models pm JOIN models m ON m.id = pm.model_db_id
     WHERE pm.profile_id = ? AND pm.enabled = 1 ORDER BY pm.priority
  `).all(profileId) as { model_id: string }[]).map(r => r.model_id);
}

function chainRow(profileId: number, modelDbId: number) {
  return getDb().prepare('SELECT priority, enabled FROM profile_models WHERE profile_id = ? AND model_db_id = ?')
    .get(profileId, modelDbId) as { priority: number; enabled: number } | undefined;
}

async function createEmpty(name: string): Promise<number> {
  const { status, body } = await request('POST', '/api/profiles', { name, empty: true });
  expect(status).toBe(201);
  return body.id;
}

function defaultProfileId(): number {
  return (getDb().prepare("SELECT id FROM profiles WHERE type = 'default'").get() as { id: number }).id;
}

describe('keyword helpers', () => {
  it('parses, lowercases, trims and dedupes words', () => {
    expect(parseKeywords(' Coder, devstral,,CODER , ')).toEqual(['coder', 'devstral']);
    expect(parseKeywords(null)).toEqual([]);
    expect(normalizeKeywords(' , ')).toBeNull();
    expect(normalizeKeywords('Qwen ,VL')).toBe('qwen, vl');
  });

  it('matches substrings case-insensitively and honours excludes', () => {
    expect(matchesKeywords('Qwen/Qwen3-Coder-30B', ['coder'], [])).toBe(true);
    expect(matchesKeywords('qwen3-coder-mini', ['coder'], ['mini'])).toBe(false);
    expect(matchesKeywords('llama-3.3-70b', ['coder'], [])).toBe(false);
    expect(matchesKeywords('anything', [], [])).toBe(false);
  });
});

describe('chain keyword rules (#1868)', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
    seq = 0;
  });

  it('stores normalized rules and lists them on the chain', async () => {
    const id = await createEmpty('coding');
    const { status, body } = await request('PUT', `/api/profiles/${id}`, {
      include_keywords: ' Coder,DEVSTRAL ', exclude_keywords: 'Mini',
    });
    expect(status).toBe(200);
    expect(body.include_keywords).toBe('coder, devstral');
    expect(body.exclude_keywords).toBe('mini');

    const list = await request('GET', '/api/profiles');
    const chain = list.body.find((p: { id: number }) => p.id === id);
    expect(chain.include_keywords).toBe('coder, devstral');
    expect(chain.exclude_keywords).toBe('mini');
  });

  it('switches on every current match on save, and nothing else', async () => {
    const coder = addCatalogModel('zz-test-coder-large');
    const coderMini = addCatalogModel('zz-test-coder-mini');
    const other = addCatalogModel('zz-test-chat-large');
    const id = await createEmpty('coding');

    await request('PUT', `/api/profiles/${id}`, { include_keywords: 'zz-test-coder', exclude_keywords: 'mini' });

    expect(chainRow(id, coder)?.enabled).toBe(1);
    expect(chainRow(id, coderMini)).toBeUndefined();
    expect(chainRow(id, other)).toBeUndefined();
    expect(enabledIds(id)).toEqual(['zz-test-coder-large']);
  });

  it('switches on a match whose row is off after a full-table save', async () => {
    const coder = addCatalogModel('zz-test-coder-large');
    const id = await createEmpty('coding');
    // The Save bar sends every listed row, most of them off.
    await request('PUT', `/api/fallback?profile=${id}`, [{ modelDbId: coder, priority: 1, enabled: false }]);
    expect(chainRow(id, coder)?.enabled).toBe(0);

    await request('PUT', `/api/profiles/${id}`, { include_keywords: 'zz-test-coder' });
    expect(chainRow(id, coder)?.enabled).toBe(1);
  });

  it('adds a matching model on catalog sync and skips one that does not match', async () => {
    const id = await createEmpty('coding');
    await request('PUT', `/api/profiles/${id}`, { include_keywords: 'zz-test-coder', exclude_keywords: 'mini' });

    const match = addCatalogModel('zz-test-coder-new');
    const excluded = addCatalogModel('zz-test-coder-mini');
    const other = addCatalogModel('zz-test-chat-new');
    ensureAllModelsInProfiles(getDb());

    expect(chainRow(id, match)?.enabled).toBe(1);
    expect(chainRow(id, excluded)).toBeUndefined();
    expect(chainRow(id, other)).toBeUndefined();
  });

  it('adds a single registered model that matches', async () => {
    const id = await createEmpty('coding');
    await request('PUT', `/api/profiles/${id}`, { include_keywords: 'zz-test-coder' });

    const match = addCatalogModel('zz-test-coder-one');
    const other = addCatalogModel('zz-test-chat-one');
    ensureModelInProfiles(getDb(), match);
    ensureModelInProfiles(getDb(), other);

    expect(chainRow(id, match)?.enabled).toBe(1);
    expect(chainRow(id, other)).toBeUndefined();
  });

  it('keeps a model switched off by hand off across a sync', async () => {
    const id = await createEmpty('coding');
    await request('PUT', `/api/profiles/${id}`, { include_keywords: 'zz-test-coder' });
    const model = addCatalogModel('zz-test-coder-a');
    ensureAllModelsInProfiles(getDb());
    expect(chainRow(id, model)?.enabled).toBe(1);

    await request('PUT', `/api/fallback?profile=${id}`, [{ modelDbId: model, priority: chainRow(id, model)!.priority, enabled: false }]);
    ensureAllModelsInProfiles(getDb());
    ensureModelInProfiles(getDb(), model);
    expect(chainRow(id, model)?.enabled).toBe(0);
  });

  it('narrows a chain that follows the catalog to its rule', async () => {
    const { body } = await request('POST', '/api/profiles', { name: 'following' });
    await request('PUT', `/api/profiles/${body.id}`, { include_keywords: 'zz-test-coder' });

    const match = addCatalogModel('zz-test-coder-b');
    const other = addCatalogModel('zz-test-chat-b');
    ensureAllModelsInProfiles(getDb());
    expect(chainRow(body.id, match)).toBeDefined();
    expect(chainRow(body.id, other)).toBeUndefined();
  });

  it('leaves the default chain and chains without a rule as before', async () => {
    const curated = await createEmpty('curated');
    const following = (await request('POST', '/api/profiles', { name: 'following' })).body.id;
    const ruled = await createEmpty('ruled');
    await request('PUT', `/api/profiles/${ruled}`, { include_keywords: 'zz-test-coder' });

    const model = addCatalogModel('zz-test-chat-c');
    ensureAllModelsInProfiles(getDb());
    expect(chainRow(curated, model)).toBeUndefined();
    expect(chainRow(following, model)).toBeDefined();
    expect(chainRow(ruled, model)).toBeUndefined();
  });

  it('does not switch on a retired model', async () => {
    const model = addCatalogModel('zz-test-coder-old');
    retireCatalogModelUpstream(getDb(), model, 'groq', 'zz-test-coder-old', 'gone');
    const id = await createEmpty('coding');

    await request('PUT', `/api/profiles/${id}`, { include_keywords: 'zz-test-coder' });
    expect(chainRow(id, model)?.enabled ?? 0).toBe(0);
  });

  it('routes auto:<name> over the models the rule added', async () => {
    addCatalogModel('zz-test-coder-route');
    const id = await createEmpty('coding');
    await request('PUT', `/api/profiles/${id}`, { include_keywords: 'zz-test-coder' });

    const { chain } = resolveRoutingChain('auto:coding');
    expect(chain.filter(c => c.enabled).map(c => c.model_id)).toContain('zz-test-coder-route');
  });

  it('clears a rule with null or an empty string', async () => {
    const id = await createEmpty('coding');
    await request('PUT', `/api/profiles/${id}`, { include_keywords: 'zz-test-coder' });
    const cleared = await request('PUT', `/api/profiles/${id}`, { include_keywords: '' });
    expect(cleared.body.include_keywords).toBeNull();

    const model = addCatalogModel('zz-test-coder-d');
    ensureAllModelsInProfiles(getDb());
    expect(chainRow(id, model)).toBeUndefined();
  });

  it('refuses a rule on the built-in chain with a 403', async () => {
    const { status, body } = await request('PUT', `/api/profiles/${defaultProfileId()}`, { include_keywords: 'coder' });
    expect(status).toBe(403);
    expect(body.error.message).toMatch(/keyword rules/);
  });

  it('refuses too many or too long keywords with a 400', async () => {
    const id = await createEmpty('coding');
    const many = Array.from({ length: 21 }, (_, i) => `w${i}`).join(',');
    expect((await request('PUT', `/api/profiles/${id}`, { include_keywords: many })).status).toBe(400);
    expect((await request('PUT', `/api/profiles/${id}`, { include_keywords: 'x'.repeat(41) })).status).toBe(400);
  });

  it('adds the columns idempotently', () => {
    expect(() => addKeywordColumns(getDb())).not.toThrow();
    const cols = (getDb().prepare('PRAGMA table_info(profiles)').all() as { name: string }[]).map(c => c.name);
    expect(cols).toContain('include_keywords');
    expect(cols).toContain('exclude_keywords');
  });
});
