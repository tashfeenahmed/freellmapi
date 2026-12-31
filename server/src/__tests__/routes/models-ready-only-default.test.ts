import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { getDb, getUnifiedApiKey, initDb } from '../../db/index.js';
import { mintDashboardToken } from '../helpers/auth.js';
import { MODELS_READY_ONLY_SETTING, isModelsReadyOnlyDefault } from '../../services/model-listing.js';
import { clearCooldownsForKey, setCooldown } from '../../services/ratelimit.js';
import { retireCatalogModelUpstream } from '../../services/model-state.js';

// #2051: a dashboard switch makes "only what can take a request right now" the
// answer to a GET /v1/models that names no filter of its own, for clients that
// cannot send a query parameter (Open WebUI's model picker). Any filter in the
// query still wins, the switch is off by default, and the Claude-family
// aliases that Claude Desktop discovers the gateway through never disappear
// because of a cooldown.

let app: Express;
let dashToken = '';
let keySeq = 0;

async function request(method: string, urlPath: string, body?: unknown, headers: Record<string, string> = {}) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const address = server.address() as { port: number };
  const response = await fetch(`http://127.0.0.1:${address.port}${urlPath}`, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const raw = await response.text();
  server.close();
  let json: any = null;
  try { json = JSON.parse(raw); } catch { /* non-JSON */ }
  return { status: response.status, body: json, raw };
}

const inference = () => ({ Authorization: `Bearer ${getUnifiedApiKey()}` });
const anthropic = () => ({ 'x-api-key': getUnifiedApiKey(), 'anthropic-version': '2023-06-01' });
const dashboard = () => ({ Authorization: `Bearer ${dashToken}` });

function activeProfileId(): number | null {
  const row = getDb().prepare("SELECT value FROM settings WHERE key = 'active_profile_id'").get() as { value: string } | undefined;
  return row ? Number(row.value) : null;
}

// A catalog model that is also in the active chain, so `auto` can route to it.
function seedModel(platform: string, modelId: string, opts: { inChain?: boolean } = {}): number {
  const db = getDb();
  const id = Number(db.prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label,
                        rpm_limit, rpd_limit, tpm_limit, tpd_limit, monthly_token_budget, context_window, enabled)
    VALUES (?, ?, ?, 5, 5, 'Medium', NULL, NULL, NULL, NULL, '', 128000, 1)
  `).run(platform, modelId, modelId).lastInsertRowid);
  if (opts.inChain !== false) {
    db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, ?, 1)').run(id, id);
    const profileId = activeProfileId();
    if (profileId != null) {
      db.prepare('INSERT INTO profile_models (profile_id, model_db_id, priority, enabled) VALUES (?, ?, ?, 1)').run(profileId, id, id);
    }
  }
  return id;
}

function seedKey(platform: string, status = 'healthy'): number {
  keySeq += 1;
  return Number(getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, model_scope_json)
    VALUES (?, ?, 'x', 'x', 'x', ?, 1, NULL)
  `).run(platform, `${platform}-${keySeq}`, status).lastInsertRowid);
}

function seedChain(name: string, modelDbIds: number[]) {
  const db = getDb();
  const profileId = Number(db.prepare("INSERT INTO profiles (name, type) VALUES (?, 'custom')").run(name).lastInsertRowid);
  for (const id of modelDbIds) {
    db.prepare('INSERT INTO profile_models (profile_id, model_db_id, priority, enabled) VALUES (?, ?, ?, 1)').run(profileId, id, id);
  }
}

async function setReadyOnly(enabled: boolean) {
  const response = await request('PUT', '/api/settings/models-ready-only', { enabled }, dashboard());
  expect(response.status).toBe(200);
  expect(response.body).toEqual({ enabled });
}

async function ids(urlPath = '/v1/models', headers = inference()): Promise<string[]> {
  const response = await request('GET', urlPath, undefined, headers);
  expect(response.status).toBe(200);
  return response.body.data.map((row: { id: string }) => row.id);
}

const CLAUDE_ALIASES = ['claude-opus-4-5', 'claude-sonnet-4-5', 'claude-haiku-4-5'];

