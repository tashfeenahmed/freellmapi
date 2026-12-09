// Bug 3: one malformed request (an agent interrupted mid-tool leaves a tool
// call with no result) drew a 400 from every candidate, and every 400 cost
// that model+key a 90s cooldown and a model-failure count, so a single bad
// request benched models for every agent sharing the gateway.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import {
  runFallbackLoop,
  newFallbackState,
  clearModelFailureWindows,
  resetModelFailureWindows,
  isClientShapedBadRequest,
  type ExhaustionBody,
  type FallbackHooks,
} from '../../lib/fallback-loop.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { providerHttpError } from '../../providers/base.js';
import { clearAllCooldowns, isOnCooldown, resetKeyLocalityCache } from '../../services/ratelimit.js';
import type { RouteResult } from '../../services/router.js';
import { createApp } from '../../app.js';
import { INTERRUPTED_TOOL_RESULT } from '../../lib/tool-call-repair.js';

const DANGLING_400 = "API error 400: An assistant message with 'tool_calls' must be followed by tool messages responding to each 'tool_call_id'";
const http400 = (message = DANGLING_400) => providerHttpError(new Response('', { status: 400 }), message);

let kGroq = 0, kCerebras = 0, kMistral = 0;
function insertKey(platform: string): number {
  const { encrypted, iv, authTag } = encrypt(`test-${platform}`);
  return Number(getDb().prepare(
    `INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled) VALUES (?, ?, ?, ?, ?, 'healthy', 1)`,
  ).run(platform, platform, encrypted, iv, authTag).lastInsertRowid);
}
const route = (platform: string, keyId: number, modelId: string, modelDbId: number): RouteResult =>
  ({ provider: {} as any, modelId, modelDbId, apiKey: 'k', keyId, platform, displayName: modelId, rpdLimit: null, tpdLimit: null } as RouteResult);
const hooks = (o: Partial<FallbackHooks>): FallbackHooks => ({
  state: newFallbackState(), timeBudgetMs: 0,
  route: () => { throw new Error('unused'); },
  dispatch: async () => 'done', logFailure: () => {}, onFatal: () => {}, onRoutingExhausted: () => {}, onExhausted: () => {},
  ...o,
});
const exhausted = () => { throw Object.assign(new Error('no more candidates'), { status: 429 }); };
const cooldownRows = () => (getDb().prepare('SELECT COUNT(*) AS n FROM rate_limit_cooldowns').get() as { n: number }).n;

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  process.env.NODE_ENV = 'test';
  initDb(':memory:');
  kGroq = insertKey('groq');
  kCerebras = insertKey('cerebras');
  kMistral = insertKey('mistral');
  resetKeyLocalityCache();
});

beforeEach(() => {
  clearAllCooldowns();
  resetModelFailureWindows();
});

afterEach(() => {
  delete process.env.FREELLMAPI_CLIENT_ERROR_PLATFORMS;
  vi.restoreAllMocks();
});

