import dns from 'node:dns';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { routeRequest, setRoutingStrategy, resolveRoutingChain, setExploreEnabled, setMinReliabilityFloor, refreshStatsCache, setRouterSettingsCacheForTests } from '../../services/router.js';
import { ensureModelInProfiles } from '../../services/profile-models.js';
import { setCooldown } from '../../services/ratelimit.js';
import { benchForTools, resetToolCapability, toolCapabilityKey } from '../../lib/tool-capability.js';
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
async function request(method: string, body?: unknown, authenticated = true, path = '/api/fallback/quality-policy') {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(r => server.once('listening', r));
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as any).port}${path}`, {
      method, headers: { 'Content-Type': 'application/json', 'X-Session-Id': 'quality-test-session',
        ...(authenticated ? { Authorization: `Bearer ${path.startsWith('/api/') ? token : getUnifiedApiKey()}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  } finally { await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve())); }
}
beforeEach(() => {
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
  app = createApp();
  token = mintDashboardToken();
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); resetToolCapability(); setRouterSettingsCacheForTests(false); });

function history(id: number, status: 'error' | 'success') {
  const db = getDb();
  const m = db.prepare('SELECT platform, model_id, key_id FROM models WHERE id = ?').get(id) as any;
  const keyId = m.key_id ?? (db.prepare('SELECT id FROM api_keys WHERE platform = ?').get(m.platform) as any).id;
  const insert = db.prepare(`INSERT INTO requests (platform, model_id, key_id, status, input_tokens, output_tokens, latency_ms, error)
    VALUES (?, ?, ?, ?, 0, 100, 1000, ?)`);
  for (let i = 0; i < 50; i++) insert.run(m.platform, m.model_id, keyId, status, status === 'error' ? 'synthetic failure' : null);
}