describe('GET /v1/models ready-only default (#2051)', () => {
  let groqKey = 0;
  let coolingKey = 0;

  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    process.env.UNIFY_MODELS = 'false';
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
    const db = getDb();
    db.prepare('DELETE FROM api_keys').run();
    db.prepare('DELETE FROM fallback_config').run();
    db.prepare('DELETE FROM profile_models').run();
    db.prepare('DELETE FROM models').run();

    seedModel('groq', 'ready-model');
    groqKey = seedKey('groq');
    seedModel('cerebras', 'cooling-model');
    coolingKey = seedKey('cerebras');
    setCooldown('cerebras', 'cooling-model', coolingKey, 60_000, 'header');
    seedModel('mistral', 'needs-key-model');
  });

  afterEach(() => {
    clearCooldownsForKey(groqKey);
    clearCooldownsForKey(coolingKey);
  });

  it('is off by default and leaves the full catalog in place', async () => {
    expect(isModelsReadyOnlyDefault()).toBe(false);
    expect(await request('GET', '/api/settings/models-ready-only', undefined, dashboard()))
      .toMatchObject({ status: 200, body: { enabled: false } });

    const listed = await ids();
    expect(listed.slice(0, 2)).toEqual(['auto', 'fusion']);
    expect(listed).toEqual(expect.arrayContaining(['ready-model', 'cooling-model', 'needs-key-model', ...CLAUDE_ALIASES]));
  });

  it('answers byte for byte the same with the switch saved off as with it never set', async () => {
    const before = await request('GET', '/v1/models', undefined, inference());
    await setReadyOnly(true);
    await setReadyOnly(false);
    const after = await request('GET', '/v1/models', undefined, inference());
    expect(after.raw).toBe(before.raw);
  });

  it('lists only ready models for a bare request once the switch is on', async () => {
    await setReadyOnly(true);
    const listed = await ids();
    expect(listed).toContain('auto');
    expect(listed).toContain('fusion');
    expect(listed).toContain('ready-model');
    expect(listed).not.toContain('cooling-model');
    expect(listed).not.toContain('needs-key-model');
  });

  it('applies to the doubled /v1/v1/models path too', async () => {
    await setReadyOnly(true);
    expect(await ids('/v1/v1/models')).toEqual(await ids('/v1/models'));
    expect(await ids('/v1/v1/models')).not.toContain('cooling-model');
  });

  it('brings a model back on the next request once its cooldown ends', async () => {
    await setReadyOnly(true);
    expect(await ids()).not.toContain('cooling-model');
    clearCooldownsForKey(coolingKey);
    expect(await ids()).toContain('cooling-model');
  });

  it('lets any filter in the query win over the stored default', async () => {
    await setReadyOnly(true);

    // The explicit way to ask for everything with the switch on.
    const all = await ids('/v1/models?execution_status=all');
    expect(all).toEqual(expect.arrayContaining(['auto', 'ready-model', 'cooling-model', 'needs-key-model']));

    expect(await ids('/v1/models?execution_status=exhausted')).toContain('cooling-model');
    expect(await ids('/v1/models?execution_status=exhausted')).not.toContain('ready-model');

    // ?available=true keeps its meaning: has a key, cooldown or not.
    const available = await ids('/v1/models?available=true');
    expect(available).toEqual(expect.arrayContaining(['ready-model', 'cooling-model']));
    expect(available).not.toContain('needs-key-model');

    // An explicit ready filter with nothing ready keeps listing the router
    // entries, as it does on a default install.
    setCooldown('groq', 'ready-model', groqKey, 60_000, 'header');
    expect(await ids('/v1/models?execution_status=ready')).toEqual(expect.arrayContaining(['auto', 'fusion']));
  });

  it('matches what an explicit ?execution_status=ready returns, apart from router entries', async () => {
    const explicit = await ids('/v1/models?execution_status=ready');
    await setReadyOnly(true);
    expect(await ids()).toEqual(explicit);
  });

  it('keeps the Claude aliases, including claude-haiku-4-5, when the only key is cooling down', async () => {
    await setReadyOnly(true);
    setCooldown('groq', 'ready-model', groqKey, 60_000, 'header');

    // OpenAI-shaped list, which Claude Desktop's gateway picker reads.
    const openai = await ids();
    expect(openai).toEqual(CLAUDE_ALIASES);
    // Anthropic-shaped list, which Claude Code reads.
    const anthropicIds = await ids('/v1/models', anthropic());
    expect(anthropicIds).toEqual(CLAUDE_ALIASES);
  });

  it('lists nothing when no model has a key at all', async () => {
    getDb().prepare('DELETE FROM api_keys').run();
    await setReadyOnly(true);
    expect(await ids()).toEqual([]);
    expect(await ids('/v1/models', anthropic())).toEqual([]);
  });

  it('lists auto and fusion only when the active chain has a ready model', async () => {
    const db = getDb();
    const outOfChain = seedModel('openrouter', 'outside-chain-model', { inChain: false });
    seedKey('openrouter');
    await setReadyOnly(true);
    setCooldown('groq', 'ready-model', groqKey, 60_000, 'header');

    // outside-chain-model is ready (an explicit request to it would route),
    // but auto and fusion cannot reach it.
    const listed = await ids();
    expect(listed).toContain('outside-chain-model');
    expect(listed).not.toContain('auto');
    expect(listed).not.toContain('fusion');

    db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, 99, 1)').run(outOfChain);
    const profileId = activeProfileId();
    if (profileId != null) {
      db.prepare('INSERT INTO profile_models (profile_id, model_db_id, priority, enabled) VALUES (?, ?, 99, 1)').run(profileId, outOfChain);
    }
    expect(await ids()).toEqual(expect.arrayContaining(['auto', 'fusion']));
  });

  it('lists a named chain only while that chain has a ready model', async () => {
    const db = getDb();
    const readyId = (db.prepare("SELECT id FROM models WHERE model_id = 'ready-model'").get() as { id: number }).id;
    const coolingId = (db.prepare("SELECT id FROM models WHERE model_id = 'cooling-model'").get() as { id: number }).id;
    seedChain('Fast', [readyId]);
    seedChain('Slow', [coolingId]);

    expect(await ids()).toEqual(expect.arrayContaining(['auto:fast', 'auto:slow']));
    await setReadyOnly(true);
    const listed = await ids();
    expect(listed).toContain('auto:fast');
    expect(listed).not.toContain('auto:slow');
  });

  it('leaves out a model retired upstream whose switch is still off', async () => {
    const db = getDb();
    const retiredId = seedModel('groq', 'retired-model');
    retireCatalogModelUpstream(db, retiredId, 'groq', 'retired-model', '410 model_decommissioned');
    // #2376: the router will not dispatch to it, so no listing offers it.
    expect(await ids()).not.toContain('retired-model');
    expect(await ids('/v1/models?execution_status=ready')).not.toContain('retired-model');

    await setReadyOnly(true);
    expect(await ids()).not.toContain('retired-model');
    expect(await ids()).toContain('ready-model');
  });

  it('includes a model from an enabled keyless provider when it is ready', async () => {
    seedModel('aihorde', 'horde-model');
    seedKey('aihorde');
    await setReadyOnly(true);
    expect(await ids()).toContain('horde-model');
  });

  it('lists only models that can run now for ?ready=true, switch on or off', async () => {
    for (const enabled of [false, true]) {
      await setReadyOnly(enabled);
      const ready = await ids('/v1/models?ready=true');
      expect(ready).toContain('ready-model');
      expect(ready).not.toContain('cooling-model');
      expect(ready).not.toContain('needs-key-model');
      expect(ready).toEqual(await ids('/v1/models?execution_status=ready'));
      expect(await ids('/v1/models?ready=true', anthropic())).not.toContain('cooling-model');
      // available and connected keep their meaning: has a key, paused or not.
      expect(await ids('/v1/models?available=true')).toContain('cooling-model');
      expect(await ids('/v1/models?connected=true')).toContain('cooling-model');
      // A named status is the more exact request, so it wins over ready=true.
      expect(await ids('/v1/models?ready=true&execution_status=exhausted')).toContain('cooling-model');
      // ready=false filters nothing, as before.
      expect(await ids('/v1/models?ready=false')).toEqual(await ids('/v1/models?execution_status=all'));
    }
  });

  it('narrows the Anthropic-shaped list the same way', async () => {
    const before = await ids('/v1/models', anthropic());
    expect(before).toEqual(expect.arrayContaining(['auto', 'ready-model', 'cooling-model', ...CLAUDE_ALIASES]));

    await setReadyOnly(true);
    const after = await ids('/v1/models', anthropic());
    expect(after).toEqual(['auto', 'fusion', ...CLAUDE_ALIASES, 'ready-model']);
    expect(await ids('/v1/models?execution_status=all', anthropic())).toEqual(before);
  });

  it('does not touch the single-model retrieve route', async () => {
    await setReadyOnly(true);
    setCooldown('groq', 'ready-model', groqKey, 60_000, 'header');

    const cooling = await request('GET', '/v1/models/cooling-model', undefined, inference());
    expect(cooling.status).toBe(200);
    expect(cooling.body).toMatchObject({ id: 'cooling-model', execution_status: 'exhausted' });
    expect((await request('GET', '/v1/models/auto', undefined, inference())).status).toBe(200);
  });

  it('does not touch the Ollama list', async () => {
    const before = await request('GET', '/api/tags', undefined, inference());
    await setReadyOnly(true);
    const after = await request('GET', '/api/tags', undefined, inference());
    expect(after.raw).toBe(before.raw);
  });

  it('rejects a body that is not a strict boolean', async () => {
    for (const body of [{ enabled: 'yes' }, { enabled: 1 }, {}, { enabled: true, extra: 1 }]) {
      const response = await request('PUT', '/api/settings/models-ready-only', body, dashboard());
      expect(response.status).toBe(400);
    }
    expect(isModelsReadyOnlyDefault()).toBe(false);
  });

  it('requires a dashboard session to change', async () => {
    const response = await request('PUT', '/api/settings/models-ready-only', { enabled: true }, inference());
    expect([401, 403]).toContain(response.status);
    expect(isModelsReadyOnlyDefault()).toBe(false);
  });
});

describe('ready-only setting storage (#2051)', () => {
  let dir = '';

  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('survives a restart', () => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ready-only-'));
    const file = path.join(dir, 'db.sqlite');
    initDb(file);
    expect(isModelsReadyOnlyDefault()).toBe(false);
    getDb().prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(MODELS_READY_ONLY_SETTING, '1');
    getDb().close();

    initDb(file);
    expect(isModelsReadyOnlyDefault()).toBe(true);
    getDb().close();
  });
});
