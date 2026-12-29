import { describe, it, expect } from 'vitest';

import { classifyModelId, parseModelCatalog } from '../../services/model-discovery.js';

// Two defects seen in the 2026-12-13 patrol log:
//  1. `Qwen/Qwen3-VL-Embedding-8B` was registered as a chat model because the
//     VL token set vision=true and the vision verdict suppressed the family
//     kind. Every request routed to it could only 400.
//  2. Image/video families named only by brand (seedream, kling, seedance) had
//     no marker at all and fell through to the chat default.
// A vision verdict must keep winning for chat models that see (llava, qwen-vl);
// it must not outrank a media endpoint that merely carries a VL token.

describe('classifyModelId — media families that also read as VL', () => {
  it('keeps an embedding model carrying a VL token off the chat chain', () => {
    expect(classifyModelId('Qwen/Qwen3-VL-Embedding-8B')).toBe('embedding');
  });

  it('reads ASR/TTS glued to a brand token as transcription/audio', () => {
    expect(classifyModelId('XingChenASR-V3.2')).toBe('transcription');
    expect(classifyModelId('IndexTTS2')).toBe('audio');
  });

  it('reads named video families as video', () => {
    expect(classifyModelId('kling-3.0-turbo')).toBe('video');
    expect(classifyModelId('dreamina-seedance-2.0')).toBe('video');
  });

  it('reads named image families as image', () => {
    expect(classifyModelId('seedream-4.5')).toBe('image');
    expect(classifyModelId('gpt-5-image-mini')).toBe('image');
  });

  it('lets a modality word beat a brand, and a video word beat an image word', () => {
    // Real ids from live rosters.
    expect(classifyModelId('minimax-h3-max-image-to-video')).toBe('video');
    expect(classifyModelId('tomdacatto/kling-image-3')).toBe('image');
    // Luma ships image (Photon) and video (Ray) models: the brand alone is no verdict.
    expect(classifyModelId('vendouple/luma-photon-1')).toBeUndefined();
  });

  it.each([
    ['google/embeddinggemma-300m', 'embedding'], ['intfloat/multilingual-e5-large', 'embedding'],
    ['thenlper/gte-base', 'embedding'], ['sentence-transformers/all-MiniLM-L6-v2', 'embedding'],
    ['sentence-transformers/multi-qa-mpnet-base-dot-v1', 'embedding'], ['sentence-transformers/clip-ViT-B-32', 'embedding'],
    ['shibing624/text2vec-base-chinese', 'embedding'], ['hexgrad/Kokoro-82M', 'audio'],
    ['ResembleAI/chatterbox-turbo', 'audio'], ['sesame/csm-1b', 'audio'], ['bosonai/HiggsAudioV2.5', 'audio'],
    ['Lightricks/LTX-2-Pro', 'video'], ['Bria/remove_background', 'image'], ['google/nano-banana-pro', 'image'],
  ])('reads %s as %s', (id, kind) => {
    expect(classifyModelId(id)).toBe(kind);
  });

  it.each(['google/gemma-3-27b-it', 'openai/gpt-oss-120b', 'zai-org/GLM-5.3', 'Qwen/Qwen3-235B', 'google/gemini-3.7-flash', 'eclipse-7b'])(
    'leaves the chat model %s on chat', id => {
      expect(classifyModelId(id)).toBeUndefined();
    });

  it('leaves vision chat models unclassified so chat stays the default', () => {
    expect(classifyModelId('qwen-vl-max')).toBeUndefined();
    expect(classifyModelId('llava-v1.6-34b')).toBeUndefined();
  });
});

describe('parseModelCatalog — vision no longer suppresses a family kind', () => {
  const one = (id: string) =>
    parseModelCatalog({ object: 'list', data: [{ id, object: 'model', owned_by: 'relay' }] })[0];

  it('Qwen3-VL-Embedding is embedding and still reports vision', () => {
    const model = one('Qwen/Qwen3-VL-Embedding-8B');
    expect(model.kind).toBe('embedding');
    expect(model.vision).toBe(true);
  });

  it('a VL embedding id with no "embedding" word is embedding too', () => {
    const model = one('nvidia/llama-nemotron-embed-vl-1b-v2');
    expect(model.kind).toBe('embedding');
    expect(model.vision).toBe(true);
  });

  it('a vision chat model that watches video stays chat', () => {
    const model = one('llava-hf/LLaVA-NeXT-Video-7B-hf');
    expect(model.kind).toBeUndefined();
    expect(model.vision).toBe(true);
  });

  it('an image-output model with vision metadata stays chat (OpenRouter gemini-*-image)', () => {
    const [model] = parseModelCatalog({ data: [{
      id: 'google/gemini-2.5-flash-image',
      architecture: { modality: 'text+image->text+image', input_modalities: ['image', 'text'], output_modalities: ['image', 'text'] },
    }] });
    expect(model.vision).toBe(true);
    expect(model.kind).toBeUndefined();
  });

  it('qwen-vl-max stays a vision chat model', () => {
    const model = one('qwen-vl-max');
    expect(model.kind).toBeUndefined();
    expect(model.vision).toBe(true);
  });
});