describe('client-caused 400s in the fallback loop', () => {
  it('400 from two different platforms → answers 400, stops failover, benches nothing', async () => {
    const candidates = [route('groq', kGroq, 'llama', 101), route('cerebras', kCerebras, 'qwen', 102), route('mistral', kMistral, 'small', 103)];
    let i = 0;
    const dispatched: string[] = [];
    let body: ExhaustionBody | null = null;
    await runFallbackLoop(hooks({
      maxRetries: 5,
      route: () => candidates[i++] ?? exhausted(),
      dispatch: async r => { dispatched.push(r.platform); if (r.platform !== 'mistral') throw http400(); return 'done'; },
      onExhausted: b => { body = b; },
    }));
    expect(dispatched).toEqual(['groq', 'cerebras']);
    expect(body).toMatchObject({ status: 400, type: 'invalid_request_error', kind: 'bad_request', code: 'provider_rejected_request' });
    expect(body!.message).toContain('2 different providers (groq, cerebras)');
    expect(isOnCooldown('groq', 'llama', kGroq)).toBe(false);
    expect(isOnCooldown('cerebras', 'qwen', kCerebras)).toBe(false);
    expect(cooldownRows()).toBe(0);
    expect(clearModelFailureWindows()).toBe(0);
  });

  it('a 400 from one platform only is still booked as before once the request ends', async () => {
    const candidates = [route('groq', kGroq, 'llama', 111), route('groq', kGroq, 'gemma', 112), route('cerebras', kCerebras, 'qwen', 113)];
    let i = 0;
    const served: string[] = [];
    let body: ExhaustionBody | null = null;
    await runFallbackLoop(hooks({
      maxRetries: 5,
      route: () => candidates[i++] ?? exhausted(),
      dispatch: async r => { if (r.platform === 'groq') throw http400(); served.push(r.platform); return 'done'; },
      onExhausted: b => { body = b; },
    }));
    expect(served).toEqual(['cerebras']);
    expect(body).toBeNull();
    // Only groq rejected it, so it was a groq-specific rejection: same cooldowns as before Bug 3.
    expect(isOnCooldown('groq', 'llama', kGroq)).toBe(true);
    expect(isOnCooldown('groq', 'gemma', kGroq)).toBe(true);
  });

  it('model-side failures and capability mismatches never count as client errors', async () => {
    const shapes = [
      'API error 400: tool_use_failed: Failed to call a function. Please adjust your prompt.',
      'API error 400: This model does not support tools',
      'API error 400: max_tokens must be less than or equal to 65536',
    ];
    for (const message of shapes) expect(isClientShapedBadRequest(http400(message))).toBe(false);
    expect(isClientShapedBadRequest(http400())).toBe(true);
    // An adapter's own "cannot serve this" is not the upstream judging the request.
    expect(isClientShapedBadRequest(Object.assign(new Error('x'), { status: 400, providerRejection: 'request' }))).toBe(false);

    const candidates = [route('groq', kGroq, 'llama', 121), route('cerebras', kCerebras, 'qwen', 122), route('mistral', kMistral, 'small', 123)];
    let i = 0;
    const served: string[] = [];
    await runFallbackLoop(hooks({
      maxRetries: 5,
      route: () => candidates[i++] ?? exhausted(),
      dispatch: async r => { if (r.platform !== 'mistral') throw http400(shapes[0]); served.push(r.platform); return 'done'; },
    }));
    expect(served).toEqual(['mistral']);
  });

  it('FREELLMAPI_CLIENT_ERROR_PLATFORMS=0 restores the old behaviour', async () => {
    process.env.FREELLMAPI_CLIENT_ERROR_PLATFORMS = '0';
    const candidates = [route('groq', kGroq, 'llama', 131), route('cerebras', kCerebras, 'qwen', 132), route('mistral', kMistral, 'small', 133)];
    let i = 0;
    const served: string[] = [];
    await runFallbackLoop(hooks({
      maxRetries: 5,
      route: () => candidates[i++] ?? exhausted(),
      dispatch: async r => { if (r.platform !== 'mistral') throw http400(); served.push(r.platform); return 'done'; },
    }));
    expect(served).toEqual(['mistral']);
    expect(isOnCooldown('groq', 'llama', kGroq)).toBe(true);
    expect(isOnCooldown('cerebras', 'qwen', kCerebras)).toBe(true);
  });
});

describe('dangling tool calls are repaired before routing', () => {
  let app: Express;

  beforeAll(() => {
    app = createApp();
  });

  it('/v1/chat/completions sends a synthetic tool result for an interrupted tool call', async () => {
    let upstream: any = null;
    const origFetch = global.fetch;
    vi.spyOn(global, 'fetch').mockImplementation(async (url: any, init?: any) => {
      if (String(url).includes('api.groq.com/openai/v1/chat/completions')) {
        upstream = JSON.parse(init.body);
        return new Response(JSON.stringify({
          id: 'chatcmpl-r', object: 'chat.completion', created: 1, model: 'm',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return origFetch(url, init);
    });
    const server = app.listen(0, '127.0.0.1');
    if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
    const { port } = server.address() as { port: number };
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getUnifiedApiKey()}` },
      body: JSON.stringify({
        model: 'llama-3.1-8b-instant',
        tools: [{ type: 'function', function: { name: 'Bash', parameters: { type: 'object', properties: {} } } }],
        messages: [
          { role: 'user', content: 'run the tests' },
          { role: 'assistant', content: null, tool_calls: [{ id: 'call_x', type: 'function', function: { name: 'Bash', arguments: '{}' } }] },
          { role: 'user', content: 'never mind, continue' },
        ],
      }),
    });
    await res.text();
    server.close();
    expect(upstream).not.toBeNull();
    const idx = upstream.messages.findIndex((m: any) => m.role === 'assistant');
    expect(upstream.messages[idx + 1]).toMatchObject({ role: 'tool', tool_call_id: 'call_x', content: INTERRUPTED_TOOL_RESULT });
  });
});
