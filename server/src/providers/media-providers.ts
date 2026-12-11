import type { ChatCompletionChunk, ChatCompletionResponse } from '@freellmapi/shared/types.js';
import { BaseProvider, type KeyValidationResult } from './base.js';

type MediaPlatform =
  | 'elevenlabs' | 'fish' | 'unrealspeech' | 'smallestai' | 'camb'
  | 'deepgram' | 'gladia' | 'assemblyai' | 'speechmatics' | 'revai'
  | 'pinecone' | 'jina'
  | 'ocrspace' | 'datalab' | 'llamaparse' | 'veryfi'
  | 'retell' | 'replicate';

// #2234: dedicated media platforms (TTS/STT/embeddings/OCR/vision/multimodal)
// whose key is established only by the first real request of the kind — none
// documents a no-cost credential probe that does not generate billable work.
// Registration-only: model rows live in the signed catalog, not here.
class MediaOnlyProvider extends BaseProvider {
  readonly supportsChat = false;
  constructor(readonly platform: MediaPlatform, readonly name: string, private readonly medium: string) {
    super();
  }
  override get supportsKeyValidation(): boolean { return false; }
  async validateKey(): Promise<KeyValidationResult> {
    throw new Error(`${this.name} key validity is established by the first ${this.medium} request`);
  }
  async chatCompletion(): Promise<ChatCompletionResponse> {
    throw Object.assign(new Error(`${this.name} supports ${this.medium}, not chat completions`), { status: 400 });
  }
  // eslint-disable-next-line require-yield
  async *streamChatCompletion(): AsyncGenerator<ChatCompletionChunk> {
    throw Object.assign(new Error(`${this.name} supports ${this.medium}, not chat completions`), { status: 400 });
  }
}

export class ElevenLabsProvider extends MediaOnlyProvider {
  constructor() { super('elevenlabs', 'ElevenLabs', 'speech'); }
}
export class FishProvider extends MediaOnlyProvider {
  constructor() { super('fish', 'Fish Audio', 'speech'); }
}
export class UnrealSpeechProvider extends MediaOnlyProvider {
  constructor() { super('unrealspeech', 'Unreal Speech', 'speech'); }
}
export class SmallestAiProvider extends MediaOnlyProvider {
  constructor() { super('smallestai', 'Smallest AI', 'speech'); }
}
export class CambAiProvider extends MediaOnlyProvider {
  constructor() { super('camb', 'Camb.ai', 'speech'); }
}
export class GladiaProvider extends MediaOnlyProvider {
  constructor() { super('gladia', 'Gladia', 'transcription'); }
}
export class AssemblyAiProvider extends MediaOnlyProvider {
  constructor() { super('assemblyai', 'AssemblyAI', 'transcription'); }
}
export class SpeechmaticsProvider extends MediaOnlyProvider {
  constructor() { super('speechmatics', 'Speechmatics', 'transcription'); }
}
export class RevAiProvider extends MediaOnlyProvider {
  constructor() { super('revai', 'Rev AI', 'transcription'); }
}
export class PineconeProvider extends MediaOnlyProvider {
  constructor() { super('pinecone', 'Pinecone', 'embedding'); }
}
export class JinaProvider extends MediaOnlyProvider {
  constructor() { super('jina', 'Jina AI', 'embedding'); }
}
export class OcrSpaceProvider extends MediaOnlyProvider {
  constructor() { super('ocrspace', 'OCR.space', 'OCR'); }
}
export class DatalabProvider extends MediaOnlyProvider {
  constructor() { super('datalab', 'Datalab', 'OCR'); }
}
export class LlamaParseProvider extends MediaOnlyProvider {
  constructor() { super('llamaparse', 'LlamaParse', 'document extraction'); }
}
export class VeryfiProvider extends MediaOnlyProvider {
  constructor() { super('veryfi', 'Veryfi', 'document extraction'); }
}
export class RetellProvider extends MediaOnlyProvider {
  constructor() { super('retell', 'Retell AI', 'vision'); }
}
export class ReplicateProvider extends MediaOnlyProvider {
  constructor() { super('replicate', 'Replicate', 'multimodal'); }
}

// #2234: Deepgram caveat from the issue — audio must be sent as raw linear16
// PCM, NOT a wav container. The transcription service builds requests that way.
export class DeepgramProvider extends MediaOnlyProvider {
  constructor() { super('deepgram', 'Deepgram', 'transcription'); }
}
