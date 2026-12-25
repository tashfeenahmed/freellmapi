import type { ChatMessage } from '@freellmapi/shared/types.js';
import { contentToString } from '../lib/content.js';
import type { QuotaObservationContext } from '../services/provider-quota.js';
import { providerHttpError, type CompletionOptions, type ProviderFetchOptions } from './base.js';
import { OpenAICompatProvider } from './openai-compat.js';

const origin = 'https://api.numes.ai/api/v1';
const invalid = (message: string, status = 502) => Object.assign(new Error(message), { status });

// The unqualified name selects paid supply. Never infer or strip the suffix,
// and reject compound routing directives even on custom/imported rows.
function requireFree(model: string) {
  if (!/^[\w-]+\/[\w.-]+:free$/.test(model)) throw invalid('Numes requires an explicit :free model', 400);
}

function checkResponse(requested: string, actual: unknown, usage: unknown) {
  if (actual !== requested) throw invalid('Numes returned an unexpected model');
  const bill = usage as { cost?: unknown; total_cost?: unknown } | undefined;
  if ([bill?.cost, bill?.total_cost].some(v => v != null && Number(v) !== 0)) {
    throw invalid('Numes reported a nonzero or invalid cost for a free route');
  }
}

export class NumesProvider extends OpenAICompatProvider {
  constructor() {
    super({ platform: 'numes', name: 'Numes', baseUrl: origin, validateUrl: origin + '/key' });
  }

  protected override async fetchWithTimeout(url: string, init: RequestInit, timeoutMs?: number, options?: ProviderFetchOptions) {
    const res = await super.fetchWithTimeout(url, { ...init, redirect: 'error' }, timeoutMs, options);
    if (!res.ok && init.method === 'POST') {
      await res.body?.cancel();
      throw providerHttpError(res, 'Numes declined the free request (' + res.status + ')');
    }
    return res;
  }

  override async chatCompletion(key: string, messages: ChatMessage[], model: string, options?: CompletionOptions, quota?: QuotaObservationContext) {
    requireFree(model);
    const result = await super.chatCompletion(key, messages, model, options, quota);
    checkResponse(model, result.model, result.usage);
    if (!result.choices?.some(c => contentToString(c.message?.content).trim() || c.message?.tool_calls?.length)) {
      throw invalid('Empty Numes completion');
    }
    return result;
  }

  override async *streamChatCompletion(key: string, messages: ChatMessage[], model: string, options?: CompletionOptions, quota?: QuotaObservationContext) {
    requireFree(model);
    let finished = false;
    for await (const chunk of super.streamChatCompletion(key, messages, model, options, quota)) {
      if ('error' in chunk || !Array.isArray(chunk.choices)) throw invalid('Invalid Numes stream');
      // Usage-only events may omit the ID, but never trust unidentified content.
      checkResponse(model, chunk.choices.length ? chunk.model : chunk.model ?? model, chunk.usage);
      if (chunk.choices.some(c => c.finish_reason != null)) finished = true;
      yield chunk;
    }
    if (!finished) throw invalid('Incomplete Numes stream');
  }
}
