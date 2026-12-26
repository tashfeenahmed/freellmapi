import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

// #2163: Claude Desktop's gateway "Test connection" sends
//   {"model":"claude-haiku-4-5","max_tokens":1,"messages":[{"role":"user","content":"."}]}
// (Claude Code's quota probe sends the same shape). A reasoning model that
// keeps its thinking hidden answers that with no visible text and
// finish_reason 'length': it did what the client asked. The route used to treat
// that as an empty completion and walk the whole pool, one full upstream round
// trip per model, so the probe timed out on the client and the gateway then
// answered 502 anyway. A client budget that small cannot hold an answer from
// any model, so the clipped reply is the answer.

const { mockRouteRequest } = vi.hoisted(() => ({ mockRouteRequest: vi.fn() }));
vi.mock('../../services/router.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/router.js')>();
  return { ...actual, routeRequest: mockRouteRequest };
});

import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';

function fakeRoute(provider: any, n = 0) {
  return {
    provider, modelId: `fake-model-${n}`, modelDbId: 9000 + n, apiKey: 'k', keyId: 1,
    platform: 'fake', displayName: `Fake Model ${n}`, rpdLimit: null, tpdLimit: null,
  };
}

const chunk = (delta: any, finish: string | null = null) => ({
  id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }],
});

// A hidden-reasoning model clipped by max_tokens: 200, no text, finish 'length'.
const clippedProvider = {
  async chatCompletion() {
    return {
      id: 'c', object: 'chat.completion', created: 0, model: 'fake-model',
      choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'length' }],
      usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
    };
  },
  async *streamChatCompletion(): AsyncGenerator<any> {
    yield chunk({ role: 'assistant' });
    yield chunk({}, 'length');
  },
};

const answeringProvider = {
  async chatCompletion() {
    return {
      id: 'c', object: 'chat.completion', created: 0, model: 'fake-model',
      choices: [{ index: 0, message: { role: 'assistant', content: 'Hello there' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    };
  },
  async *streamChatCompletion(): AsyncGenerator<any> {
    yield chunk({ role: 'assistant' });
    yield chunk({ content: 'Hello there' });
    yield chunk({}, 'stop');
  },
};

async function post(app: Express, body: any, key: string) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await fetch(`http://127.0.0.1:${addr.port}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  server.close();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* SSE */ }
  return { status: res.status, text, body: json };
}

function sseEvents(text: string): Array<{ event: string; data: any }> {
  const events: Array<{ event: string; data: any }> = [];
  for (const block of text.split('\n\n')) {
    let event: string | null = null;
    let data: string | null = null;
    for (const line of block.split('\n')) {
      if (line.startsWith('event: ')) event = line.slice(7).trim();
      else if (line.startsWith('data: ')) data = line.slice(6);
    }
    if (event && data) { try { events.push({ event, data: JSON.parse(data) }); } catch { /* ignore */ } }
  }
  return events;
}

// Every route is a hidden-reasoning model until the pool runs out.
function clippedPool() {
  mockRouteRequest.mockImplementation((_estimated: number, skipKeys?: Set<string>, _p?: unknown, _v?: unknown, _t?: unknown, skipModels?: Set<number>) => {
    const tried = Math.max(skipKeys?.size ?? 0, skipModels?.size ?? 0);
    if (tried >= 5) throw Object.assign(new Error('All models exhausted'), { status: 429 });
    return fakeRoute(clippedProvider, tried);
  });
}

const PROBE = { model: 'claude-haiku-4-5', max_tokens: 1, messages: [{ role: 'user', content: '.' }] };

describe('/v1/messages connection probe (#2163)', () => {
  let app: Express;
  let key: string;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    key = getUnifiedApiKey();
  });

  beforeEach(() => {
    mockRouteRequest.mockReset();
    getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
  });

  it('non-stream: answers a max_tokens 1 probe from the first model even when it is clipped to no text', async () => {
    clippedPool();
    const { status, body } = await post(app, PROBE, key);
    expect(status).toBe(200);
    expect(body.type).toBe('message');
    expect(body.stop_reason).toBe('max_tokens');
    expect(body.content).toEqual([]);
    expect(mockRouteRequest).toHaveBeenCalledTimes(1);
  });

  it('stream: answers a max_tokens 1 probe with a complete event sequence from the first model', async () => {
    clippedPool();
    const { status, text } = await post(app, { ...PROBE, stream: true }, key);
    expect(status).toBe(200);
    const names = sseEvents(text).map(e => e.event);
    expect(names[0]).toBe('message_start');
    expect(names.at(-1)).toBe('message_stop');
    const delta = sseEvents(text).find(e => e.event === 'message_delta');
    expect(delta!.data.delta.stop_reason).toBe('max_tokens');
    expect(mockRouteRequest).toHaveBeenCalledTimes(1);
  });

  it('a real output budget still fails over past a model that spent it all on hidden reasoning', async () => {
    let n = 0;
    mockRouteRequest.mockImplementation(() => fakeRoute(n++ === 0 ? clippedProvider : answeringProvider, n));
    const { status, body } = await post(app, { ...PROBE, max_tokens: 1024, messages: [{ role: 'user', content: 'hi' }] }, key);
    expect(status).toBe(200);
    expect(body.content).toEqual([{ type: 'text', text: 'Hello there' }]);
    expect(mockRouteRequest).toHaveBeenCalledTimes(2);
  });

  it('GET /v1/messages explains it takes POST instead of a generic 404', async () => {
    const server = app.listen(0, '127.0.0.1');
    if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
    const res = await fetch(`http://127.0.0.1:${(server.address() as any).port}/v1/messages`);
    const body = await res.json() as any;
    server.close();
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST');
    expect(body.type).toBe('error');
    expect(body.error.message).toContain('POST');
  });
});
