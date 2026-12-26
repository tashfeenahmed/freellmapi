import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { clearAllCooldowns } from '../../services/ratelimit.js';
import { checkKeyHealth } from '../../services/health.js';
import { clearVerifiedDecisionProbes } from '../../services/decision.js';
import { up as formatUp, down as formatDown } from '../../db/migrations/20261130_000001_custom_decision_format.js';
import { mintDashboardToken } from '../helpers/auth.js';

// Custom decision endpoints in the System One format (#2148), against a fake
// upstream on a real localhost port.
//
// The System One shape here is the one FreeLLMAPI serves on /v1/systemone
// (routes/proxy.ts): { model, state, questions: { id: { type, instructions,
// criteria } } } in, { model, answers: { id: typed answer }, usage } out. The
// answer shapes match the llama.cpp server README and Ollama's API docs.
//
// LM Studio answers a route it does not know with HTTP 200 and an error body
// ("Unexpected endpoint or method ... Returning 200 anyway"), so a 200 proves
// nothing: only a body that parses as a decision in the configured format
// counts, for real calls and for the key health check.

type Handler = (req: { method: string; path: string; body: any }) => { status: number; body: unknown };
interface Upstream { url: string; calls: Array<{ method: string; path: string; body: any }>; close: () => Promise<void> }

