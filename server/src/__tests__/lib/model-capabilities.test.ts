import { describe, it, expect } from 'vitest';
import {
  DOCUMENTED_CAPABILITY_FAMILIES,
  documentedCapabilities,
  modelIdentity,
  resolveCapabilityFlag,
  resolveCatalogCapabilities,
} from '../../lib/model-capabilities.js';

// #2260: the table that fills a capability flag the catalog left unset.

describe('modelIdentity', () => {
  it('drops routing prefixes and variant suffixes only', () => {
    expect(modelIdentity('anthropic/claude-haiku-4.5')).toBe('claude-haiku-4.5');
    expect(modelIdentity('@cf/meta/llama-4-scout-17b-16e-instruct')).toBe('llama-4-scout-17b-16e-instruct');
    expect(modelIdentity('qwen/qwen3.6-27b:free')).toBe('qwen3.6-27b');
    expect(modelIdentity('deepseek-v3.2:fp4')).toBe('deepseek-v3.2');
    expect(modelIdentity('gemma-4-31b-it-free')).toBe('gemma-4-31b-it');
    expect(modelIdentity('Qwen/Qwen3.5-397B-A17B')).toBe('qwen3.5-397b-a17b');
  });

  it('does not turn dashes into dots', () => {
    expect(modelIdentity('qwen3-5-9b')).toBe('qwen3-5-9b');
    expect(documentedCapabilities('qwen3-5-9b')).toEqual({ vision: false, tools: false });
  });
});

describe('documentedCapabilities', () => {
  const cases: Array<[string, boolean, boolean]> = [
    // [model id as a platform lists it, vision, tools]
    ['anthropic/claude-haiku-4.5', true, true],
    ['claude-sonnet-4-20250514', true, true],
    ['claude-opus-5-5', true, true],
    ['gpt-4o-2024-11-20', true, true],
    ['gpt-4o-mini', true, true],
    ['openai/gpt-4.1-nano', true, true],
    ['gpt-5-mini', true, true],
    ['gpt-5.4-nano', true, true],
    ['openai/gpt-oss-120b:free', false, true],
    ['free/gemini-2.5-flash', true, true],
    ['gemini-3.1-flash-lite-preview', true, true],
    ['gemini-flash-latest', true, true],
    ['gemini-4-hydrogen', true, false],
    ['google/gemma-4-26b-a4b-it:free', true, true],
    ['gemma-3-27b-it', true, false],
    ['@cf/meta/llama-4-scout-17b-16e-instruct', true, true],
    ['meta/llama-4-maverick-17b-128e-instruct', true, true],
    ['meta-llama/llama-3.3-70b-instruct:free', false, true],
    ['ministral-14b-latest', true, true],
    ['ministral-3b-2512', true, true],
    ['mistral-medium-latest', true, true],
    ['codestral-2508', false, true],
    ['open-mistral-nemo', false, true],
    ['qwen/qwen3.6-27b:free', true, true],
    ['Qwen3.5-397B-A17B', true, true],
    ['qwen3-vl-235b-a22b-instruct', true, true],
    ['Qwen2.5-VL-72B-Instruct', true, false],
    ['qwen/qwen3-235b-a22b-2507', false, false],
    ['qwen3-235b-a22b-instruct-2507', false, true],
    ['qwen3-coder-480b-a35b-instruct', false, true],
    ['deepseek-v3.2', false, true],
    ['deepseek/deepseek-v4-pro', false, true],
    ['z-ai/glm-4.5-air:free', false, true],
    ['glm-4.6v-flash', true, true],
    ['moonshotai/kimi-k2.6', true, true],
    ['command-a-03-2025', false, true],
  ];
  it.each(cases)('%s -> vision %s, tools %s', (id, vision, tools) => {
    expect(documentedCapabilities(id)).toEqual({ vision, tools });
  });

  it('knows nothing about fine-tunes, image/tts variants or unknown models', () => {
    for (const id of [
      'gemma-4-31b-novelist',
      'qwen3.8-27b-swift',
      'gemini-3.1-flash-image',
      'gemini-3.8-flash-tts',
      'gemini-robotics-er-2-preview',
      'gpt-5-chat-latest',
      'gpt-6-luna',
      'gemma-3-1b-it',
      'claude-3-haiku-20240307',
      'llama-3.2-3b-instruct',
      'community/someone/gpt-5.4-nano',
      'some-new-model',
    ]) {
      expect(documentedCapabilities(id), id).toEqual({ vision: false, tools: false });
    }
  });

  it('cites a vendor source for every family', () => {
    for (const family of DOCUMENTED_CAPABILITY_FAMILIES) {
      expect(family.source).toMatch(/^https:\/\//);
      expect(family.vision || family.tools).toBe(true);
      expect(family.pattern.source.startsWith('^') && family.pattern.source.endsWith('$')).toBe(true);
    }
  });
});

describe('resolveCapabilityFlag', () => {
  it('keeps an explicit catalog value, documented or not', () => {
    expect(resolveCapabilityFlag(true, false)).toBe(1);
    expect(resolveCapabilityFlag(false, true)).toBe(0); // relay strips it: stays off
  });

  it('fills an unset flag from the documented value', () => {
    expect(resolveCapabilityFlag(undefined, true)).toBe(1);
    expect(resolveCapabilityFlag(null, true)).toBe(1);
    expect(resolveCapabilityFlag(undefined, false)).toBe(0);
    expect(resolveCapabilityFlag(null, false)).toBe(0);
  });

  it('resolves both flags of a row independently', () => {
    expect(resolveCatalogCapabilities({ modelId: 'gpt-4o-mini', supportsVision: null, supportsTools: false }))
      .toEqual({ supportsVision: 1, supportsTools: 0 });
    expect(resolveCatalogCapabilities({ modelId: 'deepseek-v3.2' }))
      .toEqual({ supportsVision: 0, supportsTools: 1 });
  });
});
