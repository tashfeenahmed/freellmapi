import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { parseKeysFromFile } from '../../lib/key-parser.js';
import { getProvider } from '../../providers/index.js';
import { applyCatalog } from '../../services/catalog-sync.js';
import { runDecision } from '../../services/decision.js';
import { runEmbeddings } from '../../services/embeddings.js';
import { runRerank } from '../../services/rerank.js';

const LLAMA = 'llama-text-embed-v2', E5 = 'multilingual-e5-large', BGE = 'bge-reranker-v2-m3';
const embedding = (modelId: string) => ({ family: modelId, platform: 'pinecone', modelId, displayName: modelId, dimensions: 1024, maxInputTokens: 2048, priority: 1, enabled: true, quotaLabel: '5M tokens/mo' });
const reranker = { platform: 'pinecone', modelId: BGE, displayName: 'BGE Reranker', priority: 40, enabled: true, quotaLabel: '500 requests/mo' };
const catalog = (decisionModels: unknown[]) => ({ version: '2099.01.01', generatedAt: '2099-01-01T00:00:00Z', tier: 'live', models: [], embeddings: [embedding(LLAMA), embedding(E5)], decisionModels, quirks: [] }) as unknown as Parameters<typeof applyCatalog>[1];
const addKey = (platform: string, baseUrl: string | null = null) => {
  const e = encrypt(platform + '-key');
  getDb().prepare("INSERT INTO api_keys (platform,label,base_url,encrypted_key,iv,auth_tag,status,enabled) VALUES (?,'t',?,?,?,?,'healthy',1)").run(platform, baseUrl, e.encrypted, e.iv, e.authTag);
};
const reply = (model: string, n: number, width = 1024) => Response.json({ model, vector_type: 'dense', data: Array.from({ length: n }, (_, i) => ({ values: Array(width).fill(i + 1) })), usage: { total_tokens: n } });
const sent = (f: { mock: { calls: unknown[][] } }, i = 0) => JSON.parse(String((f.mock.calls[i]![1] as RequestInit).body));

beforeEach(() => { process.env.ENCRYPTION_KEY = '0'.repeat(64); initDb(':memory:'); getDb().prepare('DELETE FROM api_keys').run(); });
afterEach(() => { vi.restoreAllMocks(); getDb().close(); });

describe('Pinecone keys', () => {
  const provider = getProvider('pinecone')!;
  it('checks the key on the free index list, where 403 still means a real key', async () => {
    expect(JSON.stringify(parseKeysFromFile('PINECONE_API_KEY=pcsk_12345678901234567890', '.env'))).toContain('"pinecone"');
    const f = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}', { status: 200 }));
    expect(await provider.validateKey('k')).toBe(true);
    expect(String(f.mock.calls[0]![0])).toBe('https://api.pinecone.io/indexes');
    expect(new Headers(f.mock.calls[0]![1]?.headers).get('api-key')).toBe('k');
    f.mockResolvedValueOnce(new Response('{}', { status: 403 }));
    expect(await provider.validateKey('k')).toBe(true);
    f.mockResolvedValueOnce(new Response('{}', { status: 401 }));
    expect(await provider.validateKey('k')).toMatchObject({ valid: false });
    f.mockResolvedValueOnce(new Response('{}', { status: 503 }));
    await expect(provider.validateKey('k')).rejects.toThrow('inconclusive');
  });
  it('refuses chat', async () => {
    await expect(provider.chatCompletion('k', [{ role: 'user', content: 'hi' }], LLAMA)).rejects.toMatchObject({ status: 422 });
  });
});

