import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { loadConfig } from '../../lib/config.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { mintDashboardToken } from '../helpers/auth.js';

// #1913: Dyad (and other clients built on @ai-sdk/openai-compatible) append
// `/models` and `/chat/completions` to the base URL exactly as typed. With the
// bare origin (no `/v1`), `GET /models` got the dashboard's index.html with a
// 200, which Dyad reports as "The provider endpoint did not return valid JSON",
// and the chat call got Express's HTML 404. Both must now reach the API, while
// a browser opening the /models dashboard page still gets the dashboard.

// node:http rather than fetch: fetch drops the forbidden Sec-Fetch-* headers a
// browser navigation carries.
async function request(app: Express, method: string, urlPath: string, headers: Record<string, string> = {}, body?: unknown) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    return await new Promise<{ status: number; type: string; raw: string }>((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port, path: urlPath, method,
        headers: body ? { 'content-type': 'application/json', ...headers } : headers,
      }, res => {
        let raw = '';
        res.on('data', c => { raw += c; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), raw }));
      });
      req.on('error', reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  } finally {
    server.close();
  }
}

function startUpstream(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-1', object: 'chat.completion', created: 1, model: body.model,
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }],
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
      }));
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    const { port } = server.address() as AddressInfo;
    resolve({ url: `http://127.0.0.1:${port}/v1`, close: () => new Promise<void>(r => server.close(() => r())) });
  }));
}

describe('missing /v1 prefix on OpenAI calls (#1913)', () => {
  let app: Express;
  let dist: string;
  let upstream: { url: string; close: () => Promise<void> };
  const bearer = () => ({ Authorization: `Bearer ${getUnifiedApiKey()}` });

  beforeAll(async () => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    // A built dashboard, so the SPA fallback is live exactly as in a real install.
    dist = fs.mkdtempSync(path.join(os.tmpdir(), 'freellmapi-dist-'));
    fs.writeFileSync(path.join(dist, 'index.html'), '<!doctype html><title>dashboard</title>');
    app = createApp({ ...loadConfig(), clientDist: dist });
    upstream = await startUpstream();
    // Only the fake custom endpoint is routable.
    getDb().prepare('UPDATE api_keys SET enabled = 0').run();
    const created = await request(app, 'POST', '/api/keys/custom', { Authorization: `Bearer ${mintDashboardToken()}` }, {
      baseUrl: upstream.url, model: 'fake-model', apiKey: 'k', label: 'Fake',
    });
    expect(created.status).toBe(201);
  });

  afterAll(async () => {
    await upstream.close();
    fs.rmSync(dist, { recursive: true, force: true });
  });

  it('answers GET /models with the API model list when called with a key', async () => {
    const canonical = await request(app, 'GET', '/v1/models', bearer());
    const root = await request(app, 'GET', '/models', bearer());
    expect(root.status).toBe(200);
    expect(root.type).toMatch(/application\/json/);
    expect(JSON.parse(root.raw)).toEqual(JSON.parse(canonical.raw));
    expect(Array.isArray(JSON.parse(root.raw).data)).toBe(true);
  });

  it('serves POST /chat/completions through the normal chat route', async () => {
    const res = await request(app, 'POST', '/chat/completions', bearer(), {
      model: 'fake-model', messages: [{ role: 'user', content: 'hi' }],
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.raw).choices[0].message.content).toBe('OK');
  });

  it('keeps auth on the rewritten paths', async () => {
    const chat = await request(app, 'POST', '/chat/completions', {}, {
      model: 'fake-model', messages: [{ role: 'user', content: 'hi' }],
    });
    expect(chat.status).toBe(401);
    expect(chat.type).toMatch(/application\/json/);
  });

  it('still serves the /models dashboard page to a browser', async () => {
    const page = await request(app, 'GET', '/models', { Accept: 'text/html' });
    expect(page.status).toBe(200);
    expect(page.raw).toContain('dashboard');
    // A navigation never carries a key, but even one that did stays a page.
    const nav = await request(app, 'GET', '/models/decision', { ...bearer(), 'Sec-Fetch-Mode': 'navigate' });
    expect(nav.raw).toContain('dashboard');
  });

  // @google/genai 3 calls /v1, not /v1beta, when it has only a base URL.
  it('serves the Gemini calls of the Google library under /v1', async () => {
    const key = { 'x-goog-api-key': getUnifiedApiKey() };
    const body = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] };
    const answer = await request(app, 'POST', '/v1/models/fake-model:generateContent', key, body);
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.raw).candidates[0].content.parts[0].text).toBe('OK');
    const count = await request(app, 'POST', '/v1/models/fake-model:countTokens', key, body);
    expect(JSON.parse(count.raw).totalTokens).toBeGreaterThan(0);
    expect((await request(app, 'POST', '/v1/models/fake-model:generateContent', {}, body)).status).toBe(401);
  });
});
