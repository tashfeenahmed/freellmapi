import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { resetKeyLocalityCache } from '../../services/ratelimit.js';

/**
 * Google's thought-signature cache is keyed by a call's name and arguments as
 * well as its id, so a client that rewrites tool ids still gets the signature
 * back. That key used to be global: two agents making the same call swapped
 * signatures. Each surface now hands the provider its conversation key, and
 * the cache is scoped by it.
 */

const MODEL = 'gemini-3.5-flash';

function googleToolCall(sig: string, id: string, cmd: string) {
  return {
    candidates: [{
      content: { parts: [{ thoughtSignature: sig, functionCall: { id, name: 'run_shell', args: { cmd } } }] },
      finishReason: 'STOP',
    }],
    usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 },
  };
}

const GOOGLE_TEXT = {
  candidates: [{ content: { parts: [{ text: 'done' }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1, totalTokenCount: 6 },
};

function mockGoogle(responses: unknown[]): any[] {
  const origFetch = global.fetch;
  const bodies: any[] = [];
  vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    const urlStr = typeof url === 'string' ? url : url.toString();
    if (urlStr.includes('generativelanguage.googleapis.com')) {
      bodies.push(JSON.parse(String((init as RequestInit).body)));
      const next = responses.shift();
      if (!next) throw new Error('No mocked Google response left');
      return new Response(JSON.stringify(next), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return origFetch(url as any, init);
  });
  return bodies;
}

// A fresh key per test: its own RPM ledger, so the tests can't run each other
// into the model's per-minute limit.
function freshGoogleKey(): void {
  const db = getDb();
  db.prepare('DELETE FROM api_keys').run();
  const { encrypted, iv, authTag } = encrypt('test-google');
  db.prepare(
    `INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled) VALUES ('google', 'google', ?, ?, ?, 'healthy', 1)`,
  ).run(encrypted, iv, authTag);
  resetKeyLocalityCache();
}

async function post(app: Express, path: string, body: unknown, headers: Record<string, string>): Promise<number> {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const port = (server.address() as any).port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getUnifiedApiKey()}`, ...headers },
      body: JSON.stringify(body),
    });
    await res.text();
    return res.status;
  } finally {
    server.close();
  }
}

function replayedSignature(body: any): string | undefined {
  return body.contents.find((c: any) => c.role === 'model')?.parts[0]?.thoughtSignature;
}

// Per surface: the first turn, and the replay of conversation A's call under
// an id the client rewrote and without the signature.
const SHELL_SCHEMA = { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] };

const SURFACES = [
  {
    path: '/v1/chat/completions',
    extraHeaders: {},
    first: () => ({
      model: MODEL,
      messages: [{ role: 'user', content: 'Check the repo' }],
      tools: [{ type: 'function', function: { name: 'run_shell', parameters: SHELL_SCHEMA } }],
    }),
    replay: (cmd: string) => ({
      model: MODEL,
      messages: [
        { role: 'user', content: 'Check the repo' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call_rewritten', type: 'function', function: { name: 'run_shell', arguments: JSON.stringify({ cmd }) } }] },
        { role: 'tool', tool_call_id: 'call_rewritten', content: 'clean' },
      ],
      tools: [{ type: 'function', function: { name: 'run_shell', parameters: SHELL_SCHEMA } }],
    }),
  },
  {
    path: '/v1/messages',
    extraHeaders: { 'anthropic-version': '2023-06-01' },
    first: () => ({
      model: MODEL,
      max_tokens: 128,
      messages: [{ role: 'user', content: 'Check the repo' }],
      tools: [{ name: 'run_shell', input_schema: SHELL_SCHEMA }],
    }),
    replay: (cmd: string) => ({
      model: MODEL,
      max_tokens: 128,
      messages: [
        { role: 'user', content: 'Check the repo' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_rewritten', name: 'run_shell', input: { cmd } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_rewritten', content: 'clean' }] },
      ],
      tools: [{ name: 'run_shell', input_schema: SHELL_SCHEMA }],
    }),
  },
  {
    path: '/v1/responses',
    extraHeaders: {},
    first: () => ({
      model: MODEL,
      input: 'Check the repo',
      tools: [{ type: 'function', name: 'run_shell', parameters: SHELL_SCHEMA }],
    }),
    replay: (cmd: string) => ({
      model: MODEL,
      input: [
        { role: 'user', content: 'Check the repo' },
        { type: 'function_call', call_id: 'call_rewritten', name: 'run_shell', arguments: JSON.stringify({ cmd }) },
        { type: 'function_call_output', call_id: 'call_rewritten', output: 'clean' },
      ],
      tools: [{ type: 'function', name: 'run_shell', parameters: SHELL_SCHEMA }],
    }),
  },
];

describe('Google thought signatures stay with their conversation', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  for (const surface of SURFACES) {
    it(`${surface.path}: two agents make the same call; each replay gets its own signature`, async () => {
      freshGoogleKey();
      // Unique per surface: the signature cache is module-global.
      const cmd = `git status ${surface.path}`;
      const bodies = mockGoogle([
        googleToolCall('sig_agent_A', 'gem_a', cmd),
        googleToolCall('sig_agent_B', 'gem_b', cmd),
        GOOGLE_TEXT,
      ]);
      const asA = { ...surface.extraHeaders, 'x-session-id': `agent-A${surface.path}` };
      const asB = { ...surface.extraHeaders, 'x-session-id': `agent-B${surface.path}` };

      expect(await post(app, surface.path, surface.first(), asA)).toBe(200);
      expect(await post(app, surface.path, surface.first(), asB)).toBe(200);
      expect(await post(app, surface.path, surface.replay(cmd), asA)).toBe(200);

      expect(bodies).toHaveLength(3);
      expect(replayedSignature(bodies[2])).toBe('sig_agent_A');
    });
  }
});
