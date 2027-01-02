import type { ChatCompletionChunk, ChatCompletionResponse, ChatMessage } from '@freellmapi/shared/types.js';
import { contentToString } from '../lib/content.js';
import type { CompletionOptions, KeyValidationResult, ProviderFetchOptions } from './base.js';
import { providerRequestError } from './base.js';
import { OpenAICompatProvider } from './openai-compat.js';
import type { QuotaObservationContext } from '../services/provider-quota.js';

export const NEXROUTE_BASE_URL = 'https://nexroute.run/v1';
export const NEXROUTE_FREE_CHAT_MODEL = 'granite-4.0-h-micro';
export const NEXROUTE_FREE_EMBEDDING_MODEL = 'bge-base-en-v1.5';

const upstreamError = (message: string) => Object.assign(new Error(`NexRoute ${message}`), { status: 502 });

type Bill = { cost?: unknown; total_cost?: unknown; charge?: { cost?: unknown } } | undefined;

function requireFreeChat(model: string): void {
  if (model !== NEXROUTE_FREE_CHAT_MODEL) {
    throw providerRequestError('NexRoute requires the verified free chat model', 'model');
  }
}

function checkResponse(actual: unknown, usage: unknown): void {
  if (actual !== NEXROUTE_FREE_CHAT_MODEL) {
    throw upstreamError('returned a different or missing model identity');
  }
  const bill = usage as Bill;
  if ([bill?.cost, bill?.total_cost, bill?.charge?.cost].some(v => v != null && Number(v) !== 0)) {
    throw upstreamError('reported a nonzero or invalid cost for a free route');
  }
}

/** https://nexroute.run/docs — e-mail signup, no card; the free tier shares
 * 100,000 tokens and 200 requests per account per UTC day across
 * granite-4.0-h-micro chat and bge-base-en-v1.5 embeddings (public config
 * and docs checked 2027-01-01; live-key behaviour not yet verified). The
 * public roster also lists paid models, so chat is pinned to the one free id
 * and any other id is refused before a request can debit a balance.
 * Catalog-only: no bundled rows or automatic discovery that bypasses tiers. */
export class NexRouteProvider extends OpenAICompatProvider {
  constructor() {
    super({ platform: 'nexroute', name: 'NexRoute', baseUrl: NEXROUTE_BASE_URL });
  }

  override get supportsKeyValidation(): boolean { return false; }
  override async validateKey(_apiKey: string): Promise<KeyValidationResult> {
    // GET /v1/models is public and no authenticated read-only endpoint is
    // documented. Do not consume the shared daily quota for a health probe;
    // the first actual served request establishes credential health.
    throw new Error('NexRoute has no documented free credential-validation endpoint; key validity is unknown (no quota spent)');
  }

  protected override fetchWithTimeout(url: string, init: RequestInit, timeoutMs?: number,
    options?: ProviderFetchOptions): Promise<Response> {
    return super.fetchWithTimeout(url, { ...init, redirect: 'error' }, timeoutMs, options);
  }

  override async chatCompletion(apiKey: string, messages: ChatMessage[], modelId: string,
    options?: CompletionOptions, quotaContext?: QuotaObservationContext): Promise<ChatCompletionResponse> {
    requireFreeChat(modelId);
    const response = await super.chatCompletion(apiKey, messages, modelId, options, quotaContext);
    checkResponse(response.model, response.usage);
    if (!response.choices?.some(c =>
      contentToString(c.message?.content).trim() || c.message?.tool_calls?.length)) {
      throw upstreamError('returned an empty completion');
    }
    return response;
  }

  override async *streamChatCompletion(apiKey: string, messages: ChatMessage[], modelId: string,
    options?: CompletionOptions, quotaContext?: QuotaObservationContext): AsyncGenerator<ChatCompletionChunk> {
    requireFreeChat(modelId);
    let finished = false;
    let started = false;
    let preambleBytes = 0;
    const preamble: ChatCompletionChunk[] = [];
    for await (const chunk of super.streamChatCompletion(apiKey, messages, modelId, options, quotaContext)) {
      if ('error' in chunk || !Array.isArray(chunk.choices)) throw upstreamError('returned a malformed stream event');
      // Usage-only events may omit the id, but never trust unidentified content.
      checkResponse(chunk.choices.length ? chunk.model : chunk.model ?? modelId, chunk.usage);
      if (chunk.choices.some(c => c.finish_reason != null)) finished = true;
      if (started) { yield chunk; continue; }
      // Hold an empty preamble for failover, with frame and byte bounds, so
      // an empty stream is refused instead of yielded as a completion.
      preamble.push(chunk);
      preambleBytes += Buffer.byteLength(JSON.stringify(chunk));
      const usable = chunk.choices.some(c =>
        contentToString(c.delta?.content).trim() || c.delta?.tool_calls?.length);
      if (!usable) {
        if (preamble.length >= 1024 || preambleBytes > 256 * 1024) {
          throw upstreamError('returned an excessive empty stream preamble');
        }
        continue;
      }
      started = true;
      yield* preamble;
      preamble.length = 0;
    }
    if (!started) throw upstreamError('returned an empty completion stream');
    if (!finished) throw upstreamError('returned an incomplete completion stream');
  }
}
