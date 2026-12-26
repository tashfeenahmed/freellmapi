import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatCompletionChunk, ChatMessage } from '@freellmapi/shared/types.js';
import { OpenAICompatProvider } from '../../providers/openai-compat.js';
import { getProvider, resolveProvider } from '../../providers/index.js';
import { stubPublicDns } from '../helpers/dns.js';

const model = 'gpt-6.1-sol';
const messages: ChatMessage[] = [{ role: 'user', content: 'Say OK' }];
const provider = () => getProvider('jarvisai')!;
const completed = (override: Record<string, unknown> = {}) => ({
  id: 'resp_test', created_at: 123, model, status: 'completed',
  output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }],
  usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15,
    input_tokens_details: { cached_tokens: 2 }, output_tokens_details: { reasoning_tokens: 1 } },
  ...override,
});
const terminal = (override: Record<string, unknown> = {}) => ({ type: 'response.completed', response: completed(override) });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function sse(events: unknown[], fragmented = false) {
  const bytes = new TextEncoder().encode(events.map(event => `event: ignored\r\ndata: ${JSON.stringify(event)}\r\n\r\n`).join(''));
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      if (fragmented) for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
      else controller.enqueue(bytes);
      controller.close();
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
}

async function collect(generator: AsyncGenerator<ChatCompletionChunk>) {
  const chunks: ChatCompletionChunk[] = [];
  for await (const chunk of generator) chunks.push(chunk);
  return chunks;
}

