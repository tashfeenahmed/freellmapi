import { describe, it, expect } from 'vitest';
import { reasoningControlFor } from '../../lib/reasoning-control.js';

// Per-model reasoning capability for the Playground (#2028): positive evidence
// only, so a model the table does not know gets no control and no fields.

describe('reasoningControlFor', () => {
  it('Gemini 2.5 Flash and Flash-Lite can switch thinking off and take an exact budget', () => {
    expect(reasoningControlFor('google', 'gemini-2.5-flash')).toEqual({
      efforts: ['none', 'low', 'medium', 'high'],
      thinkingBudget: { min: 1, max: 24576 },
    });
    expect(reasoningControlFor('google', 'gemini-2.5-flash-lite')).toEqual({
      efforts: ['none', 'low', 'medium', 'high'],
      thinkingBudget: { min: 512, max: 24576 },
    });
  });

  it('Gemini 2.5 Pro cannot switch thinking off, so Off is not offered', () => {
    expect(reasoningControlFor('google', 'gemini-2.5-pro')).toEqual({
      efforts: ['low', 'medium', 'high'],
      thinkingBudget: { min: 128, max: 32768 },
    });
  });

  it('Gemini 3 takes effort tiers only: no Off, no exact budget', () => {
    for (const id of ['gemini-3-flash-preview', 'gemini-3.1-pro-preview', 'gemini-3.5-flash']) {
      expect(reasoningControlFor('google', id)).toEqual({ efforts: ['low', 'medium', 'high'] });
    }
  });

  it('Gemma on the Gemini API gets nothing', () => {
    expect(reasoningControlFor('google', 'gemma-4-31b-it')).toBeUndefined();
  });

  it('gpt-oss on stock OpenAI-compatible platforms: low/medium/high, never Off', () => {
    for (const [platform, id] of [
      ['groq', 'openai/gpt-oss-120b'],
      ['cerebras', 'gpt-oss-120b'],
      ['openrouter', 'openai/gpt-oss-20b:free'],
      ['ollama', 'gpt-oss:120b'],
      ['sail', 'openai/gpt-oss-120b'],
    ]) {
      expect(reasoningControlFor(platform, id), `${platform} ${id}`).toEqual({ efforts: ['low', 'medium', 'high'] });
    }
  });

  it('non-reasoning models on a platform that forwards the knob get nothing', () => {
    expect(reasoningControlFor('groq', 'llama-3.3-70b-versatile')).toBeUndefined();
    expect(reasoningControlFor('groq', 'qwen/qwen3-32b')).toBeUndefined();
    expect(reasoningControlFor('cerebras', 'llama3.1-8b')).toBeUndefined();
  });

  it('a platform whose policy drops reasoning_effort gets nothing, even for gpt-oss', () => {
    expect(reasoningControlFor('cloudflare', '@cf/openai/gpt-oss-120b')).toBeUndefined();
    expect(reasoningControlFor('mistral', 'magistral-medium-latest')).toBeUndefined();
    expect(reasoningControlFor('cohere', 'command-a-reasoning-08-2025')).toBeUndefined();
  });

  it('custom endpoints and unknown platforms get nothing (upstream unknown)', () => {
    expect(reasoningControlFor('custom', 'gpt-oss-20b')).toBeUndefined();
    expect(reasoningControlFor('not-a-platform', 'openai/gpt-oss-120b')).toBeUndefined();
  });
});
