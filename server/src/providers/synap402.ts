import type { ChatCompletionChunk, ChatCompletionResponse, ChatMessage } from '@freellmapi/shared/types.js';
import type { CompletionOptions } from './base.js';
import { providerRequestError } from './base.js';
import type { QuotaObservationContext } from '../services/provider-quota.js';
import { OpenAICompatProvider } from './openai-compat.js';

export const SYNAP402_BASE_URL = 'https://synap402.com/v1';
export const SYNAP402_FREE_MODEL = 'qwen3-coder-30b';

function checkRequest(key: string, model: string): void {
  if (!key.trim() || key === 'no-key') throw Object.assign(new Error('Synap402 API key is required'), { status: 401 });
  if (model !== SYNAP402_FREE_MODEL) {
    throw providerRequestError('Synap402 free tier supports only qwen3-coder-30b', 'model');
  }
}

function checkIdentity(returned: unknown): void {
  if (returned !== SYNAP402_FREE_MODEL) {
    throw Object.assign(new Error('Synap402 returned a different or missing model identity'), { status: 502 });
  }
}

/**
 * Synap402 (synap402.com) — bearer-authenticated, OpenAI-compatible gateway.
 * Its public `/v1/models` mixes paid routes with the one free route, so chat is
 * pinned to `qwen3-coder-30b` rather than trusting the caller or an upstream
 * substitution. The free allowance is account-wide: 100,000 tokens / 50
 * requests on day one, then 30,000 tokens / 25 requests per UTC day, with
 * 10 requests/minute per key and 4,096 output tokens per request. One
 * allowance per Google/email account and network address, plus a fleet-wide
 * free-capacity ceiling; exhausted requests answer with the limit instead of
 * a silent reroute. The free route runs only on Linkrra-operated GPUs. No model
 * rows are seeded; the signed catalog decides visibility. Source:
 * https://synap402.com/free (issue #2488).
 */
export class Synap402Provider extends OpenAICompatProvider {
  constructor() {
    super({
      platform: 'synap402',
      name: 'Synap402',
      baseUrl: SYNAP402_BASE_URL,
      // /v1/models is public (200 with no key), so it cannot validate a key.
      // /v1/usage requires the Bearer key: 401 for missing/bad credentials.
      validateUrl: `${SYNAP402_BASE_URL}/usage`,
    });
  }

  override async chatCompletion(
    apiKey: string, messages: ChatMessage[], modelId: string,
    options?: CompletionOptions, quotaContext?: QuotaObservationContext,
  ): Promise<ChatCompletionResponse> {
    checkRequest(apiKey, modelId);
    const response = await super.chatCompletion(apiKey, messages, modelId, options, quotaContext);
    checkIdentity(response.model);
    return response;
  }

  override async *streamChatCompletion(
    apiKey: string, messages: ChatMessage[], modelId: string,
    options?: CompletionOptions, quotaContext?: QuotaObservationContext,
  ): AsyncGenerator<ChatCompletionChunk> {
    checkRequest(apiKey, modelId);
    let identified = false;
    for await (const chunk of super.streamChatCompletion(apiKey, messages, modelId, options, quotaContext)) {
      if (chunk.model || chunk.choices?.length || !identified) {
        checkIdentity(chunk.model);
        identified = true;
      }
      yield chunk;
    }
    if (!identified) checkIdentity(undefined);
  }
}
