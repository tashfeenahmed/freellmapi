import type { ChatCompletionChunk, ChatCompletionResponse } from '@freellmapi/shared/types.js';
import { BaseProvider, type KeyValidationResult } from './base.js';

export class SttAiProvider extends BaseProvider {
  readonly platform = 'sttai' as const;
  readonly name = 'STT.ai';
  override keyless = true;
  readonly supportsChat = false;
  override get supportsKeyValidation(): boolean { return false; }

  async validateKey(): Promise<KeyValidationResult> {
    throw new Error('SttAi has no documented non-generating credential probe; validity is established by the first speech request');
  }

  async chatCompletion(): Promise<ChatCompletionResponse> {
    throw Object.assign(new Error('SttAi supports file transcription, not chat'), { status: 400 });
  }

  // eslint-disable-next-line require-yield
  async *streamChatCompletion(): AsyncGenerator<ChatCompletionChunk> {
    throw Object.assign(new Error('SttAi supports file transcription, not chat'), { status: 400 });
  }
}