describe('JarvisAI Responses transport', () => {
  beforeEach(() => stubPublicDns());
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it.each(['jarvisai', 'custom'] as const)('uses Responses for %s without trying Chat Completions', async platform => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([terminal()]));
    const adapter = platform === 'jarvisai' ? provider() : resolveProvider('custom', 'https://jarvisai.to/v1')!;
    const signal = new AbortController().signal;
    const result = await adapter.chatCompletion('test-key', [{ role: 'system', content: 'Be brief' }, ...messages], model,
      { max_tokens: 512, contextBudget: 300, temperature: 0, top_p: 0, reasoning_effort: 'low', signal });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('https://jarvisai.to/v1/responses');
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer test-key' });
    expect(init?.signal).toBeDefined();
    expect(JSON.parse(String(init?.body))).toEqual({
      model, instructions: 'Be brief', input: [{ role: 'user', content: [{ type: 'input_text', text: 'Say OK' }] }],
      stream: true, store: false, max_output_tokens: 300, temperature: 0, top_p: 0, reasoning: { effort: 'low' },
    });
    expect(result.choices[0]).toMatchObject({ message: { content: 'OK' }, finish_reason: 'stop' });
    expect(result.usage).toEqual({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15,
      prompt_tokens_details: { cached_tokens: 2 }, completion_tokens_details: { reasoning_tokens: 1 } });
    expect(result._routed_via).toEqual({ platform, model });
  });

  it.each(['https://jarvisai.to.other.example/v1', 'https://other.example/jarvisai.to/v1'])('keeps other custom endpoints on Chat Completions: %s', async baseUrl => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({
      id: 'chat_test', object: 'chat.completion', model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
    await resolveProvider('custom', baseUrl)!.chatCompletion('k', messages, model);
    expect(fetch.mock.calls[0][0]).toBe(`${baseUrl}/chat/completions`);
  });

  it('preserves custom headers and keeps model discovery on /models', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(sse([terminal()]))
      .mockResolvedValueOnce(json({ data: [{ id: model }] }));
    const adapter = new OpenAICompatProvider({ platform: 'custom', name: 'Jarvis relay', baseUrl: 'https://jarvisai.to/v1',
      extraHeaders: { 'X-Account': 'test-account' } });
    await adapter.chatCompletion('k', messages, model);
    expect(fetch.mock.calls[0][1]?.headers).toMatchObject({ 'X-Account': 'test-account' });
    await expect(adapter.validateKey('k')).resolves.toBe(true);
    expect(fetch.mock.calls[1][0]).toBe('https://jarvisai.to/v1/models');
  });

  it('translates images, tool history and structured output without forwarding chat-only fields', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([terminal({
      output: [{ type: 'function_call', call_id: 'call_next', name: 'weather', arguments: '{"city":"Paris"}' }],
    })]));
    const result = await provider().chatCompletion('k', [
      { role: 'user', content: ['Look', { type: 'image_url', image_url: { url: 'https://example.com/image.png', detail: 'low' } }] },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_prev', type: 'function', function: { name: 'weather', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_prev', content: 'sunny' },
    ], model, {
      tools: [{ type: 'function', function: { name: 'weather', strict: true, parameters: { type: 'object' } } }],
      tool_choice: { type: 'function', function: { name: 'weather' } }, parallel_tool_calls: false,
      response_format: { type: 'json_schema', json_schema: { name: 'result', strict: true, schema: { type: 'object' } } },
      seed: 42, frequency_penalty: 1,
    });
    const body = JSON.parse(String(fetch.mock.calls[0][1]?.body));
    expect(body.input).toEqual([
      { role: 'user', content: [{ type: 'input_text', text: 'Look' }, { type: 'input_image', image_url: 'https://example.com/image.png', detail: 'low' }] },
      { type: 'function_call', call_id: 'call_prev', name: 'weather', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_prev', output: 'sunny' },
    ]);
    expect(body.tools).toEqual([{ type: 'function', name: 'weather', strict: true, parameters: { type: 'object' } }]);
    expect(body.tool_choice).toEqual({ type: 'function', name: 'weather' });
    expect(body.parallel_tool_calls).toBe(false);
    expect(body.text.format).toEqual({ type: 'json_schema', name: 'result', strict: true, schema: { type: 'object' } });
    expect(body).not.toHaveProperty('seed');
    expect(body).not.toHaveProperty('frequency_penalty');
    expect(result.choices[0]).toMatchObject({ finish_reason: 'tool_calls', message: { tool_calls: [{ id: 'call_next' }] } });
  });

  it('streams text and reasoning before the terminal response without duplicating output', async () => {
    const events = [
      { type: 'response.created', response: { id: 'resp_test', created_at: 123 } },
      { type: 'response.reasoning_summary_text.delta', delta: 'Think' },
      { type: 'response.output_text.delta', delta: 'O' },
      { type: 'response.output_text.delta', delta: 'K' },
      terminal({ output: [{ type: 'reasoning', summary: [{ text: 'Think' }] }, ...completed().output] }),
    ];
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse(events, true));
    const generator = provider().streamChatCompletion('k', messages, model, { stream_options: { include_usage: true } });
    expect((await generator.next()).value).toMatchObject({ id: 'resp_test', choices: [{ delta: { reasoning_content: 'Think' } }] });
    expect((await generator.next()).value).toMatchObject({ choices: [{ delta: { content: 'O' } }] });
    const chunks = await collect(generator);
    expect(chunks[0].choices[0].delta.content).toBe('K');
    expect(chunks.at(-2)?.choices[0].finish_reason).toBe('stop');
    expect(chunks.at(-1)).toMatchObject({ choices: [], usage: { total_tokens: 15 } });
  });

  it('maps fragmented Unicode, refusals and terminal-only output', async () => {
    const text = 'OK \u2713';
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([
      { type: 'response.refusal.delta', delta: text },
      terminal({ output: [{ type: 'message', content: [{ type: 'refusal', refusal: text }] }] }),
    ], true));
    const result = await provider().chatCompletion('k', messages, model);
    expect(result.choices[0].message.content).toBe(text);
  });

  it('emits indexed parallel tool argument deltas and does not repeat completed calls', async () => {
    const calls = [
      { type: 'function_call', call_id: 'call_a', name: 'weather', arguments: '{"a":1}' },
      { type: 'function_call', call_id: 'call_b', name: 'time', arguments: '{}' },
    ];
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([
      { type: 'response.output_item.added', output_index: 1, item: { ...calls[0], arguments: '' } },
      { type: 'response.output_item.added', output_index: 3, item: { ...calls[1], arguments: '' } },
      { type: 'response.function_call_arguments.delta', output_index: 3, delta: '{}' },
      { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"a":' },
      { type: 'response.function_call_arguments.delta', output_index: 1, delta: '1}' },
      terminal({ output: calls }),
    ]));
    const chunks = await collect(provider().streamChatCompletion('k', messages, model));
    const tools = chunks.flatMap(chunk => chunk.choices.flatMap(choice => choice.delta.tool_calls ?? []));
    expect(tools).toMatchObject([
      { index: 0, id: 'call_a', function: { name: 'weather', arguments: '' } },
      { index: 1, id: 'call_b', function: { name: 'time', arguments: '' } },
      { index: 1, function: { arguments: '{}' } },
      { index: 0, function: { arguments: '{"a":' } },
      { index: 0, function: { arguments: '1}' } },
    ]);
    expect(chunks.at(-1)?.choices[0].finish_reason).toBe('tool_calls');
    expect(chunks.every(chunk => !chunk.usage)).toBe(true);
    expect(new Set(chunks.map(chunk => chunk.id)).size).toBe(1);
  });

  it.each([['max_output_tokens', 'length'], ['content_filter', 'content_filter']])('maps incomplete %s responses', async (reason, finish) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([
      { type: 'response.incomplete', response: completed({ status: 'incomplete', incomplete_details: { reason } }) },
    ]));
    expect((await provider().chatCompletion('k', messages, model)).choices[0].finish_reason).toBe(finish);
  });

  it('accepts a JSON terminal response from a compatible gateway', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(completed()));
    expect((await provider().chatCompletion('k', messages, model)).choices[0].message.content).toBe('OK');
  });

  it('preserves HTTP status, retry delay and malformed JSON diagnostics', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('upstream unavailable', { status: 429, headers: { 'Retry-After': '12' } }))
      .mockResolvedValueOnce(new Response('{"error":{"message":"use "responses" instead"}}', { status: 404 }));
    await expect(provider().chatCompletion('k', messages, model)).rejects.toMatchObject({ status: 429, retryAfterMs: 12000 });
    await expect(provider().chatCompletion('k', messages, model)).rejects.toThrow('use "responses" instead');
  });

  it.each([
    [{ type: 'response.output_text.delta', delta: 'O' }],
    [{ type: 'response.failed', response: { error: { message: 'outage' } } }],
    [terminal({ output: [] })],
    [terminal({ status: 'incomplete', incomplete_details: { reason: 'unknown' } })],
    [terminal({ output: [{ type: 'function_call', name: 'missing_call_id' }] })],
  ])('does not report failed, truncated or invalid Responses streams as success: %j', async (...events) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse(events));
    await expect(provider().chatCompletion('k', messages, model)).rejects.toMatchObject({ status: 502 });
  });

  it('cancels the upstream stream when the downstream consumer stops', async () => {
    const cancel = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"O"}\n\n'));
      },
      cancel,
    }), { headers: { 'content-type': 'text/event-stream' } }));
    const generator = provider().streamChatCompletion('k', messages, model);
    await generator.next();
    await generator.return(undefined);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each(['text/event-stream', 'application/json'])('bounds stalled %s bodies and cancels the reader', async contentType => {
    vi.stubEnv('PROVIDER_STREAM_STALL_TIMEOUT_MS', '10');
    const cancel = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new ReadableStream<Uint8Array>({ cancel }),
      { headers: { 'content-type': contentType } }));
    await expect(provider().chatCompletion('k', messages, model, { timeoutMs: 10 })).rejects.toThrow('first byte');
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each([
    ['text/event-stream', 'data: {not JSON}\n\n'],
    ['text/event-stream', 'data: [DONE]\n\n'],
    ['application/json', 'not JSON'],
    ['application/json', 'null'],
  ])('rejects malformed or prematurely terminated %s bodies', async (contentType, body) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { headers: { 'content-type': contentType } }));
    await expect(provider().chatCompletion('k', messages, model)).rejects.toMatchObject({ status: 502 });
  });

  it('rejects unsupported media and stop sequences instead of silently erasing them', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    await expect(provider().chatCompletion('k', [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'test' } }] }], model))
      .rejects.toMatchObject({ status: 422 });
    await expect(provider().chatCompletion('k', messages, model, { stop: 'END' })).rejects.toMatchObject({ status: 422 });
    expect(fetch).not.toHaveBeenCalled();
  });
});
