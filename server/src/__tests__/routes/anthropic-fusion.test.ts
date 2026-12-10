import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';

const { mockRunFusion, fusionActual } = vi.hoisted(() => ({ mockRunFusion: vi.fn(), fusionActual: { mod: null as any } }));

// Keep the real schema/error helpers, but isolate this route test from the
// catalog and upstream provider implementations: the assertions verify that
// the Anthropic Messages surface accepts the virtual `fusion` id (#2305) and
// faithfully translates the existing Fusion result in both wire modes. The
// last test delegates to the REAL runFusion to prove the whole path
// (router → provider adapter) works, with only the network mocked.
vi.mock('../../services/fusion.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/fusion.js')>();
  fusionActual.mod = actual;
  return { ...actual, runFusion: mockRunFusion };
});

import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { addToActiveChain } from '../helpers/chain.js';
import { encrypt } from '../../lib/crypto.js';
import { FusionError } from '../../services/fusion.js';

async function post(app: Express, path: string, body: unknown, headers: Record<string, string> = {}) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const response = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  server.close();
  return { status: response.status, text, headers: response.headers };
}

function anthropicHeaders() {
  return { 'x-api-key': getUnifiedApiKey(), 'anthropic-version': '2023-06-01' };
}

/** Parse an SSE body into ordered {event, data} pairs. */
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

function fusionResult(overrides: { text?: string; toolCalls?: any[] } = {}) {
  return {
    response: {
      id: 'chat-fusion',
      object: 'chat.completion' as const,
      created: 1,
      model: 'fusion',
      choices: [{
        index: 0,
        message: {
          role: 'assistant' as const,
          content: overrides.text ?? 'fused answer',
          ...(overrides.toolCalls ? { tool_calls: overrides.toolCalls } : {}),
        },
        finish_reason: overrides.toolCalls ? 'tool_calls' : 'stop',
      }],
      usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
    },
    routedVia: 'fusion(google/gemini-3.5-flash-lite)',
  };
}

