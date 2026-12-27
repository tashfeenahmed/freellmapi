import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import type { Express } from 'express';

// #2519 follow-up: the OpenAI-compatible adapter copies `reasoning_content`
// into an empty `content` on non-stream responses, because some providers
// (Z.ai glm-4.5-flash, Cloudflare R1 distill) put the real answer there. With
// finish_reason 'length' that copy returned a cut-off thinking trace as the
// answer. Now 'length' is not copied: the turn is reasoning-only, so it fails
// over to a different model, as the stream path does. 'stop' keeps the copy.
// This test runs the real adapter (only the upstream HTTP call is faked), so
// it covers the adapter and the routes together.

vi.mock('../../providers/index.js', async (importOriginal) => {
  const actual = await importOriginal() as any;
  const { OpenAICompatProvider } = await import('../../providers/openai-compat.js');
  const real = new OpenAICompatProvider({ platform: 'groq', name: 'Fake upstream', baseUrl: 'https://upstream.test/v1' });
  return { ...actual, getProvider: () => real, resolveProvider: () => real };
});

const { createApp } = await import('../../app.js');
const { initDb, getDb, getUnifiedApiKey } = await import('../../db/index.js');
const { encrypt } = await import('../../lib/crypto.js');
const { setRoutingStrategy } = await import('../../services/router.js');
const { resetEmptyCompletionStreaks } = await import('../../lib/fallback-loop.js');

const realFetch = globalThis.fetch;
let upstreamModels: string[] = [];
let firstFinish = 'length';

function upstreamBody(model: string, first: boolean) {
  const message = first
    ? { role: 'assistant', content: '', reasoning_content: 'thinking step 1. thinking step 2.' }
    : { role: 'assistant', content: 'the real answer' };
  return {
    id: 'chatcmpl-x', object: 'chat.completion', created: 1, model,
    choices: [{ index: 0, message, finish_reason: first ? firstFinish : 'stop' }],
    usage: { prompt_tokens: 3, completion_tokens: 3, total_tokens: 6 },
  };
}

let builtApp: Express;

async function post(path: string, body: Record<string, unknown>) {
  const server = builtApp.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await realFetch(`http://127.0.0.1:${addr.port}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${getUnifiedApiKey()}`,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(body),
  });
  const raw = await res.text();
  server.close();
  return { status: res.status, raw };
}

function insertKey(label: string): void {
  const { encrypted, iv, authTag } = encrypt('test-key');
  getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES ('groq', ?, ?, ?, ?, 'healthy', 1)
  `).run(label, encrypted, iv, authTag);
}

const SURFACES = [
  { name: 'chat/completions', path: '/v1/chat/completions', body: { model: 'auto', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] } },
  { name: 'messages', path: '/v1/messages', body: { model: 'auto', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] } },
  { name: 'responses', path: '/v1/responses', body: { model: 'auto', max_output_tokens: 100, input: 'hi' } },
] as const;

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  builtApp = createApp();
  setRoutingStrategy('priority');
  // Two keys: without the model skip the next hop is the same model again.
  insertKey('first');
  insertKey('second');
});

beforeEach(() => {
  upstreamModels = [];
  resetEmptyCompletionStreaks();
  getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input.url;
    if (!url.startsWith('https://upstream.test/')) return realFetch(input, init);
    const model = JSON.parse(init.body).model;
    upstreamModels.push(model);
    return new Response(JSON.stringify(upstreamBody(model, upstreamModels.length === 1)), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  });
});
afterEach(() => { vi.restoreAllMocks(); });

describe('non-stream reasoning-only turns on the OpenAI-compatible adapter (#2519)', () => {
  for (const surface of SURFACES) {
    it(`${surface.name}: finish_reason=length fails over to a different model, no thinking in the answer`, async () => {
      firstFinish = 'length';
      const { status, raw } = await post(surface.path, { ...surface.body, stream: false });

      expect(status).toBe(200);
      expect(upstreamModels).toHaveLength(2);
      expect(upstreamModels[1]).not.toBe(upstreamModels[0]);
      expect(raw).toContain('the real answer');
      expect(raw).not.toContain('thinking step');
    });

    it(`${surface.name}: finish_reason=stop keeps the folded answer (Z.ai / R1 distill style)`, async () => {
      firstFinish = 'stop';
      const { status, raw } = await post(surface.path, { ...surface.body, stream: false });

      expect(status).toBe(200);
      expect(upstreamModels).toHaveLength(1);
      expect(raw).toContain('thinking step 1. thinking step 2.');
      expect(raw).not.toContain('the real answer');
    });
  }
});
