import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import type { Express } from 'express';
import { readFileSync } from 'node:fs';

// #2241: the /v1/responses streaming path merged tool_call deltas with
// `index ?? 0`, so a delta packing several complete calls without a (valid)
// index welded them into one function_call item with concatenated arguments.
// It now routes deltas through ToolCallAccumulator (#2149). The stream format
// for well-behaved providers (event order, output_index, item/call ids) must
// not change: Codex and the OpenAI SDK depend on it.

const chatCompletion = vi.fn();
const streamChatCompletion = vi.fn();
const fakeProvider = { name: 'fake', chatCompletion, streamChatCompletion } as any;

vi.mock('../../providers/index.js', async (importOriginal) => {
  const actual = await importOriginal() as any;
  return {
    ...actual,
    getProvider: () => fakeProvider,
    resolveProvider: () => fakeProvider,
  };
});

const GOLDEN = JSON.parse(readFileSync(new URL('../fixtures/responses-tool-call-stream.golden.json', import.meta.url), 'utf8'));

const { createApp } = await import('../../app.js');
const { initDb, getDb, getUnifiedApiKey } = await import('../../db/index.js');
const { encrypt } = await import('../../lib/crypto.js');
const { setRoutingStrategy } = await import('../../services/router.js');

async function post(app: Express, body: any, key: string) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await fetch(`http://127.0.0.1:${addr.port}/v1/responses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
  const raw = await res.text();
  server.close();
  return { status: res.status, raw };
}

function events(raw: string): any[] {
  return raw.split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)));
}

// Replace generated ids with stable placeholders (by first appearance) so the
// whole event stream can be compared exactly.
function normalize(evts: any[]): any[] {
  const ids = new Map<string, string>();
  const swap = (v: unknown): unknown => {
    if (typeof v === 'string' && /^(resp|msg|fc|call)_/.test(v) && !/^call_[ab]$/.test(v)) {
      if (!ids.has(v)) ids.set(v, `${v.split('_')[0]}#${ids.size}`);
      return ids.get(v);
    }
    if (Array.isArray(v)) return v.map(swap);
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'created_at' && k !== 'usage').map(([k, x]) => [k, swap(x)]));
    }
    return v;
  };
  return evts.map(e => {
    const s = swap(e) as any;
    if (s.response) s.response = { status: s.response.status, output: s.response.output };
    return s;
  });
}

function functionCalls(evts: any[]) {
  const done = evts.find(e => e.type === 'response.completed');
  return done.response.output.filter((o: any) => o.type === 'function_call');
}

const TOOLS = ['read', 'list'].map(name => ({
  type: 'function', name, parameters: { type: 'object', properties: { path: { type: 'string' } } },
}));

function scripted(...deltas: any[]) {
  return (async function* () {
    for (const delta of deltas) yield { choices: [{ index: 0, delta, finish_reason: null }] };
    yield { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] };
  })();
}

describe('/v1/responses stream: packed tool_call deltas (#2241)', () => {
  let app: Express;
  let key: string;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    key = getUnifiedApiKey();
    setRoutingStrategy('priority');
    const { encrypted, iv, authTag } = encrypt('test-key');
    getDb().prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
      VALUES ('groq', 'test', ?, ?, ?, 'healthy', 1)
    `).run(encrypted, iv, authTag);
  });

  beforeEach(() => {
    chatCompletion.mockReset();
    streamChatCompletion.mockReset();
    getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
  });

  const run = async (...deltas: any[]) => {
    streamChatCompletion.mockReturnValueOnce(scripted(...deltas));
    const { status, raw } = await post(app, { input: 'look', stream: true, tools: TOOLS }, key);
    expect(status).toBe(200);
    return events(raw);
  };

  const expectTwoCalls = (evts: any[], second: string) => {
    const calls = functionCalls(evts);
    expect(calls.map((c: any) => [c.name, JSON.parse(c.arguments)])).toEqual([
      ['read', { path: 'a' }],
      [second, { path: 'b' }],
    ]);
    // Each call is its own item with its own dense output_index.
    const added = evts.filter(e => e.type === 'response.output_item.added');
    expect(added.map(e => e.output_index)).toEqual([0, 1]);
    expect(new Set(added.map(e => e.item.id)).size).toBe(2);
    // Argument deltas go to the item that owns them.
    const doneItems = evts.filter(e => e.type === 'response.output_item.done').map(e => e.item);
    expect(doneItems.map((i: any) => [i.name, i.arguments])).toEqual(calls.map((c: any) => [c.name, c.arguments]));
    for (const call of doneItems) {
      const deltas = evts.filter(e => e.type === 'response.function_call_arguments.delta' && e.item_id === call.id);
      expect(deltas.map(d => d.delta).join('')).toBe(call.arguments);
    }
  };

  it('two complete calls in one delta, the second without an index', async () => {
    const evts = await run({ tool_calls: [
      { index: 0, id: 'call_a', function: { name: 'read', arguments: '{"path":"a"}' } },
      { id: 'call_b', function: { name: 'read', arguments: '{"path":"b"}' } },
    ] });
    expectTwoCalls(evts, 'read');
    expect(functionCalls(evts).map((c: any) => c.call_id)).toEqual(['call_a', 'call_b']);
  });

  it('two complete calls with no index and no id', async () => {
    const evts = await run({ tool_calls: [
      { function: { name: 'read', arguments: '{"path":"a"}' } },
      { function: { name: 'list', arguments: '{"path":"b"}' } },
    ] });
    expectTwoCalls(evts, 'list');
  });

  it('two complete calls with a garbage (repeated) index', async () => {
    const evts = await run({ tool_calls: [
      { index: 0, id: 'call_a', function: { name: 'read', arguments: '{"path":"a"}' } },
      { index: 0, id: 'call_b', function: { name: 'list', arguments: '{"path":"b"}' } },
    ] });
    expectTwoCalls(evts, 'list');
  });

  it('two complete calls with a non-numeric index', async () => {
    const evts = await run({ tool_calls: [
      { index: 'x', id: 'call_a', function: { name: 'read', arguments: '{"path":"a"}' } },
      { index: 'x', id: 'call_b', function: { name: 'list', arguments: '{"path":"b"}' } },
    ] });
    expectTwoCalls(evts, 'list');
  });

  it('keeps one call for a relay that repeats the name on every fragment', async () => {
    const evts = await run(
      { tool_calls: [{ index: 0, id: 'call_a', function: { name: 'read', arguments: '' } }] },
      { tool_calls: [{ index: 0, function: { name: 'read', arguments: '{"path":' } }] },
      { tool_calls: [{ index: 0, function: { name: 'read', arguments: '"a"}' } }] },
    );
    expect(functionCalls(evts).map((c: any) => [c.name, c.call_id, c.arguments])).toEqual([['read', 'call_a', '{"path":"a"}']]);
  });

  // Well-behaved provider: text, then two interleaved, well-indexed calls.
  // The whole event stream is pinned (captured on main before #2241).
  it('well-indexed fragmented calls: the event stream is unchanged', async () => {
    const evts = await run(
      { content: 'Looking now, one moment please while I check.' },
      { tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'read', arguments: '' } }] },
      { tool_calls: [{ index: 1, id: 'call_b', type: 'function', function: { name: 'list', arguments: '' } }] },
      { tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] },
      { tool_calls: [{ index: 1, function: { arguments: '{"path":' } }] },
      { tool_calls: [{ index: 0, function: { arguments: '"a"}' } }] },
      { tool_calls: [{ index: 1, function: { arguments: '"b"}' } }] },
    );
    expect(normalize(evts)).toEqual(GOLDEN);
  });
});

