import { describe, it, expect, beforeEach } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { getDb, getUnifiedApiKey, initDb } from '../../db/index.js';
import { mintDashboardToken } from '../helpers/auth.js';
import {
  MODELS_PROVIDER_QUALIFIED_SETTING,
  buildModelListing,
  isModelsProviderQualifiedEnabled,
} from '../../services/model-listing.js';
import { getModelGroups, resolveRequestedIdForDispatch, setUnifyEnabled } from '../../services/model-groups.js';
import { clearCooldownsForKey, setCooldown } from '../../services/ratelimit.js';
import { retireCatalogModelUpstream } from '../../services/model-state.js';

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
const dashboard = () => ({ Authorization: `Bearer ${dashToken}` });

function seedModel(
  platform: string,
  modelId: string,
  opts: {
    displayName?: string;
    enabled?: number;
    keyId?: number | null;
    endpointScope?: string;
    supportsTools?: number;
    contextWindow?: number;
  } = {},
): number {
  const db = getDb();
  return Number(db.prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label,
                        rpm_limit, rpd_limit, tpm_limit, tpd_limit, monthly_token_budget, context_window,
                        enabled, supports_tools, key_id, endpoint_scope)
    VALUES (?, ?, ?, 5, 5, 'Medium', NULL, NULL, NULL, NULL, '', ?, ?, ?, ?, ?)
  `).run(
    platform,
    modelId,
    opts.displayName ?? modelId,
    opts.contextWindow ?? 128_000,
    opts.enabled ?? 1,
    opts.supportsTools ?? 1,
    opts.keyId ?? null,
    opts.endpointScope ?? '',
  ).lastInsertRowid);
}

function seedKey(platform: string, opts: { label?: string; baseUrl?: string | null; status?: string } = {}): number {
  keySeq += 1;
  return Number(getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url, model_scope_json)
    VALUES (?, ?, 'x', 'x', 'x', ?, 1, ?, NULL)
  `).run(
    platform,
    opts.label ?? `${platform}-${keySeq}`,
    opts.status ?? 'healthy',
    opts.baseUrl ?? null,
  ).lastInsertRowid);
}

async function setQualified(enabled: boolean) {
  const res = await request('PUT', '/api/settings/models-provider-qualified', { enabled }, dashboard());
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ enabled });
}