async function fakeUpstream(handler: Handler): Promise<Upstream> {
  const calls: Upstream['calls'] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      const call = { method: req.method ?? '', path: req.url ?? '', body };
      calls.push(call);
      const out = handler(call);
      res.writeHead(out.status, { 'content-type': 'application/json' });
      res.end(typeof out.body === 'string' ? out.body : JSON.stringify(out.body));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    calls,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

const MODELS_OK = { status: 200, body: { object: 'list', data: [{ id: 'laya', object: 'model' }] } };

/** LM Studio's reply to a route it does not serve (body shape not verified
 *  against a real LM Studio; the issue shows only its log line). */
const lmStudioUnknownRoute = (path: string) => ({
  status: 200,
  body: { error: `Unexpected endpoint or method. (POST ${path})` },
});

/** A System One server answering every question it is asked. */
function systemOneAnswers(body: any) {
  const answers: Record<string, unknown> = {};
  for (const [id, q] of Object.entries<any>(body.questions)) {
    if (q.type === 'choice') {
      const keys = Object.keys(q.criteria);
      answers[id] = { type: 'choice', choice: keys[0], probabilities: Object.fromEntries(keys.map((k, i) => [k, i === 0 ? 0.9 : 0.1 / (keys.length - 1)])), confidence: 0.8 };
    } else if (q.type === 'noul') {
      answers[id] = { type: 'noul', noul: 0.77 };
    } else {
      answers[id] = { type: 'score', score: 1.6, legend: {}, probabilities: {}, confidence: 0.5 };
    }
  }
  return { model: body.model, answers, usage: { input_tokens: 36, output_tokens: 0 } };
}

let dashToken = '';

async function call(app: Express, method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const auth = path.startsWith('/api') ? dashToken : getUnifiedApiKey();
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth}`, ...extraHeaders },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body: json };
}

async function register(app: Express, baseUrl: string, model: string, decisionFormat?: 'decide' | 'systemone') {
  return call(app, 'POST', '/api/media/custom', {
    baseUrl, model, modality: 'decision', ...(decisionFormat ? { decisionFormat } : {}),
  });
}

const ONE_CHOICE = {
  state: 'Ordered Tuesday, arrived Thursday.',
  questions: { answer: { type: 'choice', instructions: 'Positive or negative?', criteria: { positive: null, negative: null } } },
};

function keyRow(keyId: number) {
  return getDb().prepare('SELECT status, last_health_error FROM api_keys WHERE id = ?').get(keyId) as { status: string; last_health_error: string | null };
}

describe('custom decision endpoints: System One format (#2148)', () => {
  let app: Express;
  const upstreams: Upstream[] = [];
  const start = async (h: Handler) => { const u = await fakeUpstream(h); upstreams.push(u); return u; };

  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    clearAllCooldowns(Number.MAX_SAFE_INTEGER);
    clearVerifiedDecisionProbes();
    app = createApp();
    dashToken = mintDashboardToken();
  });

  afterEach(async () => {
    await Promise.all(upstreams.splice(0).map(u => u.close()));
  });

  it('defaults to /decide: a row registered without a format calls POST {base_url}/decide', async () => {
    const up = await start(({ path }) => path === '/v1/decide'
      ? { status: 200, body: { decision: 'positive', confidence: 0.9 } }
      : { status: 404, body: { error: 'nope' } });
    const created = await register(app, up.url, 'my-decider');
    expect(created.status).toBe(201);
    expect(created.body.decisionFormat).toBe('decide');
    const res = await call(app, 'POST', '/v1/decisions', ONE_CHOICE);
    expect(res.status).toBe(200);
    expect(up.calls.map(c => c.path)).toEqual(['/v1/decide']);
    const listed = await call(app, 'GET', '/api/decisions/models');
    expect(listed.body.find((m: any) => m.modelId === 'my-decider').decisionFormat).toBe('decide');
  });

  it('sends System One in one call and maps every answer type back', async () => {
    const up = await start(({ path, body }) => path === '/v1/systemone'
      ? { status: 200, body: systemOneAnswers(body) }
      : { status: 404, body: {} });
    expect((await register(app, up.url, 'laya', 'systemone')).body.decisionFormat).toBe('systemone');
    const questions = {
      route: { type: 'choice', instructions: 'Which team?', criteria: { billing: null, shipping: 'parcels' } },
      angry: { type: 'noul', instructions: 'Is the customer angry?' },
      urgency: { type: 'score', instructions: 'How urgent?', criteria: ['can wait', 'today', 'now'] },
    };
    const res = await call(app, 'POST', '/v1/systemone', { state: 'I was charged twice.', questions });
    expect(res.status).toBe(200);
    expect(up.calls).toHaveLength(1);
    expect(up.calls[0]).toMatchObject({ method: 'POST', path: '/v1/systemone' });
    expect(up.calls[0].body).toEqual({ model: 'laya', state: 'I was charged twice.', questions });
    expect(res.body).toMatchObject({ object: 'decision', model: 'laya', provider: 'custom', usage: { input_tokens: 36, output_tokens: 0 } });
    expect(res.body.answers.route).toMatchObject({ type: 'choice', choice: 'billing', confidence: 0.8 });
    expect(res.body.answers.angry).toEqual({ type: 'noul', noul: 0.77 });
    expect(res.body.answers.urgency).toMatchObject({ type: 'score', score: 1.6 });
  });

  it('accepts a server that names its model differently, and drops answers nobody asked for', async () => {
    const up = await start(({ body }) => ({
      status: 200,
      body: { ...systemOneAnswers(body), model: 'openjev', answers: { ...systemOneAnswers(body).answers, extra: { type: 'noul', noul: 1 } } },
    }));
    await register(app, up.url, 'laya', 'systemone');
    const res = await call(app, 'POST', '/v1/decisions', ONE_CHOICE);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.answers)).toEqual(['answer']);
  });

  it('rejects a System One answer outside the question options instead of returning it', async () => {
    const up = await start(() => ({ status: 200, body: { model: 'laya', answers: { answer: { type: 'choice', choice: 'neither' } } } }));
    await register(app, up.url, 'laya', 'systemone');
    const res = await call(app, 'POST', '/v1/decisions', ONE_CHOICE);
    expect(res.status).toBe(502);
    expect(res.body).not.toHaveProperty('answers');
    expect(res.body.error.message).toMatch(/invalid choice answer for 'answer'/);
  });

  for (const format of ['decide', 'systemone'] as const) {
    it(`200 with a non-decision body (LM Studio, ${format}) fails over to the next model with a usable message`, async () => {
      const lm = await start(({ path }) => path === '/v1/models' ? MODELS_OK : lmStudioUnknownRoute(path));
      const good = await start(({ path, body }) => path === '/v1/systemone'
        ? { status: 200, body: systemOneAnswers(body) }
        : MODELS_OK);
      await register(app, lm.url, 'laya', format);
      await register(app, good.url, 'backup', 'systemone');

      const res = await call(app, 'POST', '/v1/decisions', ONE_CHOICE);
      expect(res.status).toBe(200);
      expect(res.body.model).toBe('backup');
      expect(lm.calls.map(c => c.path)).toEqual([`/v1/${format === 'decide' ? 'decide' : 'systemone'}`]);
      const logged = getDb().prepare("SELECT model_id, status, error FROM decision_requests ORDER BY id").all() as any[];
      expect(logged[0]).toMatchObject({ model_id: 'laya', status: 'error' });
      const other = format === 'decide' ? 'System One' : '/decide';
      expect(logged[0].error).toContain(`set the endpoint's format to ${other}`);
      expect(logged[0].error).toContain('Unexpected endpoint or method');
      expect(logged[1]).toMatchObject({ model_id: 'backup', status: 'ok' });

      // Pinned to the broken row (the dashboard's per-card Test), the caller
      // sees the reason and the fix.
      const row = getDb().prepare("SELECT id FROM media_models WHERE model_id = 'laya'").get() as { id: number };
      const test = await call(app, 'POST', `/api/decisions/models/${row.id}/test`);
      expect(test.status).toBe(502);
      expect(test.body.error.message).toMatch(new RegExp(`did not answer in the ${format === 'decide' ? '/decide' : 'System One'} format`));
    });

    it(`health: a decision-only endpoint answering 200 with a non-decision body (${format}) is marked failing`, async () => {
      const lm = await start(({ path }) => path === '/v1/models' ? MODELS_OK : lmStudioUnknownRoute(path));
      const created = await register(app, lm.url, 'laya', format);
      const keyId = created.body.keyId as number;

      expect(await checkKeyHealth(keyId)).toBe('error');
      const row = keyRow(keyId);
      expect(row.status).toBe('error');
      expect(row.last_health_error).toMatch(/did not answer in the .* format/);
      expect(row.last_health_error).toMatch(/set the endpoint's format to/);
      // The probe is not a served decision: nothing logged, nothing billed.
      expect((getDb().prepare('SELECT COUNT(*) AS n FROM decision_requests').get() as { n: number }).n).toBe(0);

      // The card's Test now has no usable key; it says why, not "add a
      // Cloudflare or OpenRouter key".
      const test = await call(app, 'POST', `/api/decisions/models/${created.body.modelDbId}/test`);
      expect(test.status).toBe(503);
      expect(test.body.error.message).toMatch(/failed its key check: custom decision endpoint did not answer/);
      expect(test.body.error.message).not.toMatch(/Cloudflare or OpenRouter/);
    });
  }

  // The probe is real inference on the user's server, so a configuration that
  // answered once is not probed again; only failing ones are.
  const decisionCalls = (u: Upstream) => u.calls.filter(c => c.path === '/v1/systemone' || c.path === '/v1/decide').length;

  it('probe budget: a healthy endpoint is probed once across three health checks', async () => {
    const up = await start(({ path, body }) => path === '/v1/systemone' ? { status: 200, body: systemOneAnswers(body) } : MODELS_OK);
    const keyId = (await register(app, up.url, 'laya', 'systemone')).body.keyId as number;
    for (let i = 0; i < 3; i++) expect(await checkKeyHealth(keyId)).toBe('healthy');
    expect(decisionCalls(up)).toBe(1);
    expect(up.calls.filter(c => c.path === '/v1/models')).toHaveLength(3);
  });

  it('probe budget: a served decision verifies the configuration, so the health check sends no probe', async () => {
    const up = await start(({ path, body }) => path === '/v1/systemone' ? { status: 200, body: systemOneAnswers(body) } : MODELS_OK);
    const keyId = (await register(app, up.url, 'laya', 'systemone')).body.keyId as number;
    expect((await call(app, 'POST', '/v1/decisions', ONE_CHOICE)).status).toBe(200);
    expect(await checkKeyHealth(keyId)).toBe('healthy');
    expect(decisionCalls(up)).toBe(1);
  });

  it('probe budget: a failing endpoint is probed on every check and recovers after the format is switched', async () => {
    const up = await start(({ path, body }) => path === '/v1/models' ? MODELS_OK
      : path === '/v1/systemone' ? { status: 200, body: systemOneAnswers(body) }
        : lmStudioUnknownRoute(path));
    const keyId = (await register(app, up.url, 'laya', 'decide')).body.keyId as number;
    for (let i = 1; i <= 3; i++) {
      expect(await checkKeyHealth(keyId)).toBe('error');
      expect(decisionCalls(up)).toBe(i);
    }
    await register(app, up.url, 'laya', 'systemone');
    expect(await checkKeyHealth(keyId)).toBe('healthy');
    expect(await checkKeyHealth(keyId)).toBe('healthy');
    expect(up.calls.filter(c => c.path === '/v1/decide')).toHaveLength(3);
    expect(up.calls.filter(c => c.path === '/v1/systemone')).toHaveLength(1);
  });

  it('probe budget: switching a verified endpoint to the other format probes it again', async () => {
    const up = await start(({ path, body }) => path === '/v1/models' ? MODELS_OK
      : path === '/v1/systemone' ? { status: 200, body: systemOneAnswers(body) }
        : lmStudioUnknownRoute(path));
    const keyId = (await register(app, up.url, 'laya', 'systemone')).body.keyId as number;
    expect(await checkKeyHealth(keyId)).toBe('healthy');
    expect(await checkKeyHealth(keyId)).toBe('healthy');
    expect(decisionCalls(up)).toBe(1);
    await register(app, up.url, 'laya', 'decide');
    expect(await checkKeyHealth(keyId)).toBe('error');
    expect(up.calls.filter(c => c.path === '/v1/decide')).toHaveLength(1);
  });

  it('health: the same endpoint in the right format is healthy, and switching the format recovers it', async () => {
    const lm = await start(({ path, body }) => path === '/v1/models' ? MODELS_OK
      : path === '/v1/systemone' ? { status: 200, body: systemOneAnswers(body) }
        : lmStudioUnknownRoute(path));
    const created = await register(app, lm.url, 'laya');
    const keyId = created.body.keyId as number;
    expect(await checkKeyHealth(keyId)).toBe('error');

    // Re-submitting the form with the other format is the edit path.
    expect((await register(app, lm.url, 'laya', 'systemone')).body.decisionFormat).toBe('systemone');
    expect(await checkKeyHealth(keyId)).toBe('healthy');
    expect(keyRow(keyId)).toEqual({ status: 'healthy', last_health_error: null });
    const probe = lm.calls.filter(c => c.path === '/v1/systemone').at(-1)!;
    expect(probe.body).toMatchObject({ model: 'laya', state: expect.any(String), questions: { probe: { type: 'noul' } } });
  });

  it('health: an endpoint that also serves chat keeps its status but shows the decision problem', async () => {
    const lm = await start(({ path }) => path === '/v1/models' ? MODELS_OK : lmStudioUnknownRoute(path));
    const created = await register(app, lm.url, 'laya', 'decide');
    const keyId = created.body.keyId as number;
    getDb().prepare(`INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, enabled, key_id, source)
                     VALUES ('custom', 'qwen3', 'Qwen3', 50, 50, 1, ?, 'user')`).run(keyId);

    expect(await checkKeyHealth(keyId)).toBe('healthy');
    const row = keyRow(keyId);
    expect(row.status).toBe('healthy');
    expect(row.last_health_error).toMatch(/did not answer in the \/decide format/);
  });

  it('health: any JSON 200 that is not a decision fails, not only error bodies', async () => {
    // Every route answers a model list: valid JSON, HTTP 200, not a decision.
    const lm = await start(() => MODELS_OK);
    const created = await register(app, lm.url, 'laya', 'systemone');
    expect(await checkKeyHealth(created.body.keyId as number)).toBe('error');
  });

  it('keeps a stored format when the form is submitted without one, and refuses a format on other types', async () => {
    const up = await start(() => MODELS_OK);
    await register(app, up.url, 'laya', 'systemone');
    expect((await register(app, up.url, 'laya')).body.decisionFormat).toBe('systemone');
    const wrong = await call(app, 'POST', '/api/media/custom', {
      baseUrl: up.url, model: 'img', modality: 'image', decisionFormat: 'systemone',
    });
    expect(wrong.status).toBe(400);
  });

  it('migration: a row from before the column reads as /decide and keeps working', async () => {
    const db = getDb();
    formatDown(db);
    expect((db.prepare('PRAGMA table_info(media_models)').all() as { name: string }[]).some(c => c.name === 'decision_format')).toBe(false);
    const up = await start(({ path }) => path === '/v1/decide'
      ? { status: 200, body: { decision: 'negative', confidence: 0.6 } }
      : { status: 404, body: {} });
    const key = db.prepare(`INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
                            VALUES ('custom', 'old', 'e', 'i', 't', 'unknown', 1, ?)`).run(up.url);
    db.prepare(`INSERT INTO media_models (platform, model_id, display_name, modality, priority, enabled, quota_label, key_id, endpoint_scope, source)
                VALUES ('custom', 'old-decider', 'Old', 'decision', 1, 1, 'custom endpoint', ?, ?, 'user')`).run(key.lastInsertRowid, up.url);
    formatUp(db);
    formatUp(db); // idempotent, like every guarded column add
    expect(db.prepare("SELECT decision_format FROM media_models WHERE model_id = 'old-decider'").get()).toEqual({ decision_format: null });
    const listed = await call(app, 'GET', '/api/decisions/models');
    expect(listed.body.find((m: any) => m.modelId === 'old-decider').decisionFormat).toBe('decide');
  });

  it('keys export/import round trip leaves the endpoint and its decision format intact', async () => {
    const up = await start(({ path, body }) => path === '/v1/systemone'
      ? { status: 200, body: systemOneAnswers(body) }
      : MODELS_OK);
    await register(app, up.url, 'laya', 'systemone');
    const exported = await call(app, 'GET', '/api/keys/export?format=json', undefined, { 'x-reauth-password': 'password123' });
    expect(exported.status).toBe(200);
    const custom = exported.body.keys.find((k: any) => k.platform === 'custom');
    expect(custom.baseUrl).toBe(up.url);

    // The import route takes the exported file as a multipart upload.
    const server = app.listen(0, '127.0.0.1');
    if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
    const form = new FormData();
    form.append('file', new Blob([JSON.stringify(exported.body)], { type: 'application/json' }), 'freellmapi-keys.json');
    const imported = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/keys/import`, {
      method: 'POST', headers: { Authorization: `Bearer ${dashToken}` }, body: form,
    });
    server.close();
    expect(imported.status).toBeLessThan(300);
    expect(await imported.json()).toMatchObject({ errors: [] });
    const rows = getDb().prepare("SELECT model_id, decision_format FROM media_models WHERE platform = 'custom'").all();
    expect(rows).toEqual([{ model_id: 'laya', decision_format: 'systemone' }]);
    const res = await call(app, 'POST', '/v1/decisions', ONE_CHOICE);
    expect(res.status).toBe(200);
    expect(up.calls.filter(c => c.path === '/v1/systemone')).toHaveLength(1);
  });
});
