// #2305: model "fusion" works on /v1/chat/completions but /v1/messages
// answered 404 "not in the catalog", and the Anthropic-shaped /v1/models did
// not list it. These tests drive fusion through the Anthropic surface.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';

let dashToken = '';

async function request(app: Express, method: string, path: string, body?: any, headers: Record<string, string> = {}) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(isGatedApiPath(path) && !('Authorization' in headers) ? { Authorization: `Bearer ${dashToken}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  server.close();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* SSE */ }
  return { status: res.status, body: json, text, headers: res.headers };
}

const anthropicHeaders = () => ({ 'x-api-key': getUnifiedApiKey(), 'anthropic-version': '2023-06-01' });

function sseEvents(text: string): Array<{ event: string; data: any }> {
  const out: Array<{ event: string; data: any }> = [];
  for (const chunk of text.split('\n\n')) {
    const event = chunk.split('\n').find(l => l.startsWith('event: '))?.slice(7);
    const data = chunk.split('\n').find(l => l.startsWith('data: '))?.slice(6);
    if (event && data) out.push({ event, data: JSON.parse(data) });
  }
  return out;
}

function sseBody(content: string): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const frames = [
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
    'data: [DONE]\n\n',
  ];
  return new ReadableStream({ start(c) { for (const f of frames) c.enqueue(enc.encode(f)); c.close(); } });
}

type MockAnswer = string | { content?: string | null; tool_calls?: any[] };

// Stage upstream answers by host: JSON answers, 429s, or an SSE judge stream.
function mockUpstreams(answers: Record<string, MockAnswer>, rateLimited: string[] = [], streamAnswers: Record<string, string> = {}) {
  const origFetch = global.fetch;
  vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    const u = typeof url === 'string' ? url : url.toString();
    if (rateLimited.some(h => u.includes(h))) {
      return {
        ok: false, status: 429, headers: new Headers(),
        text: () => Promise.resolve('rate limited'),
        json: () => Promise.resolve({ error: { message: 'rate limited' } }),
      } as any;
    }
    for (const [host, content] of Object.entries(streamAnswers)) {
      if (u.includes(host)) return { ok: true, status: 200, headers: new Headers(), body: sseBody(content) } as any;
    }
    for (const [host, answer] of Object.entries(answers)) {
      if (u.includes(host)) {
        const message = typeof answer === 'string'
          ? { role: 'assistant', content: answer }
          : { role: 'assistant', content: answer.content ?? null, ...(answer.tool_calls ? { tool_calls: answer.tool_calls } : {}) };
        const finish = typeof answer !== 'string' && answer.tool_calls?.length ? 'tool_calls' : 'stop';
        return {
          ok: true,
          json: () => Promise.resolve({
            id: 'chatcmpl-x', object: 'chat.completion', created: 1, model: 'm',
            choices: [{ index: 0, message, finish_reason: finish }],
            usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
          }),
        } as any;
      }
    }
    return origFetch(url as any, init as any);
  });
}

const weatherTool = {
  name: 'get_weather',
  description: 'Weather for a city',
  input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
};
const weatherCall = [{ id: 'call_weather', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Dublin"}' } }];

describe('fusion on /v1/messages (#2305)', () => {
  let app: Express;
  let groqModel: string;
  let cerebrasModel: string;
  let openrouterModel: string;
  let toolGroqModel: string;
  let toolCerebrasModel: string;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
    const db = getDb();
    const pick = (platform: string, extraWhere = '') => (db.prepare(
      `SELECT m.model_id FROM models m WHERE m.platform = ? AND m.enabled = 1 ${extraWhere} ORDER BY m.intelligence_rank LIMIT 1`,
    ).get(platform) as { model_id: string }).model_id;
    groqModel = pick('groq');
    cerebrasModel = pick('cerebras');
    openrouterModel = pick('openrouter');
    toolGroqModel = pick('groq', 'AND m.supports_tools = 1');
    toolCerebrasModel = pick('cerebras', 'AND m.supports_tools = 1');
  });

  beforeEach(async () => {
    const db = getDb();
    db.prepare('DELETE FROM api_keys').run();
    db.prepare('DELETE FROM requests').run();
    db.prepare("DELETE FROM settings WHERE key = 'fusion_config'").run();
    for (const platform of ['groq', 'cerebras', 'openrouter']) {
      const r = await request(app, 'POST', '/api/keys', { platform, key: `k_${platform}_afusion`, label: 'anthropic-fusion-test' });
      expect(r.status).toBe(201);
    }
  });

  afterEach(() => vi.restoreAllMocks());

  it('answers a non-streaming request with the judge synthesis in the Anthropic shape', async () => {
    mockUpstreams({
      'api.groq.com': 'groq says alpha',
      'api.cerebras.ai': 'cerebras says beta',
      'openrouter.ai': 'JUDGE FINAL ANSWER',
    });
    const { status, body, headers } = await request(app, 'POST', '/v1/messages', {
      model: 'fusion',
      max_tokens: 64,
      messages: [{ role: 'user', content: 'q' }],
      fusion: { models: [groqModel, cerebrasModel], judge: openrouterModel },
    }, anthropicHeaders());

    expect(status).toBe(200);
    expect(body.type).toBe('message');
    expect(body.role).toBe('assistant');
    expect(body.model).toBe('fusion');
    expect(body.id).toMatch(/^msg_/);
    expect(body.content).toEqual([{ type: 'text', text: 'JUDGE FINAL ANSWER' }]);
    expect(body.stop_reason).toBe('end_turn');
    // Two panel calls + the judge, 5 in / 7 out each.
    expect(body.usage).toEqual({ input_tokens: 15, output_tokens: 21 });
    // No OpenAI-only fields leak onto the Anthropic body.
    expect(body.choices).toBeUndefined();
    expect(headers.get('x-routed-via')).toContain('openrouter');
  });

  it('also serves the claude/fusion discovery form', async () => {
    mockUpstreams({ 'api.groq.com': 'only answer' }, ['api.cerebras.ai']);
    const { status, body } = await request(app, 'POST', '/v1/messages', {
      model: 'claude/fusion',
      max_tokens: 64,
      messages: [{ role: 'user', content: 'q' }],
      fusion: { models: [groqModel, cerebrasModel] },
    }, anthropicHeaders());
    expect(status).toBe(200);
    expect(body.model).toBe('fusion');
    expect(body.content[0].text).toBe('only answer');
  });

  it('streams the judge synthesis as Anthropic SSE events', async () => {
    mockUpstreams(
      { 'api.groq.com': 'panel answer A', 'api.cerebras.ai': 'panel answer B' },
      [],
      { 'openrouter.ai': 'STREAMED SYNTHESIS' },
    );
    const { status, text, headers } = await request(app, 'POST', '/v1/messages', {
      model: 'fusion',
      max_tokens: 64,
      stream: true,
      messages: [{ role: 'user', content: 'q' }],
      fusion: { models: [groqModel, cerebrasModel], judge: openrouterModel },
    }, anthropicHeaders());

    expect(status).toBe(200);
    expect(headers.get('content-type')).toContain('text/event-stream');
    const events = sseEvents(text).filter(e => e.event !== 'ping');
    expect(events.map(e => e.event)).toEqual([
      'message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop',
    ]);
    expect(events[0].data.message.model).toBe('fusion');
    expect(events[1].data.content_block).toEqual({ type: 'text', text: '' });
    expect(events[2].data.delta).toEqual({ type: 'text_delta', text: 'STREAMED SYNTHESIS' });
    expect(events[4].data.delta.stop_reason).toBe('end_turn');
    // No OpenAI chunk or [DONE] frames on this surface.
    expect(text).not.toContain('[DONE]');
    expect(text).not.toContain('chat.completion.chunk');
  });

  it('streams a lone survivor answer when no judge runs', async () => {
    mockUpstreams({ 'api.groq.com': 'only groq survived' }, ['api.cerebras.ai']);
    const { status, text } = await request(app, 'POST', '/v1/messages', {
      model: 'fusion',
      max_tokens: 64,
      stream: true,
      messages: [{ role: 'user', content: 'q' }],
      fusion: { models: [groqModel, cerebrasModel] },
    }, anthropicHeaders());
    expect(status).toBe(200);
    const events = sseEvents(text).filter(e => e.event !== 'ping');
    const delta = events.find(e => e.event === 'content_block_delta');
    expect(delta?.data.delta).toEqual({ type: 'text_delta', text: 'only groq survived' });
    expect(events.at(-1)?.event).toBe('message_stop');
  });

  it('returns a structured panel tool call as a tool_use block', async () => {
    mockUpstreams({
      'api.groq.com': { content: null, tool_calls: weatherCall },
      'api.cerebras.ai': 'text answer loses to structured tool call',
      'openrouter.ai': 'JUDGE SHOULD NOT RUN',
    });
    const { status, body } = await request(app, 'POST', '/v1/messages', {
      model: 'fusion',
      max_tokens: 64,
      messages: [{ role: 'user', content: 'Weather in Dublin?' }],
      tools: [weatherTool],
      tool_choice: { type: 'any' },
      fusion: { models: [toolGroqModel, toolCerebrasModel], judge: openrouterModel },
    }, anthropicHeaders());

    expect(status).toBe(200);
    expect(body.stop_reason).toBe('tool_use');
    expect(body.content).toEqual([{ type: 'tool_use', id: 'call_weather', name: 'get_weather', input: { city: 'Dublin' } }]);
  });

  it('streams a structured panel tool call as a tool_use block', async () => {
    mockUpstreams({
      'api.groq.com': { content: null, tool_calls: weatherCall },
      'api.cerebras.ai': 'text answer loses to structured tool call',
      'openrouter.ai': 'JUDGE SHOULD NOT RUN',
    });
    const { status, text } = await request(app, 'POST', '/v1/messages', {
      model: 'fusion',
      max_tokens: 64,
      stream: true,
      messages: [{ role: 'user', content: 'Weather in Dublin?' }],
      tools: [weatherTool],
      tool_choice: { type: 'any' },
      fusion: { models: [toolGroqModel, toolCerebrasModel], judge: openrouterModel },
    }, anthropicHeaders());

    expect(status).toBe(200);
    const events = sseEvents(text).filter(e => e.event !== 'ping');
    const start = events.find(e => e.event === 'content_block_start');
    expect(start?.data.content_block).toEqual({ type: 'tool_use', id: 'call_weather', name: 'get_weather', input: {} });
    const delta = events.find(e => e.event === 'content_block_delta');
    expect(delta?.data.delta.type).toBe('input_json_delta');
    expect(JSON.parse(delta?.data.delta.partial_json)).toEqual({ city: 'Dublin' });
    expect(events.find(e => e.event === 'message_delta')?.data.delta.stop_reason).toBe('tool_use');
    expect(text).not.toContain('JUDGE SHOULD NOT RUN');
  });

  it('maps a failed panel to an Anthropic rate_limit_error', async () => {
    mockUpstreams({}, ['api.groq.com', 'api.cerebras.ai']);
    const { status, body } = await request(app, 'POST', '/v1/messages', {
      model: 'fusion',
      max_tokens: 64,
      messages: [{ role: 'user', content: 'q' }],
      fusion: { models: [groqModel, cerebrasModel] },
    }, anthropicHeaders());
    expect(status).toBe(429);
    expect(body.type).toBe('error');
    expect(body.error.type).toBe('rate_limit_error');
    expect(body.error.message).toContain('fusion');
  });

  it('lists fusion next to auto on the Anthropic-shaped /v1/models', async () => {
    const anthropic = await request(app, 'GET', '/v1/models', undefined, anthropicHeaders());
    expect(anthropic.status).toBe(200);
    expect(anthropic.body.data.slice(0, 2).map((m: any) => m.id)).toEqual(['auto', 'fusion']);
    expect(anthropic.body.data[1]).toMatchObject({ type: 'model', id: 'fusion' });

    // Same as the OpenAI-shaped list.
    const openai = await request(app, 'GET', '/v1/models', undefined, { Authorization: `Bearer ${getUnifiedApiKey()}` });
    expect(openai.body.data.slice(0, 2).map((m: any) => m.id)).toEqual(['auto', 'fusion']);
  });
});
