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

  it('qwen-vl-max stays a vision chat model', () => {
    const model = one('qwen-vl-max');
    expect(model.kind).toBeUndefined();
    expect(model.vision).toBe(true);
  });
});
