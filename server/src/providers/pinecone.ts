import type { ChatCompletionChunk, ChatCompletionResponse, ChatMessage, Platform } from '@freellmapi/shared/types.js';
import { proxyFetch } from '../lib/proxy.js';
import { BaseProvider, parseRetryAfterMs, type KeyValidationResult } from './base.js';

export const PINECONE_BASE_URL = 'https://api.pinecone.io';
const API_VERSION = '2025-10';
const TIMEOUT_MS = 30_000;
/** Pinecone takes at most 96 texts in one embed request. */
const EMBED_BATCH = 96;

/** Vector widths each hosted embedding model can return, default first. */
const EMBED_WIDTHS: Record<string, readonly number[]> = {
  'llama-text-embed-v2': [1024, 384, 512, 768, 2048],
  'multilingual-e5-large': [1024],
};

/** Rerankers the free Starter plan can call. Pinecone's hosted Cohere rerankers
 *  answer 403 there, so they are not listed. */
export const PINECONE_RERANKERS: ReadonlySet<string> = new Set(['bge-reranker-v2-m3', 'pinecone-rerank-v0']);

export class PineconeError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfterMs?: number) { super(message); }
}

const headers = (key: string) => ({
  'Api-Key': key.trim(), 'X-Pinecone-API-Version': API_VERSION, 'Content-Type': 'application/json',
});

async function post(path: string, key: string, body: unknown, kind: 'embedding' | 'unknown', signal?: AbortSignal): Promise<unknown> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const res = await proxyFetch(PINECONE_BASE_URL + path, {
    method: 'POST', redirect: 'error', headers: headers(key), body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  }, 'pinecone', kind, TIMEOUT_MS);
  if (!res.ok) {
    const detail = await res.json().catch(() => null) as { error?: { message?: unknown } } | null;
    const message = typeof detail?.error?.message === 'string' ? ': ' + detail.error.message.slice(0, 200) : '';
    throw new PineconeError(`Pinecone HTTP ${res.status}${message}`, res.status, parseRetryAfterMs(res.headers.get('retry-after')));
  }
  return res.json().catch(() => null);
}

export async function pineconeEmbed(key: string, model: string, texts: string[], side: 'query' | 'passage', dimensions?: number): Promise<{ vectors: number[][]; inputTokens: number | null }> {
  const widths = Object.hasOwn(EMBED_WIDTHS, model) ? EMBED_WIDTHS[model]! : undefined;
  const width = dimensions ?? widths?.[0];
  if (!widths || width === undefined || !widths.includes(width)) throw new PineconeError('Unsupported Pinecone embedding model or dimensions', 400);
  const vectors: number[][] = [];
  let inputTokens: number | null = 0;
  for (let i = 0; i < texts.length; i += EMBED_BATCH) {
    const batch = texts.slice(i, i + EMBED_BATCH);
    const body = await post('/embed', key, {
      model, inputs: batch.map(text => ({ text })),
      parameters: { input_type: side, truncate: 'END', ...(widths.length > 1 ? { dimension: width } : {}) },
    }, 'embedding') as { model?: string; data?: { values?: number[] }[]; usage?: { total_tokens?: number } } | null;
    if (body?.model !== model || !Array.isArray(body.data) || body.data.length !== batch.length ||
        body.data.some(d => !Array.isArray(d?.values) || d.values.length !== width || !d.values.every(Number.isFinite))) {
      throw new PineconeError('Pinecone returned mismatched or malformed embeddings', 502);
    }
    vectors.push(...body.data.map(d => d.values!));
    const used = body.usage?.total_tokens;
    inputTokens = inputTokens !== null && typeof used === 'number' && Number.isSafeInteger(used) && used >= 0 ? inputTokens + used : null;
  }
  return { vectors, inputTokens };
}

/** Best first. One request spends one of the model's 500 monthly free requests. */
export async function pineconeRerank(key: string, model: string, query: string, documents: string[], topN: number, signal?: AbortSignal): Promise<{ index: number; relevanceScore: number }[]> {
  if (!PINECONE_RERANKERS.has(model)) throw new PineconeError('Unsupported Pinecone reranker', 400);
  const body = await post('/rerank', key, {
    model, query, documents: documents.map(text => ({ text })), top_n: topN, return_documents: false,
    parameters: { truncate: 'END' },
  }, 'unknown', signal) as { model?: string; data?: { index: number; score: number }[] } | null;
  const ranks = body?.data;
  if (body?.model !== model || !Array.isArray(ranks) || !ranks.length ||
      ranks.some(r => !Number.isInteger(r?.index) || r.index < 0 || r.index >= documents.length || !Number.isFinite(r.score)) ||
      new Set(ranks.map(r => r.index)).size !== ranks.length) {
    throw new PineconeError('Pinecone returned an invalid ranking', 502);
  }
  return ranks.map(r => ({ index: r.index, relevanceScore: r.score })).sort((a, b) => b.relevanceScore - a.relevanceScore);
}

// Pinecone Inference (pinecone.io), free Starter plan with no card: 5M embedding
// tokens a month per model and 500 rerank requests a month per model.
export class PineconeProvider extends BaseProvider {
  readonly platform: Platform = 'pinecone';
  readonly name = 'Pinecone';
  readonly supportsChat = false;

  // GET /models answers 200 for any key, so the check lists indexes, which is
  // free. A key without index rights gets 403 and can still embed and rerank.
  async validateKey(apiKey: string): Promise<KeyValidationResult> {
    const res = await proxyFetch(PINECONE_BASE_URL + '/indexes', {
      method: 'GET', redirect: 'error', headers: headers(apiKey), signal: AbortSignal.timeout(10_000),
    }, 'pinecone', 'unknown', 10_000);
    await res.body?.cancel();
    if (res.status === 401) return { valid: false, error: 'Pinecone key validation failed (HTTP 401): invalid API key' };
    if (res.ok || res.status === 403) return true;
    throw new Error(`Pinecone key validation inconclusive (HTTP ${res.status})`);
  }

  private chatRefusal(): Error {
    return Object.assign(new Error('Pinecone serves embeddings and reranking, not chat completions'), { status: 422 });
  }

  async chatCompletion(_key: string, _messages: ChatMessage[], _model: string): Promise<ChatCompletionResponse> {
    throw this.chatRefusal();
  }

  // eslint-disable-next-line require-yield -- refusal must reject on iterator.next()
  async *streamChatCompletion(_key: string, _messages: ChatMessage[], _model: string): AsyncGenerator<ChatCompletionChunk> {
    throw this.chatRefusal();
  }
}