describe('GET /v1/models optional provider-qualified discovery (#2634)', () => {
  let groqModelId = 0;
  let openrouterModelId = 0;
  let relayAModelId = 0;
  let groqKeyId = 0;

  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
    const db = getDb();
    db.prepare('DELETE FROM api_keys').run();
    db.prepare('DELETE FROM fallback_config').run();
    db.prepare('DELETE FROM profile_models').run();
    db.prepare('DELETE FROM models').run();

    groqKeyId = seedKey('groq', { label: 'Groq Main' });
    clearCooldownsForKey(groqKeyId);
    seedKey('openrouter', { label: 'OpenRouter Main' });
    const relayAKey = seedKey('custom', {
      label: 'Relay Alpha',
      baseUrl: 'https://relay-a.example.com/v1',
    });

    groqModelId = seedModel('groq', 'llama-3.3-70b', { displayName: 'Llama 3.3 70B' });
    openrouterModelId = seedModel('openrouter', 'llama-3.3-70b', { displayName: 'Llama 3.3 70B', supportsTools: 0 });
    relayAModelId = seedModel('custom', 'llama-3.3-70b', {
      displayName: 'Llama 3.3 70B',
      keyId: relayAKey,
      endpointScope: 'https://relay-a.example.com/v1',
    });
    seedModel('mistral', 'no-key-model', { displayName: 'No Key Model' });
    seedModel('cerebras', 'disabled-model', { displayName: 'Disabled Model', enabled: 0 });
    const retiredId = seedModel('cohere', 'retired-model', { displayName: 'Retired Model' });
    retireCatalogModelUpstream(db, retiredId, 'cohere', 'retired-model', '410 model_decommissioned');
  });

  it('is off by default and preserves the unified catalog byte-for-byte', async () => {
    expect(isModelsProviderQualifiedEnabled()).toBe(false);
    expect(await request('GET', '/api/settings/models-provider-qualified', undefined, dashboard()))
      .toMatchObject({ status: 200, body: { enabled: false } });

    const before = await request('GET', '/v1/models', undefined, inference());
    expect(before.status).toBe(200);
    const ids = before.body.data.map((m: { id: string }) => m.id);
    expect(ids).not.toContain('groq:llama-3.3-70b');
    expect(ids).not.toContain('openrouter:llama-3.3-70b');
    expect(ids).not.toContain('custom:llama-3.3-70b#relay-a.example.com-v1');

    await setQualified(true);
    await setQualified(false);
    const after = await request('GET', '/v1/models', undefined, inference());
    expect(after.raw).toBe(before.raw);
  });

  it('rejects malformed settings payloads and inference keys on the admin route', async () => {
    expect((await request('PUT', '/api/settings/models-provider-qualified', { enabled: 'yes' }, dashboard())).status).toBe(400);
    expect([401, 403]).toContain(
      (await request('PUT', '/api/settings/models-provider-qualified', { enabled: true }, inference())).status,
    );
    expect(isModelsProviderQualifiedEnabled()).toBe(false);
  });

  it('exposes provider- and endpoint-qualified ids alongside unified entries when enabled', async () => {
    const unifiedBefore = buildModelListing();
    await setQualified(true);
    expect(getDb().prepare('SELECT value FROM settings WHERE key = ?').get(MODELS_PROVIDER_QUALIFIED_SETTING))
      .toEqual({ value: '1' });

    // Non-OpenAI listing helper remains untouched (no double counting).
    expect(buildModelListing().models.length).toBe(unifiedBefore.models.length);
    expect(buildModelListing().autoContextWindow).toBe(unifiedBefore.autoContextWindow);

    const res = await request('GET', '/v1/models', undefined, inference());
    expect(res.status).toBe(200);
    const byId = new Map<string, any>(res.body.data.map((m: any) => [m.id, m]));

    expect(byId.has('groq:llama-3.3-70b')).toBe(true);
    expect(byId.get('groq:llama-3.3-70b').name).toBe('Llama 3.3 70B (groq)');
    expect(byId.get('groq:llama-3.3-70b').owned_by).toBe('groq');
    expect(byId.get('groq:llama-3.3-70b').available).toBe(true);

    expect(byId.has('openrouter:llama-3.3-70b')).toBe(true);
    expect(byId.get('openrouter:llama-3.3-70b').supports_tools).toBe(false);

    const relayEntry = byId.get('custom:llama-3.3-70b#relay-a.example.com-v1');
    expect(relayEntry).toBeDefined();
    expect(relayEntry.name).toBe('Llama 3.3 70B (Relay Alpha)');
    expect(relayEntry.owned_by).toBe('custom');

    // Keyless model is advertised as needsKey; disabled/retired models stay hidden.
    expect(byId.get('mistral:no-key-model')?.execution_status).toBe('needsKey');
    expect(byId.get('mistral:no-key-model')?.available).toBe(false);
    expect(byId.has('cerebras:disabled-model')).toBe(false);
    expect(byId.has('cohere:retired-model')).toBe(false);

    // Every exposed qualified id resolves strictly to its own row.
    const groups = getModelGroups();
    expect(resolveRequestedIdForDispatch('groq:llama-3.3-70b', groups)?.memberDbIds).toEqual([groqModelId]);
    expect(resolveRequestedIdForDispatch('openrouter:llama-3.3-70b', groups)?.memberDbIds).toEqual([openrouterModelId]);
    expect(resolveRequestedIdForDispatch('custom:llama-3.3-70b#relay-a.example.com-v1', groups)?.memberDbIds)
      .toEqual([relayAModelId]);
  });

  it('supports query parameter overrides and combines with capability/readiness filters', async () => {
    const on = await request('GET', '/v1/models?provider_qualified=true&platform=groq&supports_tools=true', undefined, inference());
    expect(on.status).toBe(200);
    const onIds = on.body.data.map((m: { id: string }) => m.id);
    expect(onIds).toContain('groq:llama-3.3-70b');
    expect(onIds).not.toContain('openrouter:llama-3.3-70b');

    await setQualified(true);
    const off = await request('GET', '/v1/models?provider_qualified=false', undefined, inference());
    expect(off.status).toBe(200);
    expect(off.body.data.map((m: { id: string }) => m.id)).not.toContain('groq:llama-3.3-70b');

    const bad = await request('GET', '/v1/models?provider_qualified=maybe', undefined, inference());
    expect(bad.status).toBe(400);
    expect(bad.body.error.param).toBe('provider_qualified');

    setCooldown('groq', 'llama-3.3-70b', groqKeyId, 60_000, 'header');
    const readyOnly = await request('GET', '/v1/models?execution_status=ready', undefined, inference());
    expect(readyOnly.status).toBe(200);
    expect(readyOnly.body.data.map((m: { id: string }) => m.id)).not.toContain('groq:llama-3.3-70b');
    expect(readyOnly.body.data.map((m: { id: string }) => m.id)).toContain('openrouter:llama-3.3-70b');
    clearCooldownsForKey(groqKeyId);
  });

  it('lists no qualified id while unify is off, because chat cannot route one then', async () => {
    await setQualified(true);
    setUnifyEnabled(false);
    const listed = await request('GET', '/v1/models', undefined, inference());
    expect(listed.body.data.filter((m: { id: string }) => /^(groq|openrouter|custom|mistral):/.test(m.id))).toEqual([]);
  });

  it('retrieves a listed qualified id byte-for-byte via GET /v1/models/:id when enabled', async () => {
    await setQualified(true);
    const listed = await request('GET', '/v1/models', undefined, inference());
    const expected = listed.body.data.find((m: any) => m.id === 'groq:llama-3.3-70b');
    expect(expected).toBeDefined();

    const retrieved = await request('GET', '/v1/models/groq:llama-3.3-70b', undefined, inference());
    expect(retrieved.status).toBe(200);
    expect(retrieved.body).toEqual(expected);
  });
});
