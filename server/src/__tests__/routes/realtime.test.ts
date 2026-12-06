import { describe, it, expect, beforeEach, afterEach, beforeAll, vi } from 'vitest';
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
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(isGatedApiPath(path) && !('Authorization' in headers) ? { Authorization: `Bearer ${dashToken}` } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const raw = await res.text();
  server.close();
  let json: any = null;
  try { json = JSON.parse(raw); } catch { /* empty */ }
  return { status: res.status, body: json, headers: res.headers, raw };
}

const auth = () => ({ Authorization: `Bearer ${getUnifiedApiKey()}` });

function mockGroq(content = 'realtime answer') {
  const counter = { calls: 0 };
  const origFetch = global.fetch;
  vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    const urlStr = typeof url === 'string' ? url : url.toString();
    if (!urlStr.includes('api.groq.com')) return origFetch(url as any, init as any) as any;
    counter.calls++;
    return new Response(JSON.stringify({
      id: 'chatcmpl-rt',
      object: 'chat.completion',
      created: 1,
      model: 'openai/gpt-oss-120b',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }) as any;
  });
  return counter;
}

describe('/v1/realtime bridge', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
  });

  beforeEach(async () => {
    const db = getDb();
    db.prepare('DELETE FROM api_keys').run();
    db.prepare('DELETE FROM requests').run();
    db.prepare('DELETE FROM rate_limit_usage').run();
    const addKey = await request(app, 'POST', '/api/keys', { platform: 'groq', key: 'gsk_realtime', label: 'rt' });
    expect(addKey.status).toBe(201);
  });

  afterEach(() => { vi.restoreAllMocks(); });

  it('answers a conversation.item.create + response.create buffer with response.done', async () => {
    const counter = mockGroq('four');
    const res = await request(app, 'POST', '/v1/realtime', [
      { type: 'conversation.item.create', item: { role: 'user', content: [{ type: 'input_text', text: 'what is 2+2?' }] } },
      { type: 'response.create', response: { modalities: ['text'] } },
    ], auth());

    expect(res.status).toBe(200);
    expect(counter.calls).toBe(1);
    expect(res.body.type).toBe('response.done');
    expect(res.body.response.status).toBe('completed');
    expect(res.body.response.output[0].content[0].text).toBe('four');
    expect(res.body.response.usage.input_tokens).toBe(7);
    expect(res.body.response.model).toContain('groq/');
  });

  it('accepts inline response.input and instructions as system prompt', async () => {
    const counter = mockGroq('ok');
    const res = await request(app, 'POST', '/v1/realtime', {
      type: 'response.create',
      response: { modalities: ['text'], instructions: 'be terse', input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }] },
    }, auth());
    expect(res.status).toBe(200);
    expect(counter.calls).toBe(1);
    expect(res.body.response.output[0].content[0].text).toBe('ok');
  });

  it('rejects audio output instead of silently downgrading it to text', async () => {
    const counter = mockGroq();
    const res = await request(app, 'POST', '/v1/realtime', {
      type: 'response.create',
      response: { modalities: ['audio', 'text'], input: [{ role: 'user', content: [{ type: 'input_text', text: 'say hi' }] }] },
    }, auth());
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('unsupported_modality');
    expect(counter.calls).toBe(0);
  });

  it('rejects an empty event buffer and requires the unified key', async () => {
    const empty = await request(app, 'POST', '/v1/realtime', { type: 'session.update' }, auth());
    expect(empty.status).toBe(400);

    const unauth = await request(app, 'POST', '/v1/realtime', {
      type: 'response.create',
      response: { modalities: ['text'], input: [{ role: 'user', content: [{ type: 'input_text', text: 'x' }] }] },
    });
    expect(unauth.status).toBe(401);
  });
});
