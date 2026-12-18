import { afterEach, describe, expect, it, vi } from 'vitest';
import { getProvider } from '../../providers/index.js';
import { parseKeysFromFile } from '../../lib/key-parser.js';

const provider = getProvider('genmagic')!;
const messages = [{ role: 'user' as const, content: 'Hello' }];

afterEach(() => vi.restoreAllMocks());

describe('GenMagic provider', () => {
  it('validates API keys via GET /api/v1/usage without spending credits', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ object: 'usage', balance_cents: 50 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'Invalid API key' } }), { status: 401 }));

    expect(await provider.validateKey('gm_test_valid')).toBe(true);
    expect(await provider.validateKey('gm_test_invalid')).toMatchObject({ valid: false });
    expect(fetchSpy.mock.calls.every(([url]) => String(url) === 'https://genmagic.co/api/v1/usage')).toBe(true);
  });

  it('rejects non-:free models before calling fetch so paid credits are never spent', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await expect(provider.chatCompletion('gm_test', messages, 'openai/gpt-5')).rejects.toMatchObject({ status: 400 });
    await expect(async () => {
      for await (const _chunk of provider.streamChatCompletion('gm_test', messages, 'anthropic/claude-sonnet-4')) {
        // should reject before yielding
      }
    }).rejects.toMatchObject({ status: 400 });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('completes :free chat requests with X-GenMagic-Client header', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json({
        id: 'chatcmpl-test',
        object: 'chat.completion',
        created: 1766050000,
        model: 'google/gemma-4-31b-it:free',
        choices: [{ index: 0, message: { role: 'assistant', content: 'Hi there' }, finish_reason: 'stop' }],
      }),
    );

    const res = await provider.chatCompletion('gm_test', messages, 'google/gemma-4-31b-it:free');
    expect(res.choices[0].message.content).toBe('Hi there');
    const [url, init] = fetchSpy.mock.calls[0];
    expect(String(url)).toBe('https://genmagic.co/api/v1/chat/completions');
    expect(new Headers(init?.headers).get('x-genmagic-client')).toBe('freellmapi');
  });

  it('streams :free chat completions and rejects empty streams', async () => {
    const sse = [
      'data: {"id":"cmpl-1","object":"chat.completion.chunk","created":1766050000,"model":"google/gemma-4-31b-it:free","choices":[{"index":0,"delta":{"content":"Hello"},"finish_reason":null}]}',
      'data: {"id":"cmpl-1","object":"chat.completion.chunk","created":1766050000,"model":"google/gemma-4-31b-it:free","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
      'data: [DONE]',
      '',
    ].join('\n\n');
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(sse, { headers: { 'content-type': 'text/event-stream' } }),
    );

    const chunks = [];
    for await (const chunk of provider.streamChatCompletion('gm_test', messages, 'google/gemma-4-31b-it:free')) {
      chunks.push(chunk);
    }
    expect(chunks.length).toBe(2);
    expect(chunks[0].choices[0].delta.content).toBe('Hello');

    const emptySse = [
      'data: {"id":"cmpl-2","object":"chat.completion.chunk","created":1766050000,"model":"google/gemma-4-31b-it:free","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
      'data: [DONE]',
      '',
    ].join('\n\n');
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(emptySse, { headers: { 'content-type': 'text/event-stream' } }),
    );
    await expect(async () => {
      for await (const _chunk of provider.streamChatCompletion('gm_test', messages, 'google/gemma-4-31b-it:free')) {
        // should reject on empty output
      }
    }).rejects.toMatchObject({ status: 502 });
  });

  it('recognizes GENMAGIC_ env keys in key-parser', () => {
    const parsed = parseKeysFromFile('GENMAGIC_API_KEY=gm_live_example_1234567890', '.env');
    expect(parsed.keys).toHaveLength(1);
    expect(parsed.keys[0].platform).toBe('genmagic');
  });
});
