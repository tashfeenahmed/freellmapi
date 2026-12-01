import type { ChatCompletionChunk, ChatCompletionResponse } from '@freellmapi/shared/types.js';
import { BaseProvider, providerHttpError, type KeyValidationResult } from './base.js';

export const APIFY_ORIGIN = 'https://api.apify.com';

/** Video and images only. Never start a paid-per-event Actor to validate a token. */
export class ApifyProvider extends BaseProvider {
  readonly platform = 'apify' as const;
  readonly name = 'Apify';
  readonly supportsChat = false;

  async validateKey(token: string): Promise<KeyValidationResult> {
    const res = await this.fetchWithTimeout(APIFY_ORIGIN + '/v2/users/me/limits', {
      headers: { Authorization: 'Bearer ' + token }, redirect: 'error',
    });
    await res.body?.cancel();
    if (res.ok) return true;
    if (res.status === 401) return { valid: false, error: 'Invalid Apify credential' };
    throw providerHttpError(res, 'Apify credential check unavailable');
  }

  async chatCompletion(): Promise<ChatCompletionResponse> { throw new Error('Apify serves video and images only'); }
  // eslint-disable-next-line require-yield
  async *streamChatCompletion(): AsyncGenerator<ChatCompletionChunk> { throw new Error('Apify serves video and images only'); }
}
