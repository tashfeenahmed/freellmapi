import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { encrypt } from '../../lib/crypto.js';
import { getDb, getUnifiedApiKey, initDb, setSetting } from '../../db/index.js';

// #2241: the Gemini/Ollama inbound streaming path merged tool_call deltas with
// `index ?? 0`, so a delta that packs several complete calls without a (valid)
// index welded them into one call with concatenated arguments. It now routes
// deltas through ToolCallAccumulator, like /v1/chat/completions (#2149).

async function request(app: Express, path: string, body: unknown, headers: Record<string, string> = {}) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const address = server.address() as { port: number };
  const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  server.close();
  return { status: response.status, text };
}

const frame = (delta: object, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'x', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const toolFrames = (...deltas: object[][]) =>
  deltas.map(tcs => frame({ tool_calls: tcs })).join('') + frame({}, 'tool_calls') + 'data: [DONE]\n\n';

function mockGroqStream(sse: string): void {
  const originalFetch = global.fetch;
  vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    if (String(url).includes('api.groq.com/openai/v1/chat/completions')) {
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return originalFetch(url, init);
  });
}

const params = { type: 'object', properties: { path: { type: 'string' } } };

// Delta shapes from lib/tool-call-accumulator.ts.
const CASES: Array<[string, string, Array<{ name: string; args: Record<string, unknown> }>]> = [
  ['two complete calls in one delta, second without index', toolFrames([
    { index: 0, id: 'call_a', function: { name: 'read', arguments: '{"path":"a"}' } },
    { id: 'call_b', function: { name: 'read', arguments: '{"path":"b"}' } },
  ]), [{ name: 'read', args: { path: 'a' } }, { name: 'read', args: { path: 'b' } }]],
  ['two complete calls, no index and no id', toolFrames([
    { function: { name: 'read', arguments: '{"path":"a"}' } },
    { function: { name: 'list', arguments: '{"path":"b"}' } },
  ]), [{ name: 'read', args: { path: 'a' } }, { name: 'list', args: { path: 'b' } }]],
  ['two complete calls with a garbage (repeated) index', toolFrames([
    { index: 0, id: 'call_a', function: { name: 'read', arguments: '{"path":"a"}' } },
    { index: 0, id: 'call_b', function: { name: 'list', arguments: '{"path":"b"}' } },
  ]), [{ name: 'read', args: { path: 'a' } }, { name: 'list', args: { path: 'b' } }]],
  ['two complete calls with a non-numeric index', toolFrames([
    { index: 'x', id: 'call_a', function: { name: 'read', arguments: '{"path":"a"}' } },
    { index: 'x', id: 'call_b', function: { name: 'list', arguments: '{"path":"b"}' } },
  ]), [{ name: 'read', args: { path: 'a' } }, { name: 'list', args: { path: 'b' } }]],
  ['well-indexed fragments of two interleaved calls (must keep working)', toolFrames(
    [{ index: 0, id: 'call_a', function: { name: 'read', arguments: '' } }],
    [{ index: 1, id: 'call_b', function: { name: 'list', arguments: '' } }],
    [{ index: 0, function: { arguments: '{"path":' } }],
    [{ index: 1, function: { arguments: '{"path":' } }],
    [{ index: 0, function: { arguments: '"a"}' } }],
    [{ index: 1, function: { arguments: '"b"}' } }],
  ), [{ name: 'read', args: { path: 'a' } }, { name: 'list', args: { path: 'b' } }]],
  ['a relay that repeats the name on every fragment', toolFrames(
    [{ index: 0, id: 'call_a', function: { name: 'read', arguments: '' } }],
    [{ index: 0, function: { name: 'read', arguments: '{"path":' } }],
    [{ index: 0, function: { name: 'read', arguments: '"a"}' } }],
  ), [{ name: 'read', args: { path: 'a' } }]],
];

describe('inbound Gemini/Ollama streams split packed tool_call deltas (#2241)', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
  });

  beforeEach(() => {
    for (const table of ['api_keys', 'requests', 'rate_limit_usage', 'rate_limit_cooldowns']) {
      getDb().prepare(`DELETE FROM ${table}`).run();
    }
    const key = encrypt('gsk_inbound_tool_delta_test');
    getDb().prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
      VALUES ('groq', 'tool-delta-test', ?, ?, ?, 'healthy', 1)
    `).run(key.encrypted, key.iv, key.authTag);
    setSetting('ollama_emulation', 'open-loopback');
  });

  afterEach(() => vi.restoreAllMocks());

  for (const [label, sse, expected] of CASES) {
    it(`gemini streamGenerateContent: ${label}`, async () => {
      mockGroqStream(sse);
      const { status, text } = await request(
        app,
        '/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
        {
          contents: [{ role: 'user', parts: [{ text: 'look' }] }],
          tools: [{ functionDeclarations: [{ name: 'read', parameters: params }, { name: 'list', parameters: params }] }],
        },
        { 'x-goog-api-key': getUnifiedApiKey() },
      );
      expect(status).toBe(200);
      const frames = text.split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)));
      const calls = frames.flatMap(f => f.candidates?.[0]?.content?.parts ?? [])
        .filter((p: any) => p.functionCall)
        .map((p: any) => ({ name: p.functionCall.name, args: p.functionCall.args }));
      expect(calls).toEqual(expected);
    });

    it(`ollama /api/chat stream: ${label}`, async () => {
      mockGroqStream(sse);
      const { status, text } = await request(app, '/api/chat', {
        model: 'auto',
        messages: [{ role: 'user', content: 'look' }],
        tools: [
          { type: 'function', function: { name: 'read', parameters: params } },
          { type: 'function', function: { name: 'list', parameters: params } },
        ],
      });
      expect(status).toBe(200);
      const lines = text.trim().split('\n').map(l => JSON.parse(l));
      const calls = lines.flatMap(l => l.message?.tool_calls ?? [])
        .map((c: any) => ({ name: c.function.name, args: c.function.arguments }));
      expect(calls).toEqual(expected);
    });
  }
});