describe('POST /v1/messages virtual Fusion model (#2305)', () => {
  let app: Express;

  beforeAll(async () => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    const db = getDb();
    const { encrypted, iv, authTag } = encrypt('test-key-groq');
    db.prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
      VALUES ('groq', 'fusion-test', ?, ?, ?, 'healthy', 1)
    `).run(encrypted, iv, authTag);
    const info = db.prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label,
                          rpm_limit, rpd_limit, tpm_limit, tpd_limit, monthly_token_budget, context_window, enabled, supports_vision)
      VALUES ('groq', 'fusion-test-model', 'Fusion Test Model', 5, 5, 'Large', 100, NULL, NULL, NULL, '~10M', 131072, 1, 0)
    `).run();
    const modelId = Number(info.lastInsertRowid);
    db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, ?, 1)').run(modelId, 1);
    addToActiveChain(modelId, 1);
  });

  // Block form on purpose: an arrow that RETURNS the mock makes Vitest run
  // the returned function as the hook's cleanup, which would call the mock a
  // second time with zero arguments after every test.
  beforeEach(() => { mockRunFusion.mockReset(); });
  afterEach(() => vi.restoreAllMocks());

  it('dispatches model=fusion and translates the result to the Messages wire format', async () => {
    mockRunFusion.mockResolvedValue(fusionResult());

    const { status, text, headers } = await post(app, '/v1/messages', {
      model: 'fusion',
      max_tokens: 256,
      messages: [{ role: 'user', content: 'compare these answers' }],
      fusion: { strategy: 'best_of', k: 2 },
    }, anthropicHeaders());

    expect(status).toBe(200);
    const body = JSON.parse(text);
    expect(body.type).toBe('message');
    expect(body.role).toBe('assistant');
    expect(body.model).toBe('fusion');
    expect(body.id).toMatch(/^msg_/);
    expect(body.content).toEqual([{ type: 'text', text: 'fused answer' }]);
    expect(body.stop_reason).toBe('end_turn');
    expect(body.usage).toEqual({ input_tokens: 5, output_tokens: 7 });
    expect(headers.get('x-routed-via')).toBe('fusion(google/gemini-3.5-flash-lite)');

    expect(mockRunFusion).toHaveBeenCalledTimes(1);
    expect(mockRunFusion.mock.calls[0][0]).toMatchObject({
      messages: [{ role: 'user', content: 'compare these answers' }],
      config: { strategy: 'best_of', k: 2 },
      vision: false,
    });
  });

  it('maps a fused tool call to a tool_use content block', async () => {
    mockRunFusion.mockResolvedValue(fusionResult({
      text: '',
      toolCalls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }],
    }));

    const { status, text } = await post(app, '/v1/messages', {
      model: 'fusion',
      max_tokens: 256,
      messages: [{ role: 'user', content: 'weather in Paris?' }],
      tools: [{ name: 'get_weather', description: 'Get weather', input_schema: { type: 'object' } }],
    }, anthropicHeaders());

    expect(status).toBe(200);
    const body = JSON.parse(text);
    expect(body.stop_reason).toBe('tool_use');
    expect(body.content).toEqual([{
      type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: 'Paris' },
    }]);
  });

  it('emits the Anthropic SSE sequence for a streamed Fusion judge', async () => {
    mockRunFusion.mockImplementation(async (params: any) => {
      params?.hooks?.onJudgeDelta?.('fused ');
      params?.hooks?.onJudgeDelta?.('stream');
      return fusionResult({ text: 'fused stream' });
    });

    const { status, text } = await post(app, '/v1/messages', {
      model: 'fusion',
      max_tokens: 256,
      stream: true,
      messages: [{ role: 'user', content: 'stream the synthesis' }],
    }, anthropicHeaders());

    expect(status).toBe(200);
    const events = sseEvents(text);
    const names = events.map(e => e.event);
    expect(names[0]).toBe('message_start');
    expect(names).toContain('content_block_start');
    expect(names).toContain('content_block_delta');
    expect(names.indexOf('message_delta')).toBeLessThan(names.indexOf('message_stop'));
    expect(names[names.length - 1]).toBe('message_stop');

    const deltas = events.filter(e => e.event === 'content_block_delta')
      .map(e => e.data.delta?.text ?? '').join('');
    expect(deltas).toContain('fused ');
    expect(deltas).toContain('stream');

    const messageDelta = events.find(e => e.event === 'message_delta');
    expect(messageDelta.data.delta.stop_reason).toBe('end_turn');
    expect(messageDelta.data.usage).toMatchObject({ input_tokens: 5, output_tokens: 7 });
  });

  it('renders a FusionError as an Anthropic error envelope', async () => {
    const fe = new FusionError('fusion: no usable models for the panel.', 400);
    mockRunFusion.mockRejectedValueOnce(fe);

    const { status, text } = await post(app, '/v1/messages', {
      model: 'fusion',
      max_tokens: 256,
      messages: [{ role: 'user', content: 'hi' }],
    }, anthropicHeaders());

    expect(status).toBe(400);
    const body = JSON.parse(text);
    expect(body.type).toBe('error');
    expect(body.error.type).toBe('invalid_request_error');
    expect(body.error.message).toContain('no usable models');
  });

  it('lists fusion in the Anthropic-shaped /v1/models', async () => {
    const server = app.listen(0, '127.0.0.1');
    if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
    const addr = server.address() as { port: number };
    const response = await fetch(`http://127.0.0.1:${addr.port}/v1/models`, {
      headers: anthropicHeaders(),
    });
    const body = await response.json() as any;
    server.close();

    expect(response.status).toBe(200);
    expect(Array.isArray(body.data)).toBe(true);
    expect(body.data.some((m: any) => m.id === 'fusion')).toBe(true);
  });

  it('emits tool_use blocks at index 0 for a streamed tool-only answer', async () => {
    mockRunFusion.mockImplementation(async (params: any) => {
      void params;
      return fusionResult({
        text: '',
        toolCalls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }],
      });
    });

    const { status, text } = await post(app, '/v1/messages', {
      model: 'fusion',
      max_tokens: 256,
      stream: true,
      messages: [{ role: 'user', content: 'weather in Paris?' }],
      tools: [{ name: 'get_weather', description: 'Get weather', input_schema: { type: 'object' } }],
    }, anthropicHeaders());

    expect(status).toBe(200);
    const events = sseEvents(text);
    // Anthropic clients store blocks by index: with no text block, the tool
    // block MUST be index 0 or its input_json_delta is dropped.
    const firstStart = events.find(e => e.event === 'content_block_start');
    expect(firstStart.data.index).toBe(0);
    expect(firstStart.data.content_block.type).toBe('tool_use');
    const inputDelta = events.find(e => e.event === 'content_block_delta');
    expect(inputDelta.data.index).toBe(0);
    expect(inputDelta.data.delta.partial_json).toBe('{"city":"Paris"}');
    const messageDelta = events.find(e => e.event === 'message_delta');
    expect(messageDelta.data.delta.stop_reason).toBe('tool_use');
  });

  it('maps FusionError statuses onto Anthropic error types', async () => {
    const cases: Array<[number, string]> = [[502, 'api_error'], [413, 'request_too_large'], [429, 'rate_limit_error']];
    for (const [status, expectedType] of cases) {
      mockRunFusion.mockRejectedValueOnce(new FusionError(`fusion: probe ${status}`, status));
      const { status: got, text } = await post(app, '/v1/messages', {
        model: 'fusion',
        max_tokens: 256,
        messages: [{ role: 'user', content: 'hi' }],
      }, anthropicHeaders());
      expect(got).toBe(status);
      const body = JSON.parse(text);
      expect(body.error.type).toBe(expectedType);
    }
  });

  it('answers a streamed Fusion that fails before any output with a JSON error, not SSE', async () => {
    mockRunFusion.mockRejectedValueOnce(new FusionError('fusion: all panel models failed', 503));
    const { status, text, headers } = await post(app, '/v1/messages', {
      model: 'fusion',
      max_tokens: 256,
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    }, anthropicHeaders());
    expect(status).toBe(503);
    // The SSE headers are deferred to the first frame, so a failure before
    // any panel or judge output leaves them unset: clients that branch on
    // content-type see a plain JSON envelope.
    expect(headers.get('content-type')).toContain('application/json');
    expect(text).not.toContain('message_start');
    const body = JSON.parse(text);
    expect(body.error.type).toBe('api_error');
  });

  it('ends a streamed Fusion with an SSE error frame when it fails after judge deltas', async () => {
    mockRunFusion.mockImplementationOnce(async (params: any) => {
      params.hooks.onJudgeDelta('partial answer');
      throw new FusionError('fusion: judge stream interrupted', 502);
    });
    const { status, text } = await post(app, '/v1/messages', {
      model: 'fusion',
      max_tokens: 256,
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    }, anthropicHeaders());
    // The stream already committed (headers flushed by the first delta), so
    // the failure rides the wire as a final `event: error` frame instead.
    expect(status).toBe(200);
    const events = sseEvents(text);
    expect(events.some(e => e.event === 'message_start')).toBe(true);
    expect(events.some(e => e.event === 'content_block_delta' && e.data.delta.text === 'partial answer')).toBe(true);
    const last = events[events.length - 1];
    expect(last.event).toBe('error');
    expect(last.data.error.type).toBe('api_error');
    expect(events.some(e => e.event === 'message_stop')).toBe(false);
  });

  it('runs the REAL fusion fan-out end to end (router → provider adapter, network mocked)', async () => {
    // Delegate to the real runFusion; only the upstream HTTP is mocked. The
    // explicit panel names the seeded groq model, so one panel slot runs and
    // (single survivor) its answer is returned without a judge call.
    mockRunFusion.mockImplementation((p: any) => fusionActual.mod.runFusion(p));
    const origFetch = global.fetch;
    vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      const urlStr = typeof url === 'string' ? url : url.toString();
      if (urlStr.includes('api.groq.com/openai/v1/chat/completions')) {
        return {
          ok: true,
          json: () => Promise.resolve({
            id: 'chatcmpl-real', object: 'chat.completion', created: 1, model: 'fusion-test-model',
            choices: [{ index: 0, message: { role: 'assistant', content: 'real fused answer' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 },
          }),
        } as any;
      }
      return origFetch(url as any, init);
    });

    const { status, text } = await post(app, '/v1/messages', {
      model: 'fusion',
      max_tokens: 256,
      messages: [{ role: 'user', content: 'hello via the real fan-out' }],
      fusion: { models: ['fusion-test-model'] },
    }, anthropicHeaders());

    expect(status).toBe(200);
    const body = JSON.parse(text);
    expect(body.type).toBe('message');
    expect(body.content).toEqual([{ type: 'text', text: 'real fused answer' }]);
    expect(body.usage).toEqual({ input_tokens: 9, output_tokens: 4 });
  });
});