import type { ChatMessage } from '@freellmapi/shared/types.js';
import { contentToString } from '../lib/content.js';
import { providerHttpError, type CompletionOptions, type ProviderFetchOptions } from './base.js';
import { OpenAICompatProvider } from './openai-compat.js';
import type { QuotaObservationContext } from '../services/provider-quota.js';

export const GENMAGIC_BASE_URL = 'https://genmagic.co/api/v1';

const invalid = (message: string, status = 502) => Object.assign(new Error(message), { status });

/**
 * GenMagic serves both permanent `:free` OpenAI-compatible text models (50 req/day, no credit card)
 * and paid multimodal models on the same API key. Fail closed on any non-`:free` model ID so
 * freellmapi can never spend a user's paid credit balance.
 */
function checkFreeModel(model: string) {
  if (!model.trim().endsWith(':free')) {
    throw invalid('Only GenMagic :free models are supported on the free tier', 400);
  }
}

export class GenMagicProvider extends OpenAICompatProvider {
  constructor() {
    super({
      platform: 'genmagic',
      name: 'GenMagic',
      baseUrl: GENMAGIC_BASE_URL,
      validateUrl: GENMAGIC_BASE_URL + '/usage',
      extraHeaders: { 'X-GenMagic-Client': 'freellmapi' },
    });
  }

  protected override async fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs?: number,
    options?: ProviderFetchOptions,
  ) {
    const res = await super.fetchWithTimeout(url, { ...init, redirect: 'error' }, timeoutMs, options);
    if (!res.ok && init.method === 'POST') {
      await res.body?.cancel();
      throw providerHttpError(res, 'GenMagic request failed (' + res.status + ')');
    }
    return res;
  }

  override async chatCompletion(
    key: string,
    messages: ChatMessage[],
    model: string,
    options?: CompletionOptions,
    quota?: QuotaObservationContext,
  ) {
    checkFreeModel(model);
    const result = await super.chatCompletion(key, messages, model, options, quota);
    if (!result.choices?.some(c => contentToString(c.message?.content).trim() || c.message?.tool_calls?.length)) {
      throw invalid('Empty GenMagic completion');
    }
    return result;
  }

  override async *streamChatCompletion(
    key: string,
    messages: ChatMessage[],
    model: string,
    options?: CompletionOptions,
    quota?: QuotaObservationContext,
  ) {
    checkFreeModel(model);
    let finished = false;
    let hasOutput = false;
    for await (const chunk of super.streamChatCompletion(key, messages, model, options, quota)) {
      if ('error' in chunk || !Array.isArray(chunk.choices)) {
        throw invalid('GenMagic returned an error in its stream');
      }
      if (chunk.choices.some(c => c.delta?.content || c.delta?.tool_calls?.length)) hasOutput = true;
      if (chunk.choices.some(c => c.finish_reason != null)) finished = true;
      yield chunk;
    }
    if (!hasOutput || !finished) {
      throw invalid('Incomplete GenMagic stream');
    }
  }
}