describe('quality policy routing (real routeRequest)', () => {
  it('sees new qualifying catalog additions on the next request even with production chain caching', async () => {
    await request('PUT', { qualityPolicy: policy() });
    vi.stubEnv('NODE_ENV', 'production');
    expect(routeRequest().modelDbId).toBe(free);
    const added = model('new-qualified', 0, 'Frontier', 1000);
    expect(routeRequest().modelDbId).toBe(added);
  });
  it.each(['auto', 'auto:smart'])('isolates reliability filtering to qualifying free and retains the paid tail for %s', async alias => {
    await request('PUT', { qualityPolicy: policy() });
    history(free, 'error');
    history(paid, 'error');
    history(weak, 'success');
    setRoutingStrategy('balanced');
    setMinReliabilityFloor(0.9);
    refreshStatsCache(getDb(), true);
    const resolved = resolveRoutingChain(alias);
    expect(routeRequest(1000, undefined, undefined, false, false, undefined, resolved.chain, false, undefined, 0, undefined, resolved.strategyOverride).modelDbId).toBe(free);
    expect(routeRequest(1000, undefined, undefined, false, false, new Set([free]), resolved.chain, false, undefined, 0, undefined, resolved.strategyOverride).modelDbId).toBe(paid);
  });
  it('tries reliability-deferred qualifying free before paid when the reliable free route cannot serve', async () => {
    await request('PUT', { qualityPolicy: policy() });
    const reliable = model('reliable-but-unavailable', 0);
    history(reliable, 'success');
    history(free, 'error');
    setRoutingStrategy('balanced');
    setMinReliabilityFloor(0.9);
    refreshStatsCache(getDb(), true);
    expect(routeRequest(1000, undefined, undefined, false, false, new Set([reliable])).modelDbId).toBe(free);
  });
  it.each(['none', 'weak', 'paid'])('puts qualifying catalog free ahead of %s sticky preference', async sticky => {
    expect((await request('PUT', { qualityPolicy: policy() })).status).toBe(200);
    const preferred = sticky === 'weak' ? weak : sticky === 'paid' ? paid : undefined;
    expect(routeRequest(1000, undefined, preferred).modelDbId).toBe(free);
  });
  it.each(['Small', 'Medium', 'Unknown', ''])('excludes below-floor or unknown tier %s even with a top rank', async size => {
    await request('PUT', { qualityPolicy: policy() });
    model('ineligible', 0, size, 1);
    expect(routeRequest().modelDbId).toBe(free);
  });
  it.each([11, 1000, 0, -1, 1.5])('excludes same-tier rank %s outside the cutoff or metadata domain', async rank => {
    await request('PUT', { qualityPolicy: policy() });
    model('ineligible', 0, 'Large', rank);
    expect(routeRequest().modelDbId).toBe(free);
  });
  it.each(['user', 'discovered', 'unrecognized'])('does not treat %s built-in rows as free', async source => {
    await request('PUT', { qualityPolicy: policy() });
    model('unknown-cost', 0, 'Frontier', 1, source);
    expect(routeRequest().modelDbId).toBe(free);
    expect(routeRequest(1000, undefined, undefined, false, false, new Set([free])).modelDbId).toBe(paid);
  });
  it('re-evaluates a changed floor without editing chain or catalog ratings', async () => {
    const db = getDb();
    const beforeModels = db.prepare('SELECT * FROM models ORDER BY id').all();
    const beforeChain = db.prepare('SELECT * FROM fallback_config ORDER BY model_db_id').all();
    await request('PUT', { qualityPolicy: { ...policy(), floor: { sizeLabel: 'Frontier', intelligenceRank: 10 } } });
    expect(routeRequest().modelDbId).toBe(paid);
    await request('PUT', { qualityPolicy: { ...policy(), floor: { sizeLabel: 'Small', intelligenceRank: 1 } } });
    expect(routeRequest().modelDbId).toBe(weak);
    expect(db.prepare('SELECT * FROM models ORDER BY id').all()).toEqual(beforeModels);
    expect(db.prepare('SELECT * FROM fallback_config ORDER BY model_db_id').all()).toEqual(beforeChain);
  });
  it.each(['user', 'catalog', 'discovered'])('never classifies custom %s routes as free', async source => {
    await request('PUT', { qualityPolicy: policy() });
    const kid = (getDb().prepare("SELECT id FROM api_keys WHERE platform = 'custom'").get() as any).id;
    model('custom-unknown-cost', 0, 'Frontier', 1, source, 'custom', kid);
    expect(routeRequest().modelDbId).toBe(free);
  });
  it.each(['cooldown', 'context', 'tools', 'skipKeys', 'skipPlatform', 'vision', 'tpm'])('reaches paid only when qualifying free cannot serve: %s', async reason => {
    await request('PUT', { qualityPolicy: policy() });
    const db = getDb();
    const m = db.prepare('SELECT model_id FROM models WHERE id = ?').get(free) as any;
    const kid = (db.prepare("SELECT id FROM api_keys WHERE platform = 'groq'").get() as any).id;
    if (reason === 'cooldown') setCooldown('groq', m.model_id, kid, 60000);
    if (reason === 'context') db.prepare('UPDATE models SET context_window = 10 WHERE id = ?').run(free);
    if (reason === 'tools') db.prepare('UPDATE models SET supports_tools = 0 WHERE id = ?').run(free);
    if (reason === 'tpm') db.prepare('UPDATE models SET tpm_limit = 10 WHERE id = ?').run(free);
    if (reason === 'vision') db.prepare('UPDATE models SET supports_vision = 1 WHERE id = ?').run(paid);
    expect(routeRequest(1000, reason === 'skipKeys' ? new Set([`groq:${m.model_id}:${kid}`]) : undefined,
      undefined, reason === 'vision', reason === 'tools', undefined, undefined, false,
      reason === 'skipPlatform' ? new Set(['groq']) : undefined).modelDbId).toBe(paid);
  });
  it.each(['margin', 'toolBench', 'exploration'])('keeps paid behind free after %s soft ordering', async kind => {
    await request('PUT', { qualityPolicy: policy() });
    const db = getDb();
    if (kind === 'margin') db.prepare('UPDATE models SET context_window = 1100 WHERE id = ?').run(free);
    if (kind === 'toolBench') {
      const m = db.prepare('SELECT model_id FROM models WHERE id = ?').get(free) as any;
      benchForTools(toolCapabilityKey('groq', m.model_id, ''));
    }
    if (kind === 'exploration') {
      history(free, 'success');
      setRoutingStrategy('balanced');
      refreshStatsCache(db, true);
      setExploreEnabled(true);
      vi.spyOn(Math, 'random').mockReturnValue(0.01);
    }
    expect(routeRequest(1000, undefined, undefined, false, kind === 'toolBench').modelDbId).toBe(free);
  });
  it('allows deliberate explicit pins below the floor while off/null retains legacy routing', async () => {
    expect(routeRequest().modelDbId).toBe(weak);
    await request('PUT', { qualityPolicy: policy() });
    const explicit = (getDb().prepare('SELECT model_id FROM models WHERE id = ?').get(weak) as any).model_id;
    expect(routeRequest(1000, undefined, weak, false, false, undefined, undefined, false, undefined, 0, undefined, undefined, explicit).modelDbId).toBe(weak);
    await request('PUT', { qualityPolicy: null });
    expect(routeRequest().modelDbId).toBe(weak);
    expect(routeRequest(1000, undefined, paid).modelDbId).toBe(paid);
  });
  it('does not let a paid custom row with a lost endpoint binding fall through to another custom key', async () => {
    await request('PUT', { qualityPolicy: policy() });
    key('custom', 'https://other-synthetic.invalid/v1');
    getDb().prepare('UPDATE models SET key_id = NULL WHERE id = ?').run(paid);
    expect(() => routeRequest(1000, undefined, undefined, false, false, new Set([free]))).toThrow(/exhausted/i);
  });
  it.each(['missing', 'modelDisabled', 'chainDisabled'])('fails closed if the paid reference becomes %s', async kind => {
    await request('PUT', { qualityPolicy: policy() });
    const db = getDb();
    if (kind === 'missing') {
      db.prepare('DELETE FROM fallback_config WHERE model_db_id = ?').run(paid);
      db.prepare('DELETE FROM models WHERE id = ?').run(paid);
    }
    if (kind === 'modelDisabled') db.prepare('UPDATE models SET enabled = 0 WHERE id = ?').run(paid);
    if (kind === 'chainDisabled') db.prepare('UPDATE fallback_config SET enabled = 0 WHERE model_db_id = ?').run(paid);
    expect(routeRequest(1000, undefined, paid).modelDbId).toBe(free);
    expect(() => routeRequest(1000, undefined, paid, false, false, new Set([free]))).toThrow(/exhausted/i);
  });
  it('does not let sticky injection re-enable a qualifying model disabled in the chain', async () => {
    await request('PUT', { qualityPolicy: policy() });
    getDb().prepare('UPDATE fallback_config SET enabled = 0 WHERE model_db_id = ?').run(free);
    expect(routeRequest(1000, undefined, free).modelDbId).toBe(paid);
  });
  it('retains named-chain permissions and existing auto-include-new-models behavior', async () => {
    await request('PUT', { qualityPolicy: policy() });
    const db = getDb();
    const profileId = Number(db.prepare("INSERT INTO profiles (name, auto_include_new_models) VALUES ('quality-chain', 0)").run().lastInsertRowid);
    db.prepare('INSERT INTO profile_models (profile_id, model_db_id, priority, enabled) VALUES (?, ?, 1, 1)').run(profileId, paid);
    let resolved = resolveRoutingChain('auto:quality-chain');
    expect(routeRequest(1000, undefined, free, false, false, undefined, resolved.chain).modelDbId).toBe(paid);
    const added = model('new-catalog', 0);
    ensureModelInProfiles(db, added);
    resolved = resolveRoutingChain('auto:quality-chain');
    expect(routeRequest(1000, undefined, added, false, false, undefined, resolved.chain).modelDbId).toBe(paid);
    db.prepare('UPDATE profiles SET auto_include_new_models = 1 WHERE id = ?').run(profileId);
    ensureModelInProfiles(db, added);
    resolved = resolveRoutingChain('auto:quality-chain');
    expect(routeRequest(1000, undefined, undefined, false, false, undefined, resolved.chain).modelDbId).toBe(added);
  });
  it('keeps global auto-axis aliases inside the active profile opt-ins while the policy is enabled', async () => {
    await request('PUT', { qualityPolicy: policy() });
    const db = getDb();
    const profileId = Number(db.prepare("INSERT INTO profiles (name, auto_include_new_models) VALUES ('explicit-opt-ins', 0)").run().lastInsertRowid);
    db.prepare('INSERT INTO profile_models (profile_id, model_db_id, priority, enabled) VALUES (?, ?, 1, 1)').run(profileId, paid);
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('active_profile_id', ?)").run(String(profileId));
    const resolved = resolveRoutingChain('auto:smart');
    expect(routeRequest(1000, undefined, free, false, false, undefined, resolved.chain, false, undefined, 0, undefined, resolved.strategyOverride).modelDbId).toBe(paid);
  });
  it('uses only the designated paid tail after free exhaustion, then errors without weaker/other paid substitution', async () => {
    await request('PUT', { qualityPolicy: policy() });
    model('other-paid', 0, 'Frontier', 1, 'user', 'custom', Number((getDb().prepare("SELECT id FROM api_keys WHERE platform = 'custom'").get() as any).id));
    const skip = new Set([free]);
    expect(routeRequest(1000, undefined, undefined, false, false, skip).modelDbId).toBe(paid);
    skip.add(paid);
    expect(() => routeRequest(1000, undefined, weak, false, false, skip)).toThrow(/exhausted/i);
  });
});

