// A client can say which side of an asymmetric embedding model a request is
// for: `input_type` on /v1/embeddings. The hint must reach only providers that
// accept it (a symmetric OpenAI-style endpoint rejects an unknown field with
// 400), and a value this gateway does not understand is ignored rather than
// turning a request that works today into a 400.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockedFunction } from 'vitest';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { clearAllCooldowns } from '../../services/ratelimit.js';
import { stubPublicDns } from '../helpers/dns.js';

beforeEach(() => stubPublicDns());

const realFetch = globalThis.fetch;

let server: Server;
let baseUrl: string;
let token: string;
let fetchMock: MockedFunction<typeof fetch>;

function addKey(platform: string, keyBaseUrl: string | null): number {
  const secret = encrypt(`${platform}-test-key`);
  return Number(getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, enabled, status, base_url)
    VALUES (?, 'test', ?, ?, ?, 1, 'healthy', ?)
  `).run(platform, secret.encrypted, secret.iv, secret.authTag, keyBaseUrl).lastInsertRowid);
}

function addCustomModel(family: string, inputType: string | null) {
  const keyId = addKey('custom', `http://${family}.test/v1`);
  getDb().prepare(`
    INSERT INTO embedding_models (family, platform, model_id, display_name, dimensions, priority, enabled, quota_label, key_id, input_type)
    VALUES (?, 'custom', ?, ?, 2, 1, 1, '', ?, ?)
  `).run(family, family, family, keyId, inputType);
}

beforeEach(async () => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  clearAllCooldowns();
  token = getUnifiedApiKey();
  server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  fetchMock = vi.fn(async () => new Response(JSON.stringify({
    data: [{ index: 0, embedding: Array(2048).fill(0.1) }],
    usage: { prompt_tokens: 1 },
  }), { status: 200, headers: { 'content-type': 'application/json' } })) as MockedFunction<typeof fetch>;
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
  await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
});

async function embed(body: Record<string, unknown>) {
  // realFetch: globalThis.fetch is the provider mock, and the request to OUR
  // server must not be swallowed by it.
  return realFetch(`${baseUrl}/v1/embeddings`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ input: 'hello', ...body }),
  });
}

function upstreamBody(): Record<string, unknown> {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  return JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body));
}

describe('client input_type on /v1/embeddings', () => {
  it('sends no input_type to a symmetric custom endpoint, even when the client sends one', async () => {
    addCustomModel('sym-embed', null);
    const res = await embed({ model: 'sym-embed', input_type: 'passage' });
    expect(res.status).toBe(200);
    expect(upstreamBody()).not.toHaveProperty('input_type');
  });

  it('forwards the client side to an asymmetric custom endpoint', async () => {
    addCustomModel('asym-embed', 'query');
    const res = await embed({ model: 'asym-embed', input_type: 'passage' });
    expect(res.status).toBe(200);
    expect(upstreamBody().input_type).toBe('passage');
  });

  it('keeps the stored side when the client sends nothing', async () => {
    addCustomModel('asym-embed', 'query');
    const res = await embed({ model: 'asym-embed' });
    expect(res.status).toBe(200);
    expect(upstreamBody().input_type).toBe('query');
  });

  it('maps the common synonyms to the two sides', async () => {
    addCustomModel('asym-embed', 'query');
    const res = await embed({ model: 'asym-embed', input_type: 'search_document' });
    expect(res.status).toBe(200);
    expect(upstreamBody().input_type).toBe('passage');
  });

  it.each([['classification'], [null], [42]])('ignores %s with a 200 and the stored side', async (value) => {
    addCustomModel('asym-embed', 'query');
    const res = await embed({ model: 'asym-embed', input_type: value });
    expect(res.status).toBe(200);
    expect(upstreamBody().input_type).toBe('query');
  });

  it('forwards the client side to NVIDIA and keeps query as its default', async () => {
    addKey('nvidia', null);

    const passage = await embed({ model: 'llama-nemotron-embed-vl-1b-v2', input_type: 'passage' });
    expect(passage.status).toBe(200);
    expect(String(fetchMock.mock.calls[0]![0])).toContain('integrate.api.nvidia.com');
    expect(upstreamBody().input_type).toBe('passage');

    fetchMock.mockClear();
    const silent = await embed({ model: 'llama-nemotron-embed-vl-1b-v2' });
    expect(silent.status).toBe(200);
    expect(upstreamBody().input_type).toBe('query');

    fetchMock.mockClear();
    const unknown = await embed({ model: 'llama-nemotron-embed-vl-1b-v2', input_type: 'classification' });
    expect(unknown.status).toBe(200);
    expect(upstreamBody().input_type).toBe('query');
  });
});
