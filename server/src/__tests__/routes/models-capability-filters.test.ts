import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { getDb, getUnifiedApiKey, initDb } from '../../db/index.js';
import { setModelsReadyOnlyDefault } from '../../services/model-listing.js';

// #2555: a client asks GET /v1/models for the models that can do something
// (tools, vision, a large window, one provider) instead of receiving the whole
// catalog with the parameter silently dropped.

let app: Express;

async function get(urlPath: string) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const { port } = server.address() as { port: number };
  const response = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    headers: { Authorization: `Bearer ${getUnifiedApiKey()}` },
  });
  const body = await response.json() as any;
  server.close();
  return { status: response.status, body };
}

const SEEDED = ['tools-large', 'vision-small', 'unknown-window'];

// Only the seeded catalog rows: `auto` and `fusion` are always listed.
async function catalogIds(query: string): Promise<string[]> {
  const { status, body } = await get(`/v1/models?${query}`);
  expect(status).toBe(200);
  return body.data.map((m: { id: string }) => m.id).filter((id: string) => SEEDED.includes(id)).sort();
}

function seedModel(platform: string, modelId: string, contextWindow: number | null, tools: number, vision: number) {
  getDb().prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label,
                        rpm_limit, rpd_limit, tpm_limit, tpd_limit, monthly_token_budget, context_window,
                        supports_tools, supports_vision, enabled)
    VALUES (?, ?, ?, 5, 5, 'Medium', NULL, NULL, NULL, NULL, '', ?, ?, ?, 1)
  `).run(platform, modelId, modelId, contextWindow, tools, vision);
}

describe('GET /v1/models capability filters (#2555)', () => {
  const previousUnify = process.env.UNIFY_MODELS;

  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    process.env.UNIFY_MODELS = 'false';
    initDb(':memory:');
    app = createApp();
    const db = getDb();
    for (const table of ['api_keys', 'fallback_config', 'profile_models', 'models']) db.prepare(`DELETE FROM ${table}`).run();
    seedModel('groq', 'tools-large', 262144, 1, 0);
    seedModel('mistral', 'vision-small', 32768, 0, 1);
    seedModel('mistral', 'unknown-window', null, 1, 0);
    db.prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
      VALUES ('mistral', 'mistral-1', 'x', 'x', 'x', 'healthy', 1)
    `).run();
  });

  afterEach(() => {
    if (previousUnify === undefined) delete process.env.UNIFY_MODELS;
    else process.env.UNIFY_MODELS = previousUnify;
  });

  it.each([
    // The listing advertises 209715 of the raw 262144, and the filter uses that value.
    ['min_context=209715', ['tools-large']],
    ['min_context=209716', []],
    ['min_context=0', ['tools-large', 'vision-small']],
    ['supports_tools=true', ['tools-large', 'unknown-window']],
    ['supports_tools=false', ['vision-small']],
    ['supports_vision=true', ['vision-small']],
    ['platform=Mistral', ['unknown-window', 'vision-small']],
    ['platform=mistral&supports_tools=true', ['unknown-window']],
    ['execution_status=ready&supports_tools=true', ['unknown-window']],
    ['platform=nobody', []],
  ])('?%s lists the matching models', async (query, expected) => {
    expect(await catalogIds(query)).toEqual(expected);
  });

  it('lists the values the filters match on', async () => {
    const { body } = await get('/v1/models?platform=groq');
    expect(body.data.find((m: { id: string }) => m.id === 'tools-large')).toMatchObject({
      context_window: 209715, platforms: ['groq'], supports_tools: true, supports_vision: false,
    });
  });

  it('keeps the ready-only default when only a capability is named', async () => {
    setModelsReadyOnlyDefault(true);
    expect(await catalogIds('supports_tools=true')).toEqual(['unknown-window']);
  });

  it.each(['min_context=200k', 'min_context=-1', 'supports_tools=maybe', 'supports_vision=', 'platform='])(
    'rejects ?%s instead of returning the full catalog', async query => {
      const { status, body } = await get(`/v1/models?${query}`);
      expect(status).toBe(400);
      expect(body.error).toMatchObject({ type: 'invalid_request_error', param: query.split('=')[0] });
    });
});
