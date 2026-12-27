import type { ChatCompletionChunk, ChatMessage } from '@freellmapi/shared/types.js';
import { proxyFetch } from '../lib/proxy.js';
import type { QuotaObservationContext } from '../services/provider-quota.js';
import { providerHttpError, type CompletionOptions, type ProviderFetchOptions } from './base.js';
import { OpenAICompatProvider } from './openai-compat.js';

export const SIXTY_DB_URL = 'https://api.60db.ai';
export class SixtyDbError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

// A single allowance covers all four APIs. Fail closed if a workspace has
// switched to a plan where paid top-ups could fund inference.
export async function checkSixtyDbPlan(key: string | null, signal?: AbortSignal, validationOnly = false) {
  if (!key) throw new SixtyDbError('60db API key required', 401);
  const timeout = AbortSignal.timeout(10_000);
  const res = await proxyFetch(SIXTY_DB_URL + '/billing/current-plan', {
    headers: { Authorization: 'Bearer ' + key }, redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  }, '60db', 'unknown', 10_000);
  if (!res.ok) {
    await res.body?.cancel();
    throw new SixtyDbError('60db plan check failed', res.status);
  }
  const response = await res.json().catch(() => null) as {
    data?: { plan?: { slug?: string; next_payment_usd?: number | null }; credits?: { remaining_credits?: number } };
  } | null;
  const plan = response?.data;
  if (plan?.plan?.slug !== 'free' || plan.plan.next_payment_usd) {
    throw new SixtyDbError('A verified 60db Free workspace is required', 403);
  }
  const remaining = plan.credits?.remaining_credits;
  if (!validationOnly && !(typeof remaining === 'number' && remaining > 0)) {
    throw new SixtyDbError('No confirmed 60db credits remaining', 429);
  }
}

export class SixtyDbProvider extends OpenAICompatProvider {
  constructor() {
    super({ platform: '60db', name: '60db', baseUrl: SIXTY_DB_URL + '/v1' });
  }

  override async validateKey(key: string) {
    try {
      await checkSixtyDbPlan(key, undefined, true);
      return true;
    } catch (e) {
      if (e instanceof SixtyDbError && [401, 403].includes(e.status)) return false;
      throw e;
    }
  }

  protected override async fetchWithTimeout(url: string, init: RequestInit, timeoutMs?: number, options?: ProviderFetchOptions) {
    const res = await super.fetchWithTimeout(url, { ...init, redirect: 'error' }, timeoutMs, options);
    if (!res.ok) {
      await res.body?.cancel();
      throw providerHttpError(res, '60db request failed (' + res.status + ')');
    }
    return res;
  }

  private async check(key: string, model: string, options?: CompletionOptions) {
    if (model !== 'vyas') throw new SixtyDbError('Unsupported 60db chat model', 400);
    await checkSixtyDbPlan(key, options?.signal);
  }

  override async chatCompletion(key: string, messages: ChatMessage[], model: string, options?: CompletionOptions, quota?: QuotaObservationContext) {
    await this.check(key, model, options);
    const result = await super.chatCompletion(key, messages, model, options, quota);
    if (result.model !== model) throw new SixtyDbError('Unexpected 60db chat model', 502);
    return result;
  }

  override async *streamChatCompletion(key: string, messages: ChatMessage[], model: string, options?: CompletionOptions, quota?: QuotaObservationContext) {
    await this.check(key, model, options);
    let finished = false;
    let last: ChatCompletionChunk | undefined;
    for await (const chunk of super.streamChatCompletion(key, messages, model, options, quota)) {
      if ('error' in chunk || (chunk.model && chunk.model !== model)) throw new SixtyDbError('Unexpected 60db stream', 502);
      if (!Array.isArray(chunk.choices)) continue; // timing metadata
      if (chunk.choices.some(c => c.finish_reason != null)) finished = true;
      if (chunk.choices.some(c => c.delta?.content || c.delta?.tool_calls?.length)) last = chunk;
      yield chunk;
    }
    if (!last) throw new SixtyDbError('Empty 60db stream', 502);
    // Vyas can end with timing metadata and [DONE] only. The shared SSE
    // reader throws on truncated EOF, so only a clean end can reach here.
    if (!finished) yield {
      id: last.id, created: last.created, model, object: 'chat.completion.chunk' as const,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    };
  }
}
