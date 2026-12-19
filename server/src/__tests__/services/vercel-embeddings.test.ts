import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { EMBEDDING_PLATFORMS, runEmbeddings } from '../../services/embeddings.js';
import { applyCatalog } from '../../services/catalog-sync.js';

const DIMS = 1024;
const vector = (value = 0.1) => Array(DIMS).fill(value);
const row = {
  platform: 'vercel',
  modelId: 'openai/text-embedding-3-small',
  family: 'vercel-text-embedding-3-small',
  displayName: 'text-embedding-3-small',
  dimensions: DIMS,
  maxInputTokens: 8191,
  priority: 1,
  enabled: true,
  quotaLabel: 'Shared monthly free credits',
};
const catalog = {
  version: '2099.01.01',
  generatedAt: '2099-01-01T00:00:00Z',
  tier: 'live' as const,
  models: [],
  embeddings: [row],
  quirks: [],
};

function seed() {
  const secret = encrypt('vercel-test-key');
  getDb()
    .prepare("INSERT INTO api_keys (platform,label,encrypted_key,iv,auth_tag,status,enabled) VALUES ('vercel','test',?,?,?,'unknown',1)")
    .run(secret.encrypted, secret.iv, secret.authTag);
  expect(applyCatalog(getDb(), catalog).skippedUnknownPlatform).toBe(0);
}

beforeEach(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
});
afterEach(() => {
  vi.restoreAllMocks();
  getDb().close();
});

describe('Vercel AI Gateway embeddings', () => {
  it('routes /v1/embeddings with float vectors in input order', async () => {
    seed();
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(
      Response.json({
        model: row.modelId,
        data: [
          { index: 1, embedding: vector(0.2) },
          { index: 0, embedding: vector(0.1) },
        ],
        usage: { prompt_tokens: 12 },
      }),
    );

    const result = await runEmbeddings(row.family, ['first', 'second']);

    expect(EMBEDDING_PLATFORMS.has('vercel')).toBe(true);
    expect(fetch.mock.calls[0][0]).toBe('https://ai-gateway.vercel.sh/v1/embeddings');
    expect(fetch.mock.calls[0][1]).toMatchObject({
      headers: { Authorization: 'Bearer vercel-test-key' },
    });
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({
      model: row.modelId,
      input: ['first', 'second'],
    });
    expect(result).toMatchObject({
      platform: 'vercel',
      modelId: row.modelId,
      dimensions: DIMS,
      inputTokens: 12,
    });
    expect(result.vectors.map(v => v[0])).toEqual([0.1, 0.2]);
  });

  it('forwards an explicit dimensions override', async () => {
    seed();
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(
      Response.json({ model: row.modelId, data: [{ index: 0, embedding: [0.1, 0.2] }] }),
    );
    expect((await runEmbeddings(row.family, ['hello'], 2)).dimensions).toBe(2);
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body)).dimensions).toBe(2);
  });

  it('preserves upstream backoff on 429', async () => {
    seed();
    vi.spyOn(global, 'fetch').mockResolvedValue(
      new Response('limited', { status: 429, headers: { 'Retry-After': '30' } }),
    );
    await expect(runEmbeddings(row.family, ['hello'])).rejects.toMatchObject({
      status: 429,
      retryAfterMs: 30_000,
    });
  });

  it.each([401, 403, 503])('fails closed on HTTP %s with the upstream auth/backoff envelope', async status => {
    seed();
    // Vercel answers errors as { error: { message, type, param, code } }.
    vi.spyOn(global, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ error: { message: 'Invalid API key', type: 'authentication_error', param: null, code: 'invalid_api_key' } }),
        { status, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    let caught: unknown = null;
    try {
      await runEmbeddings(row.family, ['hello']);
    } catch (err) {
      caught = err;
    }
    expect(caught).toMatchObject({ status: 502 });
    expect((caught as Error)?.message).not.toContain('vercel-test-key');
    expect(JSON.stringify(caught)).not.toContain('vercel-test-key');
  });
});