describe('Pinecone embeddings', () => {
  beforeEach(() => { addKey('pinecone'); expect(applyCatalog(getDb(), catalog([])).skippedUnknownPlatform).toBe(0); });

  it('splits a large request into batches of 96 and keeps the order', async () => {
    const f = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(reply(LLAMA, 96)).mockResolvedValueOnce(reply(LLAMA, 4));
    const out = await runEmbeddings(LLAMA, Array.from({ length: 100 }, (_, i) => 't' + i));
    expect(out.vectors).toHaveLength(100);
    expect(out.vectors[96]![0]).toBe(1);
    expect(out.inputTokens).toBe(100);
    expect(sent(f, 1).inputs.map((x: { text: string }) => x.text)).toEqual(['t96', 't97', 't98', 't99']);
    expect(sent(f).parameters).toEqual({ input_type: 'passage', truncate: 'END', dimension: 1024 });
  });
  it('sends the query side and a supported width, and no width to a fixed-width model', async () => {
    const f = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(reply(LLAMA, 1, 384)).mockResolvedValueOnce(reply(E5, 1));
    expect((await runEmbeddings(LLAMA, ['a'], 384, 'query')).dimensions).toBe(384);
    expect(sent(f).parameters).toMatchObject({ input_type: 'query', dimension: 384 });
    await runEmbeddings(E5, ['a']);
    expect(sent(f, 1).parameters).toEqual({ input_type: 'passage', truncate: 'END' });
  });
  it('refuses an unsupported width before any request, and mismatched answers after one', async () => {
    const f = vi.spyOn(globalThis, 'fetch');
    await expect(runEmbeddings(E5, ['a'], 384)).rejects.toThrow('dimensions');
    expect(f).not.toHaveBeenCalled();
    for (const bad of [reply('other', 1), reply(LLAMA, 2), reply(LLAMA, 1, 3)]) {
      f.mockResolvedValueOnce(bad);
      await expect(runEmbeddings(LLAMA, ['a'])).rejects.toThrow();
      getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
    }
  });
});

describe('Pinecone reranking', () => {
  const ranks = (data: unknown) => async () => Response.json({ model: BGE, data, usage: { rerank_units: 1 } });

  it('needs an enabled catalog row, and never serves a request that names no model', async () => {
    addKey('pinecone');
    const f = vi.spyOn(globalThis, 'fetch').mockImplementation(ranks([{ index: 0, score: 0.1 }, { index: 1, score: 0.9 }]));
    await expect(runRerank(BGE, 'q', ['a', 'b'])).rejects.toMatchObject({ status: 503 });
    applyCatalog(getDb(), catalog([reranker]));
    await expect(runRerank(undefined, 'q', ['a', 'b'])).rejects.toMatchObject({ status: 503 });
    expect(f).not.toHaveBeenCalled();
    const out = await runRerank(BGE, 'q', ['a', 'b']);
    expect(out).toMatchObject({ platform: 'pinecone', modelId: BGE, results: [{ index: 1, relevanceScore: 0.9, document: 'b' }, { index: 0 }] });
    expect(String(f.mock.calls[0]![0])).toBe('https://api.pinecone.io/rerank');
    expect(sent(f)).toMatchObject({ model: BGE, query: 'q', documents: [{ text: 'a' }, { text: 'b' }], top_n: 2, return_documents: false });
  });
  it('leaves other reranker names on the default pool', async () => {
    addKey('pinecone'); addKey('cohere'); applyCatalog(getDb(), catalog([reranker]));
    const f = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ results: [{ index: 0, relevance_score: 1 }] }));
    expect((await runRerank('rerank-v3.5', 'q', ['a'])).platform).toBe('cohere');
    expect(f).toHaveBeenCalledTimes(1);
  });
  it.each([[[]], [[{ index: 5, score: 1 }]], [[{ index: 0, score: 1 }, { index: 0, score: 1 }]], [[{ index: 0 }]]])('refuses a broken ranking %#', async data => {
    addKey('pinecone'); applyCatalog(getDb(), catalog([reranker]));
    vi.spyOn(globalThis, 'fetch').mockImplementation(ranks(data));
    await expect(runRerank(BGE, 'q', ['a', 'b'])).rejects.toMatchObject({ status: 502 });
  });
  it('answers a named decision, and stays out of automatic decisions', async () => {
    addKey('pinecone'); applyCatalog(getDb(), catalog([reranker]));
    const f = vi.spyOn(globalThis, 'fetch').mockImplementation(ranks([{ index: 1, score: 0.9 }]));
    const body = { state: 'The sea is blue', questions: { c: { type: 'choice' as const, instructions: 'Colour?', criteria: { red: null, blue: 'a cold colour' } } } };
    await expect(runDecision(body, {})).rejects.toThrow();
    expect(f).not.toHaveBeenCalled();
    expect((await runDecision(body, { model: BGE })).answers.c).toMatchObject({ choice: 'blue' });
    expect(sent(f).documents).toEqual([{ text: 'red' }, { text: 'blue: a cold colour' }]);
  });
});
