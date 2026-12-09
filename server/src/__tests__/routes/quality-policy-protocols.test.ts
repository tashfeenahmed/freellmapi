import dns from 'node:dns';
import { clearCache } from '../../services/cache.js';
import { computeIdempotencyFingerprint, hashIdempotencyKey, storeIdempotencyResult } from '../../services/idempotency.js';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { setRoutingStrategy } from '../../services/router.js';
import { mintDashboardToken } from '../helpers/auth.js';

let app: Express;
let token: string;
let paid: number;
let free: number;
let weak: number;
let serial = 0;
const floor = { sizeLabel: 'Large', intelligenceRank: 10 };
function policy() { return { floor, paidFallbackModelDbId: paid }; }
function model(name: string, priority: number, size = 'Large', rank = 10, source = 'catalog', platform = 'groq', keyId: number | null = null) {
  const db = getDb();
  const id = Number(db.prepare(`INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, source, context_window, supports_tools, enabled, key_id)
    VALUES (?, ?, ?, ?, 1, ?, ?, 128000, 1, 1, ?)`).run(platform, `${name}-${++serial}`, name, rank, size, source, keyId).lastInsertRowid);
  db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, ?, 1)').run(id, priority);
  return id;
}
function key(platform: string, baseUrl: string | null = null) {
  const s = encrypt('synthetic-only-key');
  return Number(getDb().prepare(`INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
    VALUES (?, 'quality-test', ?, ?, ?, 'healthy', 1, ?)`).run(platform, s.encrypted, s.iv, s.authTag, baseUrl).lastInsertRowid);
}
async function request(method: string, body?: unknown, authenticated = true, path = '/api/fallback/quality-policy', extraHeaders: Record<string, string> = {}) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(r => server.once('listening', r));
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', ...extraHeaders };
    if (authenticated) headers.Authorization = ['Bearer', path.startsWith('/api/fallback') ? token : getUnifiedApiKey()].join(' ');
    const res = await fetch(`http://127.0.0.1:${(server.address() as any).port}${path}`, {
      method, headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const raw = await res.text();
    let json: any = null;
    try { json = JSON.parse(raw); } catch { /* SSE/NDJSON */ }
    return { status: res.status, body: json, raw, headers: res.headers };
  } finally { await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve())); }
}
beforeEach(() => {
  clearCache();
  vi.stubEnv('RESPONSE_CACHE_PERSIST', 'false');
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  const db = getDb();
  db.prepare('DELETE FROM profile_models').run();
  db.prepare('DELETE FROM fallback_config').run();
  db.prepare('DELETE FROM models').run();
  db.prepare('DELETE FROM api_keys').run();
  db.prepare("DELETE FROM settings WHERE key = 'active_profile_id'").run();
  key('groq');
  const paidKey = key('custom', 'https://synthetic.invalid/v1');
  weak = model('weak', 1, 'Small', 1);
  paid = model('paid', 2, 'Frontier', 1, 'user', 'custom', paidKey);
  free = model('floor-equal', 3);
  setRoutingStrategy('priority');
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('ollama_emulation', 'key-required')").run();
  const profileId = Number(db.prepare("INSERT INTO profiles (name, auto_include_new_models) VALUES ('quality-chain', 0)").run().lastInsertRowid);
  for (const id of [weak, paid, free]) db.prepare('INSERT INTO profile_models (profile_id, model_db_id, priority, enabled) VALUES (?, ?, ?, 1)').run(profileId, id, id);
  app = createApp();
  token = mintDashboardToken();
});
afterEach(() => { clearCache(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('quality policy protocol and replay boundaries', () => {
  const modelName = (id: number) => (getDb().prepare('SELECT model_id FROM models WHERE id = ?').get(id) as { model_id: string }).model_id;
  function upstream(answer: (model: string) => boolean) {
    // Exercise the URL guard without doing DNS or contacting a real provider.
    vi.spyOn(dns.promises, 'lookup').mockResolvedValue([{ address: '203.0.113.1', family: 4 }] as any);
    const calls: string[] = [];
    const original = global.fetch;
    vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      const u = new URL(String(url));
      if (u.hostname === '127.0.0.1') return original(url, init);
      if (u.hostname !== 'api.groq.com' && u.hostname !== 'synthetic.invalid') throw new Error(`Unexpected network target: ${u.hostname}`);
      const body = JSON.parse(String(init?.body));
      calls.push(body.model);
      if (body.stream && answer(body.model)) {
        const chunk = { id: 'synthetic-stream', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: 'synthetic answer' }, finish_reason: null }] };
        const done = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } };
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(done)}\n\ndata: [DONE]\n\n`, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      return answer(body.model)
        ? new Response(JSON.stringify({ id: 'synthetic-completion', object: 'chat.completion', model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'synthetic answer' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        : new Response(JSON.stringify({ error: { message: 'model not found', code: 'model_not_found' } }), { status: 404, headers: { 'Content-Type': 'application/json' } });
    });
    return calls;
  }
  const protocols = [
    { name: 'chat', path: (_m: string | undefined, _s: boolean) => '/v1/chat/completions', body: (m: string | undefined, s: boolean) => ({ model: m, stream: s, messages: [{ role: 'user', content: 'protocol floor request' }] }) },
    { name: 'legacy completions', path: (_m: string | undefined, _s: boolean) => '/v1/completions', body: (m: string | undefined, s: boolean) => ({ model: m, stream: s, prompt: 'protocol floor request' }) },
    { name: 'Responses', path: (_m: string | undefined, _s: boolean) => '/v1/responses', body: (m: string | undefined, s: boolean) => ({ model: m, stream: s, input: 'protocol floor request' }) },
    { name: 'Anthropic', path: (_m: string | undefined, _s: boolean) => '/v1/messages', body: (m: string | undefined, s: boolean) => ({ model: m, stream: s, max_tokens: 32, messages: [{ role: 'user', content: 'protocol floor request' }] }) },
    { name: 'Gemini', path: (m: string | undefined, s: boolean) => `/v1beta/models/${encodeURIComponent(m || 'auto')}:${s ? 'streamGenerateContent?alt=sse' : 'generateContent'}`, body: (_m: string | undefined, _s: boolean) => ({ contents: [{ role: 'user', parts: [{ text: 'protocol floor request' }] }] }) },
    { name: 'Ollama chat', path: (_m: string | undefined, _s: boolean) => '/api/chat', body: (m: string | undefined, s: boolean) => ({ model: m, stream: s, messages: [{ role: 'user', content: 'protocol floor request' }] }) },
    { name: 'Ollama generate', path: (_m: string | undefined, _s: boolean) => '/api/generate', body: (m: string | undefined, s: boolean) => ({ model: m, stream: s, prompt: 'protocol floor request' }) },
  ];
  for (const protocol of protocols) {
    describe(protocol.name, () => {
      it.each([false, true])('enforces policy through the real protocol (stream=%s)', async stream => {
        expect((await request('PUT', { qualityPolicy: policy() })).status).toBe(200);
        const calls = upstream(() => true);
        const result = await request('POST', protocol.body('auto', stream), true, protocol.path('auto', stream));
        expect(result.status).toBe(200);
        expect(result.raw).toContain('synthetic answer');
        expect(calls).toEqual([modelName(free)]);
      });
      it.each([undefined, '', 'AUTO', 'auto:smart', 'AuTo:quality-chain'])('does not interpret auto selector %s as an explicit pin', async selector => {
        expect((await request('PUT', { qualityPolicy: policy() })).status).toBe(200);
        const calls = upstream(() => true);
        const result = await request('POST', protocol.body(selector, false), true, protocol.path(selector, false));
        expect(result.status).toBe(200);
        expect(calls).toEqual([modelName(free)]);
      });
      it.each([false, true])('fails closed on malformed policy through the real protocol (stream=%s)', async stream => {
        getDb().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('routing_quality_policy', '{broken-json')").run();
        const calls = upstream(() => true);
        const result = await request('POST', protocol.body('auto', stream), true, protocol.path('auto', stream));
        expect(result.status).toBe(503);
        expect(calls).toEqual([]);
      });
      it('retains deliberate explicit below-floor pins', async () => {
        expect((await request('PUT', { qualityPolicy: policy() })).status).toBe(200);
        const calls = upstream(() => true);
        const pin = modelName(weak);
        expect((await request('POST', protocol.body(pin, false), true, protocol.path(pin, false))).status).toBe(200);
        expect(calls).toEqual([pin]);
      });
    });
  }
  it.each([false, true])('does not replay a weak cached response after enable (stream=%s)', async stream => {
    vi.stubEnv('RESPONSE_CACHE', 'true');
    const calls = upstream(() => true);
    const body = protocols[0].body('auto', stream);
    expect((await request('POST', body, true, '/v1/chat/completions')).headers.get('x-freellm-cache')).toBe('MISS');
    const hit = await request('POST', body, true, '/v1/chat/completions');
    expect(hit.headers.get('x-freellm-cache')).toBe('HIT');
    expect(hit.raw).toContain('synthetic answer');
    expect(calls).toEqual([modelName(weak)]);
    expect((await request('PUT', { qualityPolicy: policy() })).status).toBe(200);
    for (let i = 0; i < 2; i++) {
      const fresh = await request('POST', body, true, '/v1/chat/completions');
      expect(fresh.status).toBe(200);
      expect(fresh.headers.get('x-freellm-cache')).toBe('OFF');
    }
    expect(calls).toEqual([modelName(weak), modelName(free), modelName(free)]);
  });
  it.each([false, true])('rejects malformed policy before cache replay (stream=%s)', async stream => {
    vi.stubEnv('RESPONSE_CACHE', 'true');
    const calls = upstream(() => true);
    const body = protocols[0].body('auto', stream);
    await request('POST', body, true, '/v1/chat/completions');
    expect((await request('POST', body, true, '/v1/chat/completions')).headers.get('x-freellm-cache')).toBe('HIT');
    getDb().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('routing_quality_policy', '{broken-json')").run();
    const refused = await request('POST', body, true, '/v1/chat/completions');
    expect(refused.status).toBe(503);
    expect(refused.body.error.message).toMatch(/invalid saved quality policy/i);
    expect(calls).toEqual([modelName(weak)]);
  });
  it.each([false, true])('preserves explicit-pin caching under enabled or malformed auto policy (stream=%s)', async stream => {
    vi.stubEnv('RESPONSE_CACHE', 'true');
    await request('PUT', { qualityPolicy: policy() });
    const calls = upstream(() => true);
    const body = protocols[0].body(modelName(weak), stream);
    expect((await request('POST', body, true, '/v1/chat/completions')).headers.get('x-freellm-cache')).toBe('MISS');
    expect((await request('POST', body, true, '/v1/chat/completions')).headers.get('x-freellm-cache')).toBe('HIT');
    getDb().prepare("UPDATE settings SET value = '{broken-json' WHERE key = 'routing_quality_policy'").run();
    const hit = await request('POST', body, true, '/v1/chat/completions');
    expect(hit.status).toBe(200);
    expect(hit.headers.get('x-freellm-cache')).toBe('HIT');
    expect(calls).toEqual([modelName(weak)]);
  });
  it('replays a completed free policy response without another dispatch', async () => {
    vi.stubEnv('RESPONSE_CACHE', 'true');
    await request('PUT', { qualityPolicy: policy() });
    const calls = upstream(() => true);
    const body = protocols[0].body('auto', false);
    const headers = { 'Idempotency-Key': 'synthetic-policy-retry' };
    const first = await request('POST', body, true, '/v1/chat/completions', headers);
    expect(first.status).toBe(200);
    expect(first.headers.get('x-freellm-cache')).toBe('OFF');
    const replay = await request('POST', body, true, '/v1/chat/completions', headers);
    expect(replay.status).toBe(200);
    expect(replay.headers.get('x-routed-via')).toBe('idempotency');
    expect(replay.body).toEqual({ ...first.body, execution_id: replay.body.execution_id });
    expect(calls).toEqual([modelName(free)]);
  });
  it.each([{ messages: [{ role: 'user', content: 'changed policy request' }] }, { seed: 42 }, { stop: 'END' }, { parallel_tool_calls: false }])('conflicts without dispatch when an enabled-policy retry changes its body: %j', async changed => {
    vi.stubEnv('RESPONSE_CACHE', 'false');
    await request('PUT', { qualityPolicy: policy() });
    const calls = upstream(() => true);
    const body = protocols[0].body('auto', false);
    const headers = { 'Idempotency-Key': 'synthetic-body-conflict' };
    expect((await request('POST', body, true, '/v1/chat/completions', headers)).status).toBe(200);
    expect((await request('POST', { ...body, ...changed }, true, '/v1/chat/completions', headers)).status).toBe(409);
    expect(calls).toEqual([modelName(free)]);
  });
  it('checks idempotency replay and conflict before ordinary cache hits while policy is off', async () => {
    vi.stubEnv('RESPONSE_CACHE', 'true');
    const calls = upstream(() => true);
    const body = protocols[0].body('auto', false);
    const headers = { 'Idempotency-Key': 'synthetic-cache-precedence' };
    expect((await request('POST', body, true, '/v1/chat/completions', headers)).status).toBe(200);
    expect((await request('POST', body, true, '/v1/chat/completions')).headers.get('x-freellm-cache')).toBe('HIT');
    expect((await request('POST', body, true, '/v1/chat/completions', headers)).headers.get('x-routed-via')).toBe('idempotency');
    const changed = { ...body, messages: [{ role: 'user', content: 'different cached request' }] };
    expect((await request('POST', changed, true, '/v1/chat/completions')).status).toBe(200);
    expect((await request('POST', changed, true, '/v1/chat/completions')).headers.get('x-freellm-cache')).toBe('HIT');
    expect((await request('POST', changed, true, '/v1/chat/completions', headers)).status).toBe(409);
    expect(calls).toEqual([modelName(weak), modelName(weak)]);
  });
  it.each(['off', 'pin'] as const)('preserves existing legacy fingerprints for %s requests', async mode => {
    vi.stubEnv('RESPONSE_CACHE', 'true');
    const selector = mode === 'pin' ? modelName(weak) : 'auto';
    const body = protocols[0].body(selector, false);
    const headers = { 'Idempotency-Key': 'synthetic-legacy-fingerprint' };
    const fingerprint = computeIdempotencyFingerprint({ model: selector, messages: [{ role: 'user', content: 'protocol floor request' }], generationOptions: {} });
    const original = { id: 'legacy-completion', model: modelName(weak), choices: [{ message: { role: 'assistant', content: 'original legacy answer' } }] };
    storeIdempotencyResult(hashIdempotencyKey(headers['Idempotency-Key']), fingerprint, 200, original);
    const calls = upstream(() => true);
    const policies = mode === 'pin' ? [policy(), { ...policy(), floor: { ...floor, intelligenceRank: 9 } }, null] : [null];
    for (const next of policies) {
      expect((await request('PUT', { qualityPolicy: next })).status).toBe(200);
      const replay = await request('POST', body, true, '/v1/chat/completions', headers);
      expect(replay.status).toBe(200);
      expect(replay.headers.get('x-routed-via')).toBe('idempotency');
      expect(replay.body).toEqual({ ...original, execution_id: replay.body.execution_id });
    }
    if (mode === 'pin') {
      getDb().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('routing_quality_policy', '{broken-json')").run();
      expect((await request('POST', body, true, '/v1/chat/completions', headers)).headers.get('x-routed-via')).toBe('idempotency');
    }
    expect(calls).toEqual([]);
  });
  it('fingerprints the validated policy canonically and keeps its pre-dispatch snapshot', async () => {
    vi.stubEnv('RESPONSE_CACHE', 'false');
    await request('PUT', { qualityPolicy: policy() });
    const originalPolicy = policy();
    const calls = upstream(() => {
      getDb().prepare("UPDATE settings SET value = ? WHERE key = 'routing_quality_policy'")
        .run(JSON.stringify({ ...policy(), floor: { ...floor, intelligenceRank: 9 } }));
      return true;
    });
    const body = protocols[0].body('auto', false);
    const headers = { 'Idempotency-Key': 'synthetic-snapshot-retry' };
    expect((await request('POST', body, true, '/v1/chat/completions', headers)).status).toBe(200);
    expect((await request('POST', body, true, '/v1/chat/completions', headers)).status).toBe(409);
    // Equivalent persisted JSON with different key order is the same policy.
    getDb().prepare("UPDATE settings SET value = ? WHERE key = 'routing_quality_policy'")
      .run(JSON.stringify({ paidFallbackModelDbId: originalPolicy.paidFallbackModelDbId, floor: { intelligenceRank: floor.intelligenceRank, sizeLabel: floor.sizeLabel } }));
    expect((await request('POST', body, true, '/v1/chat/completions', headers)).headers.get('x-routed-via')).toBe('idempotency');
    expect(calls).toEqual([modelName(free)]);
  });
  it('replays the original paid completion even after free capacity returns', async () => {
    vi.stubEnv('RESPONSE_CACHE', 'true');
    await request('PUT', { qualityPolicy: policy() });
    getDb().prepare('UPDATE fallback_config SET enabled = 0 WHERE model_db_id = ?').run(free);
    const calls = upstream(() => true);
    const body = protocols[0].body('auto', false);
    const headers = { 'Idempotency-Key': 'synthetic-paid-policy-retry' };
    const first = await request('POST', body, true, '/v1/chat/completions', headers);
    expect(first.status).toBe(200);
    expect(first.body.model).toBe(modelName(paid));
    getDb().prepare('UPDATE fallback_config SET enabled = 1 WHERE model_db_id = ?').run(free);
    const replay = await request('POST', body, true, '/v1/chat/completions', headers);
    expect(replay.status).toBe(200);
    expect(replay.headers.get('x-routed-via')).toBe('idempotency');
    expect(replay.body).toEqual({ ...first.body, execution_id: replay.body.execution_id });
    expect(calls).toEqual([modelName(paid)]);
    const fresh = await request('POST', body, true, '/v1/chat/completions', { 'Idempotency-Key': 'synthetic-new-turn' });
    expect(fresh.status).toBe(200);
    expect(fresh.body.model).toBe(modelName(free));
    expect(calls).toEqual([modelName(paid), modelName(free)]);
  });
  it.each(['enable', 'floor', 'tail', 'clear'] as const)('conflicts without dispatch after policy %s, even with a legacy cache hit', async change => {
    vi.stubEnv('RESPONSE_CACHE', 'true');
    const calls = upstream(() => true);
    const body = protocols[0].body('auto', false);
    const headers = { 'Idempotency-Key': 'synthetic-policy-change' };
    // Keep a genuine ordinary cache entry available across enable/clear.
    expect((await request('POST', body, true, '/v1/chat/completions')).status).toBe(200);
    expect((await request('POST', body, true, '/v1/chat/completions')).headers.get('x-freellm-cache')).toBe('HIT');
    if (change !== 'enable') expect((await request('PUT', { qualityPolicy: policy() })).status).toBe(200);
    if (change === 'clear') getDb().prepare('UPDATE fallback_config SET enabled = 0 WHERE model_db_id = ?').run(free);
    expect((await request('POST', body, true, '/v1/chat/completions', { ...headers, 'X-FreeLLM-Cache': 'off' })).status).toBe(200);
    const before = [...calls];
    const tail = change === 'tail' ? model('alternate-paid', 4, 'Frontier', 1, 'user', 'custom', key('custom', 'https://synthetic.invalid/v1')) : paid;
    const next = change === 'clear' ? null : { ...policy(), floor: change === 'floor' ? { ...floor, intelligenceRank: 9 } : floor, paidFallbackModelDbId: tail };
    expect((await request('PUT', { qualityPolicy: next })).status).toBe(200);
    const conflict = await request('POST', body, true, '/v1/chat/completions', headers);
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.message).toBe('idempotency_key_conflict');
    expect(calls).toEqual(before);
    expect(before).toEqual([modelName(weak), modelName(change === 'enable' ? weak : change === 'clear' ? paid : free)]);
    if (change === 'clear') expect((await request('POST', body, true, '/v1/chat/completions')).headers.get('x-freellm-cache')).toBe('HIT');
    expect(calls).toEqual(before);
  });
  it('validates malformed auto policy before a completed idempotency replay', async () => {
    vi.stubEnv('RESPONSE_CACHE', 'false');
    await request('PUT', { qualityPolicy: policy() });
    const calls = upstream(() => true);
    const body = protocols[0].body('auto', false);
    const headers = { 'Idempotency-Key': 'synthetic-malformed-retry' };
    expect((await request('POST', body, true, '/v1/chat/completions', headers)).status).toBe(200);
    expect((await request('POST', body, true, '/v1/chat/completions', headers)).headers.get('x-routed-via')).toBe('idempotency');
    getDb().prepare("UPDATE settings SET value = '{broken-json' WHERE key = 'routing_quality_policy'").run();
    const refused = await request('POST', body, true, '/v1/chat/completions', headers);
    expect(refused.status).toBe(503);
    expect(refused.body.error.message).toMatch(/invalid saved quality policy/i);
    expect(calls).toEqual([modelName(free)]);
  });
  it.each(['off', 'enabled'] as const)('retains baseline no-idempotency support for streaming with policy %s', async mode => {
    vi.stubEnv('RESPONSE_CACHE', 'false');
    if (mode === 'enabled') await request('PUT', { qualityPolicy: policy() });
    const calls = upstream(() => true);
    const body = protocols[0].body('auto', true);
    const headers = { 'Idempotency-Key': 'synthetic-stream-retry' };
    for (let i = 0; i < 2; i++) {
      const result = await request('POST', body, true, '/v1/chat/completions', headers);
      expect(result.status).toBe(200);
      expect(result.raw).toContain('synthetic answer');
      expect(result.headers.get('x-routed-via')).not.toBe('idempotency');
    }
    expect(calls).toEqual(Array(2).fill(modelName(mode === 'enabled' ? free : weak)));
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM idempotency_claims').get()).toEqual({ n: 0 });
  });
  it.each([false, true])('does not store paid policy responses in the ordinary cache for replay after clear (stream=%s)', async stream => {
    vi.stubEnv('RESPONSE_CACHE', 'true');
    await request('PUT', { qualityPolicy: policy() });
    getDb().prepare('UPDATE fallback_config SET enabled = 0 WHERE model_db_id = ?').run(free);
    const calls = upstream(() => true);
    const body = protocols[0].body('auto', stream);
    const paidResponse = await request('POST', body, true, '/v1/chat/completions');
    expect(paidResponse.status).toBe(200);
    expect(paidResponse.headers.get('x-freellm-cache')).toBe('OFF');
    await request('PUT', { qualityPolicy: null });
    getDb().prepare('UPDATE fallback_config SET enabled = 0 WHERE model_db_id = ?').run(paid);
    const afterClear = await request('POST', body, true, '/v1/chat/completions');
    expect(afterClear.status).toBe(200);
    expect(afterClear.headers.get('x-freellm-cache')).toBe('MISS');
    expect(calls).toEqual([modelName(paid), modelName(weak)]);
  });
});
