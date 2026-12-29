import type { ChatCompletionChunk, ChatCompletionResponse } from '@freellmapi/shared/types.js';
import { BaseProvider, type KeyValidationResult } from './base.js';

export function cloudinaryCredentials(value: string) {
  // Parse only the standard CLOUDINARY_URL form. Never use a pasted host as a URL.
  const parts = /^cloudinary:\/\/([0-9]{1,64}):([a-zA-Z0-9_~-]{1,256})@([a-zA-Z0-9_-]{1,128})$/.exec(value);
  return parts ? { basic: Buffer.from(parts[1] + ':' + parts[2]).toString('base64'), cloud: parts[3]! } : null;
}

export function nyckelCredentials(value: string) {
  const parts = /^([a-zA-Z0-9_-]{1,128}):([a-zA-Z0-9_~-]{1,256}):(?:function_)?([a-z0-9]{1,64})$/.exec(value);
  return parts ? { client_id: parts[1]!, client_secret: parts[2]!, functionId: parts[3]! } : null;
}

export function specialistKeyError(platform: string, value: string) {
  if (platform === 'apiverve' && !/^apv_[a-zA-Z0-9_-]{16,128}$/.test(value)) return 'Expected an APIVerve apv_ API key';
  if (platform === 'cloudinary' && !cloudinaryCredentials(value)) return 'Expected cloudinary://API_KEY:API_SECRET@CLOUD_NAME';
  if (platform === 'toshiv' && !/^tsk_[A-Za-z0-9_-]{20,128}$/.test(value)) return 'Expected a Toshiv tsk_ API key';
  if (platform === 'replicavox' && !/^sk_[A-Za-z0-9_-]{16,160}$/.test(value)) return 'Expected a personal Replicavox sk_ API key';
  if (platform === 'nyckel' && !nyckelCredentials(value)) return 'Expected clientId:clientSecret:sentimentFunctionId';
  return null;
}

export class SpecialistProvider extends BaseProvider {
  constructor(readonly platform: 'cloudinary' | 'nyckel' | 'replicavox' | 'toshiv' | 'apiverve', readonly name: string) { super(); }
  readonly supportsChat = false;
  override get supportsKeyValidation(): boolean { return false; }

  async validateKey(): Promise<KeyValidationResult> {
    throw new Error('Credentials are checked on the first specialist request');
  }

  async chatCompletion(): Promise<ChatCompletionResponse> {
    throw Object.assign(new Error(this.name + ' does not support chat'), { status: 400 });
  }

  // eslint-disable-next-line require-yield
  async *streamChatCompletion(): AsyncGenerator<ChatCompletionChunk> {
    throw Object.assign(new Error(this.name + ' does not support chat'), { status: 400 });
  }
}
