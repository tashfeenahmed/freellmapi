import type { ChatCompletionResponse, ChatCompletionChunk } from '@freellmapi/shared/types.js';
import { BaseProvider, type KeyValidationResult } from './base.js';

/** Separate from HF Inference Providers: these are publisher-operated public Spaces. */
export class HFSpacesProvider extends BaseProvider {
  readonly platform = 'hfspaces' as const;
  readonly name = 'Hugging Face Spaces';
  override keyless = true;
  readonly supportsChat = false;
  async validateKey(key: string): Promise<KeyValidationResult> {
    if (key === 'no-key') return true;
    const r = await this.fetchWithTimeout('https://huggingface.co/api/whoami-v2', {
      headers: { Authorization: 'Bearer ' + key }, redirect: 'error',
    });
    if (r.status === 401 || r.status === 403) { await r.body?.cancel(); return false; }
    if (!r.ok) { await r.body?.cancel(); throw new Error('Hugging Face account check unavailable'); }
    const user = await r.json() as { type?: string; isPro?: boolean };
    return user.type === 'user' && user.isPro === false ? true : { valid: false, error: 'Use a free individual account or anonymous access' };
  }
  async chatCompletion(): Promise<ChatCompletionResponse> { throw new Error('Spaces supports image and video generation only'); }
  // eslint-disable-next-line require-yield
  async *streamChatCompletion(): AsyncGenerator<ChatCompletionChunk> { throw new Error('Spaces supports image and video generation only'); }
}
