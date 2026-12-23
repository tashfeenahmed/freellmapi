import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../../app.js';
import { getDb, getUnifiedApiKey, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { setRoutingStrategy } from '../../services/router.js';
import { addToActiveChain } from '../helpers/chain.js';
import { mintDashboardToken } from '../helpers/auth.js';
import { canMakeRequest, isOnCooldown, resetLeases } from '../../services/ratelimit.js';

// #2401 end to end: real requests through /v1/chat/completions with a key that
// allows one request at a time.

let server: http.Server;
let origin: string;
let dashboard: string;
const realFetch = global.fetch;
const inFlight: Record<string, number> = {};
const peak: Record<string, number> = {};
let calls: string[] = [];
let upstreamMs = 60;

function addModel(platform: string, modelId: string, priority: number, rpm: number | null = null): number {
  const db = getDb();
  const id = Number(db.prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, rpm_limit,
                        monthly_token_budget, context_window, enabled, supports_tools)
    VALUES (?, ?, ?, ?, 1, 'Large', ?, '', 128000, 1, 1)
  `).run(platform, modelId, modelId, priority, rpm).lastInsertRowid);
  db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, ?, 1)').run(id, priority);
  addToActiveChain(id, priority);
  return id;
}

function addKey(platform: string): number {
  const secret = encrypt(`${platform}-key`);
  return Number(getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled) VALUES (?, 'k', ?, ?, ?, 'healthy', 1)
  `).run(platform, secret.encrypted, secret.iv, secret.authTag).lastInsertRowid);
}

const chat = async (content: string) => {
  const startedAt = Date.now();
  const res = await realFetch(`${origin}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getUnifiedApiKey()}` },
    body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content }] }),
  });
  return { status: res.status, body: await res.json() as any, ms: Date.now() - startedAt };
};
const saveRouting = (body: unknown) => realFetch(`${origin}/api/fallback/routing`, {
  method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${dashboard}` }, body: JSON.stringify(body),
});

beforeEach(async () => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  resetLeases();
  const db = getDb();
  for (const table of ['api_keys', 'profile_models', 'fallback_config', 'models']) db.prepare(`DELETE FROM ${table}`).run();
  setRoutingStrategy('priority');
  dashboard = mintDashboardToken();
  calls = [];
  upstreamMs = 60;
  for (const host of ['groq', 'cerebras']) { inFlight[host] = 0; peak[host] = 0; }
  server = http.createServer(createApp());
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    const host = /groq/.test(String(url)) ? 'groq' : 'cerebras';
    const { model } = JSON.parse(String(init?.body));
    calls.push(host);
    peak[host] = Math.max(peak[host]!, ++inFlight[host]!);
    await new Promise(resolve => setTimeout(resolve, upstreamMs));
    inFlight[host]!--;
    return Response.json({
      id: 'x', object: 'chat.completion', created: 1, model,
      choices: [{ index: 0, message: { role: 'assistant', content: `from ${host}` }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  resetLeases();
  delete process.env.FALLBACK_TIME_BUDGET_MS;
  await new Promise(resolve => server.close(resolve));
});

describe('one request at a time per key (#2401)', () => {
  it('queues parallel requests instead of failing them, and never exceeds the cap', async () => {
    addModel('groq', 'only-model', 1);
    addKey('groq');
    expect((await saveRouting({ maxConcurrencyPerKeyOverrides: { groq: 1 } })).status).toBe(200);
    const results = await Promise.all(['a', 'b', 'c', 'd'].map(chat));
    expect(results.map(r => r.status)).toEqual([200, 200, 200, 200]);
    expect(peak.groq).toBe(1);
    expect(calls.length).toBe(4);
  });

  it('uses a free model at once rather than wait for a busy key', async () => {
    addModel('groq', 'first-choice', 1);
    addModel('cerebras', 'second-choice', 2);
    addKey('groq');
    addKey('cerebras');
    await saveRouting({ maxConcurrencyPerKeyOverrides: { groq: 1 } });
    upstreamMs = 400;
    const results = await Promise.all([chat('a'), chat('b')]);
    expect(results.map(r => r.body.choices[0].message.content).sort()).toEqual(['from cerebras', 'from groq']);
    expect(Math.max(...results.map(r => r.ms))).toBeLessThan(750);
  });

  it('does not queue for a key that is over its rate limit anyway', async () => {
    const id = addModel('groq', 'one-a-minute', 1, 1);
    const key = addKey('groq');
    await saveRouting({ maxConcurrencyPerKeyOverrides: { groq: 1 } });
    upstreamMs = 300;
    const [first, second] = await Promise.all([chat('a'), new Promise(r => setTimeout(r, 50)).then(() => chat('b'))]);
    expect(id).toBeGreaterThan(0);
    expect(first.status).toBe(200);
    expect(second.status).toBe(429);
    expect(calls.length).toBe(1);
    expect(canMakeRequest('groq', 'one-a-minute', key, { rpm: 1, rpd: null, tpm: null, tpd: null })).toBe(false);
  });

  it('Default clears a stored cap, 0 means unlimited, and bad values are refused', async () => {
    const stored = async () => (await (await realFetch(`${origin}/api/fallback/routing`, { headers: { Authorization: `Bearer ${dashboard}` } })).json() as any);
    expect((await saveRouting({ maxConcurrencyPerKey: 2, maxConcurrencyPerKeyOverrides: { groq: 0 } })).status).toBe(200);
    expect(await stored()).toMatchObject({ maxConcurrencyPerKey: 2, maxConcurrencyPerKeyOverrides: { groq: 0 } });
    expect((await saveRouting({ maxConcurrencyPerKey: null, maxConcurrencyPerKeyOverrides: { groq: null } })).status).toBe(200);
    expect(await stored()).toMatchObject({ maxConcurrencyPerKey: null, maxConcurrencyPerKeyOverrides: {} });
    for (const bad of [-1, 1.5, 1001, '2']) expect((await saveRouting({ maxConcurrencyPerKey: bad })).status).toBe(400);
  });

  it('a request that cannot get a slot in time answers 429 and leaves the key healthy', async () => {
    addModel('groq', 'only-model', 1);
    const key = addKey('groq');
    await saveRouting({ maxConcurrencyPerKeyOverrides: { groq: 1 } });
    process.env.FALLBACK_TIME_BUDGET_MS = '300';
    upstreamMs = 900;
    const first = chat('a');
    await new Promise(resolve => setTimeout(resolve, 50));
    const second = await chat('b');
    expect(second.status).toBe(429);
    expect(isOnCooldown('groq', 'only-model', key)).toBe(false);
    await first;
    upstreamMs = 10;
    expect((await chat('c')).status).toBe(200);
  });
});
