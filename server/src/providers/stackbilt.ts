import type { ChatCompletionResponse, ChatCompletionChunk } from '@freellmapi/shared/types.js';
import { BaseProvider } from './base.js';

export class StackbiltProvider extends BaseProvider {
  readonly platform = 'stackbilt';
  readonly name = 'Stackbilt img-forge';
  override keyless = true;
  readonly supportsChat = false;
  async validateKey(key: string) { return key === 'no-key'; }
  async chatCompletion(): Promise<ChatCompletionResponse> { throw new Error('Stackbilt only supports images'); }
  // eslint-disable-next-line require-yield
  async *streamChatCompletion(): AsyncGenerator<ChatCompletionChunk> { throw new Error('Stackbilt only supports images'); }
}
