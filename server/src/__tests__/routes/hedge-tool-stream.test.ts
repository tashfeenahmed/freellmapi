// Bug 5: the retry-budget hedge only stood down when a stream committed
// (headers flushed). Tool calls are buffered until the stream ends, so a long
// tool call (a big file write) looked silent: on the third attempt, where the
// hedge is armed, it was cut at the budget and, having been "silent" for most
// of it, the healthy route was benched as stalled. The first upstream token of
// any kind, tool-call deltas included, now disarms the hedge.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { clearAllCooldowns, isOnCooldown, resetKeyLocalityCache } from '../../services/ratelimit.js';
import { runFallbackLoop, newFallbackState, resetModelFailureWindows } from '../../lib/fallback-loop.js';
import { newHedgeAbortError } from '../../lib/error-classify.js';
import type { RouteResult } from '../../services/router.js';

const PLATFORM_BY_HOST: Record<string, string> = {
  'api.groq.com': 'groq',
  'api.cerebras.ai': 'cerebras',
  'api.mistral.ai': 'mistral',
};
const ENV = { FALLBACK_TIME_BUDGET_MS: '300', MAX_CONSECUTIVE_UPSTREAM_FAILS: '0' };

function insertKey(platform: string): number {
  const { encrypted, iv, authTag } = encrypt(`test-${platform}`);
  return Number(getDb().prepare(
    `INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled) VALUES (?, ?, ?, ?, ?, 'healthy', 1)`,
  ).run(platform, platform, encrypted, iv, authTag).lastInsertRowid);
}

