import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { getDb, getUnifiedApiKey, initDb, setSetting } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { mintDashboardToken } from '../helpers/auth.js';
import { isLoopback } from '../../routes/ollama.js';
import { REQUEST_MAX_TOKENS_BUDGET_SETTING } from '../../lib/guardrails.js';

async function request(
  app: Express,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const address = server.address() as { port: number };
  const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  server.close();
  let json: any;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, text, body: json, headers: response.headers };
}

function seedGroq(): void {
  const key = encrypt('gsk_ollama_surface_test');
  getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES ('groq', 'ollama-test', ?, ?, ?, 'healthy', 1)
  `).run(key.encrypted, key.iv, key.authTag);
}

describe('Ollama emulation', () => {
  let app: Express;
  let dashboardToken: string;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashboardToken = mintDashboardToken();
  });

  beforeEach(() => {
    getDb().prepare('DELETE FROM api_keys').run();
    getDb().prepare('DELETE FROM requests').run();
    getDb().prepare('DELETE FROM rate_limit_usage').run();
    getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
    setSetting('ollama_emulation', 'off');
    seedGroq();
  });

  afterEach(() => vi.restoreAllMocks());

  it('is closed by default and opens without auth only on loopback', async () => {
    expect((await request(app, 'GET', '/api/tags')).status).toBe(404);
    setSetting('ollama_emulation', 'open-loopback');
    const tags = await request(app, 'GET', '/api/tags');
    expect(tags.status).toBe(200);
    expect(tags.body.models.length).toBeGreaterThan(0);
    // Plain semver — a prerelease suffix compares below the base version for
    // clients that gate features on a minimum Ollama version.
    expect((await request(app, 'GET', '/api/version')).body.version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('answers /api/ps with no running models, behind the same gate as /api/tags', async () => {
    expect((await request(app, 'GET', '/api/ps')).status).toBe(404);
    setSetting('ollama_emulation', 'open-loopback');
    const ps = await request(app, 'GET', '/api/ps');
    expect(ps.status).toBe(200);
    expect(ps.headers.get('content-type')).toContain('application/json');
    // Nothing is loaded locally, so the list is always empty (real Ollama's idle answer).
    expect(ps.body).toEqual({ models: [] });
    setSetting('ollama_emulation', 'key-required');
    expect((await request(app, 'GET', '/api/ps')).status).toBe(401);
    expect((await request(app, 'GET', '/api/ps', undefined, {
      Authorization: `Bearer ${getUnifiedApiKey()}`,
    })).status).toBe(200);
  });

  it('answers /api/tags in full even when the client sends its cached ETag', async () => {
    setSetting('ollama_emulation', 'open-loopback');
    // node:http, not fetch: fetch adds Cache-Control: no-cache to conditional
    // requests, which hides the 304 that clients like browser extensions get.
    const conditionalGet = async (path: string, ifNoneMatch: string) => {
      const server = app.listen(0, '127.0.0.1');
      if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
      const { port } = server.address() as { port: number };
      try {
        return await new Promise<{ status: number; body: string }>((resolve, reject) => {
          http.get({ host: '127.0.0.1', port, path, headers: { 'If-None-Match': ifNoneMatch } }, res => {
            let body = '';
            res.on('data', chunk => { body += chunk; });
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
          }).on('error', reject);
        });
      } finally {
        server.close();
      }
    };
    const etag = (await request(app, 'GET', '/api/tags')).headers.get('etag') ?? '';
    expect(etag).not.toBe('');
    const again = await conditionalGet('/api/tags', etag);
    expect(again.status).toBe(200);
    expect(JSON.parse(again.body).models.length).toBeGreaterThan(0);
    expect((await conditionalGet('/api/version', '*')).status).toBe(200);
    expect((await conditionalGet('/api/ps', '*')).status).toBe(200);
  });

  it('advertises auto plus only available models, and accepts :latest names', async () => {
    setSetting('ollama_emulation', 'open-loopback');
    const tags = await request(app, 'GET', '/api/tags');
    expect(tags.status).toBe(200);
    expect(tags.body.models[0].name).toBe('auto');
    const shown = await request(app, 'POST', '/api/show', { model: `${tags.body.models[1].name}:latest` });
    expect(shown.status).toBe(200);
    expect(shown.body.modified_at).toBeTruthy();
  });

  it('open-loopback refuses a website name that points at this machine', async () => {
    setSetting('ollama_emulation', 'open-loopback');
    // node:http, not fetch: fetch does not let a caller choose the Host header.
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    const { port } = server.address() as AddressInfo;
    const statusFor = (host: string) => new Promise<number>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/api/tags', headers: { Host: host } }, res => {
        res.resume();
        res.on('end', () => resolve(res.statusCode!));
      }).on('error', reject);
    });
    try {
      for (const host of ['evil.example', 'evil.example:3001', 'localhost.evil.example', '127.0.0.1.evil.example', 'notlocal']) {
        expect(await statusFor(host), host).toBe(403);
      }
      for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`, 'host.docker.internal:3001', 'my-mac.local', '192.168.1.20:3001']) {
        expect(await statusFor(host), host).toBe(200);
      }
    } finally { server.close(); }
  });

  it('answers load/unload probes without calling any provider', async () => {
    setSetting('ollama_emulation', 'open-loopback');
    const fetchSpy = vi.spyOn(global, 'fetch');
    const load = await request(app, 'POST', '/api/chat', { model: 'auto', messages: [] });
    expect(load.status).toBe(200);
    expect(load.body.done_reason).toBe('load');
    const unload = await request(app, 'POST', '/api/generate', { model: 'auto', prompt: '', keep_alive: 0 });
    expect(unload.body.done_reason).toBe('unload');
    expect(unload.body.response).toBe('');
    const upstreamCalls = fetchSpy.mock.calls.filter(([url]) =>
      String(url).startsWith('http') && !String(url).includes('127.0.0.1'));
    expect(upstreamCalls).toHaveLength(0);
  });

  it('streams generate frames with a generate-shaped terminal frame', async () => {
    setSetting('ollama_emulation', 'open-loopback');
    const originalFetch = global.fetch;
    vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).includes('api.groq.com/openai/v1/chat/completions')) {
        return new Response(
          'data: {"id":"x","object":"chat.completion.chunk","created":1,"model":"x","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}\n\n'
          + 'data: {"id":"x","object":"chat.completion.chunk","created":1,"model":"x","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":1}}\n\n'
          + 'data: [DONE]\n\n',
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        );
      }
      return originalFetch(url, init);
    });
    const response = await request(app, 'POST', '/api/generate', { model: 'auto', prompt: 'say hi' });
    expect(response.status).toBe(200);
    const frames = response.text.trim().split('\n').map(line => JSON.parse(line));
    expect(frames[0].response).toBe('hi');
    const last = frames.at(-1);
    // Terminal frame must be generate-shaped: `response`, never `message`.
    expect(last.response).toBe('');
    expect(last.message).toBeUndefined();
    expect(last.done).toBe(true);
    expect(Array.isArray(last.context)).toBe(true);
    expect(last.eval_duration).toBeGreaterThan(0);
  });

  it('sends generate images and stop sequences upstream like chat does', async () => {
    setSetting('ollama_emulation', 'open-loopback');
    const originalFetch = global.fetch;
    let upstream: any;
    vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).includes('api.groq.com/openai/v1/chat/completions')) {
        upstream = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({
          id: 'x', object: 'chat.completion', created: 1, model: 'x',
          choices: [{ index: 0, message: { role: 'assistant', content: 'a cat' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 2, completion_tokens: 2 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return originalFetch(url, init);
    });
    const response = await request(app, 'POST', '/api/generate', {
      model: 'auto',
      stream: false,
      prompt: 'what is in this picture?',
      images: ['iVBORw0KGgo='],
      options: { stop: ['END'] },
    });
    expect(response.status).toBe(200);
    const user = upstream.messages.at(-1);
    expect(user.content).toEqual([
      { type: 'text', text: 'what is in this picture?' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
    ]);
    expect(upstream.stop).toEqual(['END']);
  });

  it('routes generate images to a vision model, keeps data URLs and every image, and streams', async () => {
    setSetting('ollama_emulation', 'open-loopback');
    const originalFetch = global.fetch;
    const upstream: any[] = [];
    vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).includes('api.groq.com/openai/v1/chat/completions')) {
        upstream.push(JSON.parse(String(init?.body)));
        return new Response(
          'data: {"id":"x","object":"chat.completion.chunk","created":1,"model":"x","choices":[{"index":0,"delta":{"content":"two cats"},"finish_reason":null}]}\n\n'
          + 'data: {"id":"x","object":"chat.completion.chunk","created":1,"model":"x","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":2}}\n\n'
          + 'data: [DONE]\n\n',
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        );
      }
      return originalFetch(url, init);
    });
    const response = await request(app, 'POST', '/api/generate', {
      model: 'auto',
      system: 'be brief',
      prompt: 'compare these',
      images: ['iVBORw0KGgo=', 'data:image/jpeg;base64,/9j/4AAQ'],
      options: { stop: ['END', 7] },
    });
    expect(response.status).toBe(200);
    const frames = response.text.trim().split('\n').map(line => JSON.parse(line));
    expect(frames[0].response).toBe('two cats');
    expect(frames.at(-1).done).toBe(true);
    expect(upstream).toHaveLength(1);
    expect(upstream[0].model).toContain('llama-4-scout');
    expect(upstream[0].stream).toBe(true);
    expect(upstream[0].stop).toEqual(['END']);
    expect(upstream[0].messages[0]).toMatchObject({ role: 'system' });
    expect(upstream[0].messages[0].content).toContain('be brief');
    expect(upstream[0].messages.at(-1).content).toEqual([
      { type: 'text', text: 'compare these' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/4AAQ' } },
    ]);
  });

  it('keeps text-only generate bodies (images null or empty) as a plain string prompt', async () => {
    setSetting('ollama_emulation', 'open-loopback');
    const originalFetch = global.fetch;
    const upstream: any[] = [];
    vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).includes('api.groq.com/openai/v1/chat/completions')) {
        upstream.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({
          id: 'x', object: 'chat.completion', created: 1, model: 'x',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 2, completion_tokens: 1 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return originalFetch(url, init);
    });
    for (const images of [null, []]) {
      const response = await request(app, 'POST', '/api/generate', {
        model: 'auto', stream: false, prompt: 'hello', suffix: 'bye', images, raw: true, template: '{{ .Prompt }}',
      });
      expect(response.status).toBe(200);
      expect(response.body.response).toBe('ok');
    }
    expect(upstream).toHaveLength(2);
    for (const body of upstream) {
      expect(body.messages.at(-1)).toEqual({
        role: 'user',
        content: 'hello\n\nComplete the text before this suffix:\nbye',
      });
      expect(body.stop).toBeUndefined();
    }
  });

  it('accepts the real legacy embeddings body ({model, prompt})', async () => {
    setSetting('ollama_emulation', 'open-loopback');
    const response = await request(app, 'POST', '/api/embeddings', { model: 'auto', prompt: 'embed me' });
    // No embedding provider is seeded, so upstream fails — but the request
    // must pass validation (not 400 invalid request).
    expect(response.status).not.toBe(400);
  });

  it('returns 401 for a stale dashboard session on the shared embeddings path', async () => {
    setSetting('ollama_emulation', 'off');
    const response = await request(app, 'POST', '/api/embeddings', {}, {
      Authorization: 'Bearer stale-session-token',
    });
    expect(response.status).toBe(401);
  });

  it('does not treat LAN peers as loopback clients', () => {
    const peer = (remoteAddress: string, forwarded?: string) => ({
      socket: { remoteAddress },
      headers: forwarded ? { 'x-forwarded-for': forwarded } : {},
    }) as any;
    expect(isLoopback(peer('127.0.0.1'))).toBe(true);
    expect(isLoopback(peer('::1'))).toBe(true);
    expect(isLoopback(peer('::ffff:127.0.0.1'))).toBe(true);
    expect(isLoopback(peer('192.168.1.20'))).toBe(false);
    expect(isLoopback(peer('10.0.0.5'))).toBe(false);
    expect(isLoopback(peer('127.0.0.1', '203.0.113.5'))).toBe(false);
    expect(isLoopback(peer('127.0.0.1', '127.0.0.1'))).toBe(true);
  });

  // #1884: X-Forwarded-For is appended to, so the left-most hop is whatever the
  // caller sent. A remote client through an appending local proxy must not become
  // local by claiming 127.0.0.1 first.
  it('ignores a caller-supplied loopback hop in front of the proxy hop', () => {
    const peer = (remoteAddress: string, forwarded?: string) => ({
      socket: { remoteAddress },
      headers: forwarded ? { 'x-forwarded-for': forwarded } : {},
    }) as any;
    expect(isLoopback(peer('127.0.0.1', '127.0.0.1, 203.0.113.5'))).toBe(false);
    expect(isLoopback(peer('127.0.0.1', '::1,203.0.113.5'))).toBe(false);
    expect(isLoopback(peer('127.0.0.1', '127.0.0.1, 127.0.0.1'))).toBe(true);
    expect(isLoopback(peer('127.0.0.1', '10.0.0.5, 127.0.0.1'))).toBe(true);
    // A hop this module cannot read as an address is refused, not trusted.
    expect(isLoopback(peer('127.0.0.1', '127.0.0.1, 203.0.113.5:41234'))).toBe(false);
    expect(isLoopback(peer('127.0.0.1', '  '))).toBe(true);
  });

  it('emits Ollama-compatible NDJSON chat frames', async () => {
    setSetting('ollama_emulation', 'open-loopback');
    const originalFetch = global.fetch;
    vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).includes('api.groq.com/openai/v1/chat/completions')) {
        return new Response(
          'data: {"id":"x","object":"chat.completion.chunk","created":1,"model":"x","choices":[{"index":0,"delta":{"content":"one"},"finish_reason":null}]}\n\n'
          + 'data: {"id":"x","object":"chat.completion.chunk","created":1,"model":"x","choices":[{"index":0,"delta":{"content":" two"},"finish_reason":null}]}\n\n'
          + 'data: {"id":"x","object":"chat.completion.chunk","created":1,"model":"x","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'
          + 'data: [DONE]\n\n',
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        );
      }
      return originalFetch(url, init);
    });
    const response = await request(app, 'POST', '/api/chat', {
      model: 'auto',
      messages: [{ role: 'user', content: 'count' }],
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/x-ndjson');
    const frames = response.text.trim().split('\n').map(line => JSON.parse(line));
    expect(frames.slice(0, 2).map(frame => frame.message.content)).toEqual(['one', ' two']);
    expect(frames.at(-1).done).toBe(true);
    expect(frames.at(-1).done_reason).toBe('stop');
  });

  it('does not cap answers when num_predict is unset or -1', async () => {
    setSetting('ollama_emulation', 'open-loopback');
    const originalFetch = global.fetch;
    const sent: unknown[] = [];
    vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).includes('api.groq.com/openai/v1/chat/completions')) {
        sent.push(JSON.parse(String(init?.body)).max_tokens);
        return Response.json({
          id: 'x', object: 'chat.completion', created: 1, model: 'x',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        });
      }
      return originalFetch(url, init);
    });
    const messages = [{ role: 'user', content: 'write a long essay' }];
    await request(app, 'POST', '/api/chat', { model: 'auto', stream: false, messages });
    await request(app, 'POST', '/api/chat', { model: 'auto', stream: false, messages, options: { num_predict: -1 } });
    await request(app, 'POST', '/api/chat', { model: 'auto', stream: false, messages, options: { num_predict: 200 } });
    expect(sent).toHaveLength(3);
    expect(sent[0]).toBeGreaterThan(1024);
    expect(sent[1]).toBe(sent[0]);
    expect(sent[2]).toBe(200);
  });

  it('keeps unset num_predict within the token budget instead of rejecting it', async () => {
    setSetting('ollama_emulation', 'open-loopback');
    setSetting(REQUEST_MAX_TOKENS_BUDGET_SETTING, '4000');
    const originalFetch = global.fetch;
    vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).includes('api.groq.com/openai/v1/chat/completions')) {
        return Response.json({
          id: 'x', object: 'chat.completion', created: 1, model: 'x',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        });
      }
      return originalFetch(url, init);
    });
    try {
      const response = await request(app, 'POST', '/api/chat', {
        model: 'auto', stream: false, messages: [{ role: 'user', content: 'hi' }],
      });
      expect(response.status).toBe(200);
    } finally {
      setSetting(REQUEST_MAX_TOKENS_BUDGET_SETTING, '0');
    }
  });

  it('correlates Ollama tool results with the preceding OpenAI tool call', async () => {
    setSetting('ollama_emulation', 'open-loopback');
    let upstreamBody: any;
    const originalFetch = global.fetch;
    vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).includes('api.groq.com/openai/v1/chat/completions')) {
        upstreamBody = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({
          id: 'chatcmpl-ollama-tool',
          object: 'chat.completion',
          created: 1,
          model: 'openai/gpt-oss-120b',
          choices: [{
            index: 0,
            message: { role: 'assistant', content: 'The file is ready.' },
            finish_reason: 'stop',
          }],
          usage: { prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 },
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return originalFetch(url, init);
    });

    const response = await request(app, 'POST', '/api/chat', {
      model: 'auto',
      stream: false,
      messages: [
        { role: 'user', content: 'Read README.md' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [{
            function: {
              name: 'read_file',
              arguments: { path: 'README.md' },
            },
          }],
        },
        {
          role: 'tool',
          tool_name: 'read_file',
          content: '# FreeLLMAPI',
        },
      ],
    });

    expect(response.status).toBe(200);
    const assistant = upstreamBody.messages[1];
    const tool = upstreamBody.messages[2];
    expect(assistant.tool_calls[0].id).toBeTruthy();
    expect(tool.tool_call_id).toBe(assistant.tool_calls[0].id);
  });

  it('requires the unified bearer key in key-required mode', async () => {
    setSetting('ollama_emulation', 'key-required');
    expect((await request(app, 'GET', '/api/tags')).status).toBe(401);
    expect((await request(app, 'GET', '/api/tags', undefined, {
      Authorization: `Bearer ${getUnifiedApiKey()}`,
    })).status).toBe(200);
  });

  it('preserves the dashboard side of the legacy embeddings path collision', async () => {
    setSetting('ollama_emulation', 'open-loopback');
    const ollama = await request(app, 'POST', '/api/embeddings', {});
    expect(ollama.status).toBe(400);
    expect(ollama.body.error).toContain('invalid request');

    const dashboard = await request(app, 'POST', '/api/embeddings', {}, {
      Authorization: `Bearer ${dashboardToken}`,
    });
    expect(dashboard.status).toBe(404);
    expect(dashboard.text).not.toContain('invalid request');
  });
});