describe('quality policy HTTP inference with mocked upstream transport', () => {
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
      return answer(body.model)
        ? new Response(JSON.stringify({ id: 'synthetic-completion', object: 'chat.completion', model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'synthetic answer' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        : new Response(JSON.stringify({ error: { message: 'model not found', code: 'model_not_found' } }), { status: 404, headers: { 'Content-Type': 'application/json' } });
    });
    return calls;
  }
  it.each([true, false])('walks all qualifying free routes then only the paid tail (paid success=%s)', async success => {
    await request('PUT', { qualityPolicy: policy() });
    const secondFree = model('second-qualified', 4);
    const customKey = (getDb().prepare("SELECT id FROM api_keys WHERE platform = 'custom'").get() as any).id;
    model('other-paid', 0, 'Frontier', 1, 'user', 'custom', customKey);
    const expected = [modelName(free), modelName(secondFree), modelName(paid)];
    const calls = upstream(name => success && name === modelName(paid));
    const result = await request('POST', { model: 'auto', stream: false, messages: [{ role: 'user', content: 'synthetic fallback request' }] }, true, '/v1/chat/completions');
    expect(result.status).toBe(success ? 200 : 404);
    expect(calls).toEqual(expected);
    if (success) expect(result.body.choices[0].message.content).toBe('synthetic answer');
    else expect(result.body.error).toBeDefined();
  });
  it('does not hold a paid sticky session ahead of restored eligible free on the next HTTP request', async () => {
    await request('PUT', { qualityPolicy: policy() });
    getDb().prepare('UPDATE fallback_config SET enabled = 0 WHERE model_db_id = ?').run(free);
    const calls = upstream(() => true);
    const body = { model: 'auto', stream: false, messages: [{ role: 'user', content: 'synthetic sticky request' }] };
    expect((await request('POST', body, true, '/v1/chat/completions')).status).toBe(200);
    getDb().prepare('UPDATE fallback_config SET enabled = 1 WHERE model_db_id = ?').run(free);
    expect((await request('POST', { ...body, messages: [...body.messages, { role: 'assistant', content: 'synthetic answer' }, { role: 'user', content: 'next turn' }] }, true, '/v1/chat/completions')).status).toBe(200);
    expect(calls).toEqual([modelName(paid), modelName(free)]);
  });
  it('intentionally bypasses the floor for an explicit HTTP model pin', async () => {
    await request('PUT', { qualityPolicy: policy() });
    const calls = upstream(() => true);
    const result = await request('POST', { model: modelName(weak), stream: false, messages: [{ role: 'user', content: 'explicit synthetic request' }] }, true, '/v1/chat/completions');
    expect(result.status).toBe(200);
    expect(calls).toEqual([modelName(weak)]);
  });
});