const frame = (delta: object, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

/**
 * A tool call, or a reasoning phase then a short answer, streamed in small
 * pieces over ~1s, well past the 300ms budget. Honors abort like real fetch.
 */
function slowStream(kind: 'tool' | 'reasoning', signal: AbortSignal | undefined): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      let aborted = false;
      const abort = () => {
        aborted = true;
        try { controller.error(new DOMException('The operation was aborted.', 'AbortError')); } catch { /* closed */ }
      };
      if (signal?.aborted) return abort();
      signal?.addEventListener('abort', abort, { once: true });
      const pieces = kind === 'tool'
        ? ['{"path":"a.txt","content":"', 'line one ', 'line two ', 'line three ', 'line four ', '"}']
        : ['thinking one ', 'thinking two ', 'thinking three ', 'thinking four ', 'thinking five '];
      if (kind === 'tool') {
        controller.enqueue(enc.encode(frame({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_slow', type: 'function', function: { name: 'Write', arguments: '' } }] })));
      }
      for (const piece of pieces) {
        await new Promise(resolve => setTimeout(resolve, 180));
        if (aborted) return;
        controller.enqueue(enc.encode(frame(kind === 'tool'
          ? { tool_calls: [{ index: 0, function: { arguments: piece } }] }
          : { reasoning_content: piece })));
      }
      if (kind === 'reasoning') controller.enqueue(enc.encode(frame({ content: 'line four done.' })));
      controller.enqueue(enc.encode(frame({}, kind === 'tool' ? 'tool_calls' : 'stop')));
      controller.enqueue(enc.encode('data: [DONE]\n\n'));
      signal?.removeEventListener('abort', abort);
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  for (const platform of Object.values(PLATFORM_BY_HOST)) insertKey(platform);
  resetKeyLocalityCache();
});

const TOOL_SCHEMA ={ type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } };
const SURFACES = [
  {
    path: '/v1/chat/completions',
    headers: (key: string) => ({ Authorization: `Bearer ${key}` }),
    body: { stream: true, tools: [{ type: 'function', function: { name: 'Write', parameters: TOOL_SCHEMA } }], messages: [{ role: 'user', content: 'write a.txt' }] },
    done: '"finish_reason":"tool_calls"',
    doneText: '"finish_reason":"stop"',
  },
  {
    path: '/v1/messages',
    headers: (key: string) => ({ 'x-api-key': key, 'anthropic-version': '2023-06-01' }),
    body: { model: 'auto', max_tokens: 1024, stream: true, tools: [{ name: 'Write', input_schema: TOOL_SCHEMA }], messages: [{ role: 'user', content: 'write a.txt' }] },
    done: '"stop_reason":"tool_use"',
    doneText: '"stop_reason":"end_turn"',
  },
  {
    path: '/v1/responses',
    headers: (key: string) => ({ Authorization: `Bearer ${key}` }),
    body: { model: 'auto', stream: true, tools: [{ type: 'function', name: 'Write', parameters: TOOL_SCHEMA }], input: 'write a.txt' },
    done: 'response.completed',
    doneText: 'response.completed',
  },
];

describe('hedge vs a slow tool-call stream (Bug 5)', () => {
  let app: Express;

  beforeAll(() => {
    app = createApp();
  });

  beforeEach(() => {
    clearAllCooldowns();
    resetModelFailureWindows();
  });

  afterEach(() => {
    for (const name of Object.keys(ENV)) delete process.env[name];
    vi.restoreAllMocks();
  });

  for (const surface of SURFACES) for (const kind of ['tool', 'reasoning'] as const) {
    it(`${surface.path}: a ${kind === 'tool' ? 'tool call' : 'reasoning phase'} that streams past the retry budget on the third attempt is not cut, and nothing is benched`, async () => {
      Object.assign(process.env, ENV);
      const failed: string[] = [];
      let streamed: string | null = null;
      const origFetch = global.fetch;
      vi.spyOn(global, 'fetch').mockImplementation(async (url: any, init?: any) => {
        const target = new URL(String(url));
        const platform = PLATFORM_BY_HOST[target.host];
        if (!platform || !target.pathname.endsWith('/chat/completions')) return origFetch(url, init);
        // The first two platforms asked fail fast (5xx rules the platform out),
        // so the slow stream runs as attempt #3, the first one the hedge covers.
        if (failed.includes(platform) || failed.length < 2) {
          if (!failed.includes(platform)) failed.push(platform);
          return new Response(JSON.stringify({ error: { message: 'upstream exploded' } }), { status: 500, headers: { 'Content-Type': 'application/json' } });
        }
        streamed = platform;
        return slowStream(kind, init?.signal);
      });

      const server = app.listen(0, '127.0.0.1');
      if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
      const { port } = server.address() as { port: number };
      let status = 0;
      let body = '';
      try {
        const res = await fetch(`http://127.0.0.1:${port}${surface.path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...surface.headers(getUnifiedApiKey()) },
          body: JSON.stringify(surface.body),
        });
        status = res.status;
        body = await res.text();
      } finally {
        server.close();
      }

      expect(failed).toHaveLength(2);
      expect(streamed).not.toBeNull();
      expect(status).toBe(200);
      if (kind === 'tool') expect(body).toContain('Write');
      expect(body).toContain('line four');
      expect(body).toContain(kind === 'tool' ? surface.done : surface.doneText);
      const benched = getDb().prepare('SELECT COUNT(*) AS n FROM rate_limit_cooldowns WHERE platform = ?').get(streamed) as { n: number };
      expect(benched.n).toBe(0);
    });
  }
});

describe('hedge abort bench guard (Bug 5)', () => {
  it('a hedge abort of an attempt that already proved alive never benches its route', async () => {
    const keyId = insertKey('nvidia');
    const route = { provider: {} as any, modelId: 'alive-model', modelDbId: 999, apiKey: 'k', keyId, platform: 'nvidia', displayName: 'alive', rpdLimit: null, tpdLimit: null } as RouteResult;
    let routed = false;
    await runFallbackLoop({
      state: newFallbackState(), timeBudgetMs: 100, maxRetries: 3,
      route: () => { if (routed) throw Object.assign(new Error('no more'), { status: 429 }); routed = true; return route; },
      dispatch: async (_route, _attempt, ctx) => {
        ctx.disarmHedge(); // first token arrived
        await new Promise(resolve => setTimeout(resolve, 120)); // then the whole budget went by
        throw newHedgeAbortError();
      },
      logFailure: () => {}, onFatal: () => {}, onRoutingExhausted: () => {}, onExhausted: () => {},
    });
    expect(isOnCooldown('nvidia', 'alive-model', keyId)).toBe(false);
  });
});