describe('quality policy API', () => {
  it.each(['{broken-json', 'null', '{}', '"off"', '{"floor":{"sizeLabel":"Large","intelligenceRank":0},"paidFallbackModelDbId":1}'])('fails closed on invalid saved policy %s and can clear it immediately', async raw => {
    getDb().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('routing_quality_policy', ?)").run(raw);
    setRouterSettingsCacheForTests(true);
    expect(() => routeRequest()).toThrow(/invalid saved quality policy/i);
    try { routeRequest(); } catch (err: any) { expect(err.status).toBe(503); }
    const read = await request('GET');
    expect(read.status).toBe(503);
    expect(read.body.error.message).toMatch(/invalid saved quality policy/i);
    const inference = await request('POST', { model: 'auto', stream: false, messages: [{ role: 'user', content: 'corrupt policy guard' }] }, true, '/v1/chat/completions');
    expect(inference.status).toBe(503);
    expect((await request('PUT', { qualityPolicy: null })).body.qualityPolicy).toBeNull();
    expect((await request('GET')).body.qualityPolicy).toBeNull();
    expect(routeRequest().modelDbId).toBe(weak);
  });
  it('preserves intentional explicit pins even when the saved auto policy is malformed', () => {
    getDb().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('routing_quality_policy', '{broken-json')").run();
    const explicit = (getDb().prepare('SELECT model_id FROM models WHERE id = ?').get(weak) as any).model_id;
    expect(routeRequest(1000, undefined, weak, false, false, undefined, undefined, false, undefined, 0, undefined, undefined, explicit).modelDbId).toBe(weak);
  });
  it('makes enable, floor edits and clear immediately visible through a warmed routing settings snapshot', async () => {
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now); // TTL cannot mask missing write invalidation.
    setRouterSettingsCacheForTests(true);
    expect(routeRequest().modelDbId).toBe(weak);
    expect((await request('PUT', { qualityPolicy: policy() })).status).toBe(200);
    expect(routeRequest().modelDbId).toBe(free);
    const stricter = { ...policy(), floor: { sizeLabel: 'Frontier', intelligenceRank: 10 } };
    expect((await request('PUT', { qualityPolicy: stricter })).body.qualityPolicy).toEqual(stricter);
    expect(routeRequest().modelDbId).toBe(paid);
    expect((await request('PUT', { qualityPolicy: null })).body.qualityPolicy).toBeNull();
    expect(routeRequest().modelDbId).toBe(weak);
  });
  it('rejects a non-chat paid route before writing any settings', async () => {
    await request('PUT', { qualityPolicy: policy() });
    const before = getDb().prepare('SELECT * FROM settings ORDER BY key').all();
    key('tavily');
    const nonChat = model('search-only', 0, 'Frontier', 1, 'user', 'tavily');
    expect((await request('PUT', { qualityPolicy: { ...policy(), paidFallbackModelDbId: nonChat } })).status).toBe(400);
    expect(getDb().prepare('SELECT * FROM settings ORDER BY key').all()).toEqual(before);
  });
  it.each(['missingBinding', 'missingUrl', 'malformedUrl', 'wrongProtocol', 'scopeDenied'])('rejects invalid custom route: %s', async kind => {
    const db = getDb();
    if (kind === 'missingBinding') db.prepare('UPDATE models SET key_id = NULL WHERE id = ?').run(paid);
    if (kind === 'missingUrl') db.prepare("UPDATE api_keys SET base_url = NULL WHERE platform = 'custom'").run();
    if (kind === 'malformedUrl') db.prepare("UPDATE api_keys SET base_url = 'not-a-url' WHERE platform = 'custom'").run();
    if (kind === 'wrongProtocol') db.prepare("UPDATE api_keys SET base_url = 'ftp://synthetic.invalid/v1' WHERE platform = 'custom'").run();
    if (kind === 'scopeDenied') db.prepare("UPDATE api_keys SET model_scope_json = ? WHERE platform = 'custom'").run(JSON.stringify(['unrelated']));
    expect((await request('PUT', { qualityPolicy: policy() })).status).toBe(400);
    expect((await request('GET')).body.qualityPolicy).toBeNull();
  });
  it.each([
    ['string id', () => ({ ...policy(), paidFallbackModelDbId: String(paid) })],
    ['fraction id', () => ({ ...policy(), paidFallbackModelDbId: paid + 0.5 })],
    ['missing route', () => ({ ...policy(), paidFallbackModelDbId: 999999 })],
    ['free route as paid', () => ({ ...policy(), paidFallbackModelDbId: free })],
    ['unknown tier', () => ({ ...policy(), floor: { ...floor, sizeLabel: 'Unknown' } })],
    ['zero rank', () => ({ ...policy(), floor: { ...floor, intelligenceRank: 0 } })],
    ['huge rank', () => ({ ...policy(), floor: { ...floor, intelligenceRank: 1001 } })],
    ['extra field', () => ({ ...policy(), enabled: true })],
  ])('rejects %s without mutating any settings', async (_name, invalid) => {
    await request('PUT', { qualityPolicy: policy() });
    const before = getDb().prepare('SELECT * FROM settings ORDER BY key').all();
    expect((await request('PUT', { qualityPolicy: invalid() })).status).toBe(400);
    expect(getDb().prepare('SELECT * FROM settings ORDER BY key').all()).toEqual(before);
  });
  it('rejects a disabled or keyless paid route and requires dashboard authentication', async () => {
    expect((await request('PUT', { qualityPolicy: policy() }, false)).status).toBe(401);
    getDb().prepare('UPDATE models SET enabled = 0 WHERE id = ?').run(paid);
    expect((await request('PUT', { qualityPolicy: policy() })).status).toBe(400);
    getDb().prepare('UPDATE models SET enabled = 1 WHERE id = ?').run(paid);
    getDb().prepare("UPDATE api_keys SET enabled = 0 WHERE platform = 'custom'").run();
    expect((await request('PUT', { qualityPolicy: policy() })).status).toBe(400);
  });
  it('defaults off, saves, reads back and clears through authenticated HTTP', async () => {
    expect(await request('GET')).toEqual({ status: 200, body: { qualityPolicy: null } });
    expect(await request('PUT', { qualityPolicy: policy() })).toEqual({ status: 200, body: { qualityPolicy: policy() } });
    expect((await request('GET')).body.qualityPolicy).toEqual(policy());
    expect(await request('PUT', { qualityPolicy: null })).toEqual({ status: 200, body: { qualityPolicy: null } });
    expect((await request('GET')).body.qualityPolicy).toBeNull();
  });
});
