import { afterEach, describe, expect, it } from 'vitest';
import {
  INTELLIGENCE_INDEX_SCORES,
  estimateIntelligenceFromTier,
  intelligenceIndexScore,
  lookupIntelligenceIndex,
  resetLiveArtificialAnalysisScores,
  resolveIntelligenceRating,
  setLiveArtificialAnalysisScores,
} from '../../services/intelligence-index.js';

describe('intelligence-index (Artificial Analysis API + seed + tier estimate)', () => {
  afterEach(() => {
    resetLiveArtificialAnalysisScores();
  });

  it('returns verified published scores for exact and prefixed model ids', () => {
    expect(lookupIntelligenceIndex('gemini-3.8-flash')).toBe(56);
    expect(lookupIntelligenceIndex('google/gemini-3.7-flash')).toBe(55);
    expect(lookupIntelligenceIndex('gemini-3-flash-preview')).toBe(71);
    expect(lookupIntelligenceIndex('gemini-4-hydrogen')).toBe(51);
    expect(lookupIntelligenceIndex('nvidia/nemotron-3.5-lightning:free')).toBe(24);
    expect(lookupIntelligenceIndex('nemotron-3-5-lightning:free')).toBe(24);
    expect(lookupIntelligenceIndex('nemotron-3.5-lightning-30b-a3b')).toBe(24);
    expect(lookupIntelligenceIndex('nvidia/nemotron-3.5-super-vl-free')).toBe(26);
    expect(lookupIntelligenceIndex('nvidia/nemotron-3-ultra-550b-a55b:free')).toBe(48);
    expect(lookupIntelligenceIndex('gemma-4-31b-it')).toBe(39);
    expect(lookupIntelligenceIndex('google/gemma-4-26b-a4b-it:free')).toBe(31);
    expect(lookupIntelligenceIndex('openai/gpt-oss-120b')).toBe(24);
    expect(lookupIntelligenceIndex('deepseek-ai/DeepSeek-V4-Pro')).toBe(39);
    expect(lookupIntelligenceIndex('deepseek/deepseek-v4-flash:free')).toBe(36);
    expect(lookupIntelligenceIndex('z-ai/glm-5.3')).toBe(45);
    expect(lookupIntelligenceIndex('qwen4-max')).toBe(39);
    expect(lookupIntelligenceIndex('minimax-m2.7')).toBe(50);
    expect(lookupIntelligenceIndex('kimi-k2.6')).toBe(54);
    expect(lookupIntelligenceIndex('@cf/meta/llama-3.3-70b-instruct-fp8-fast')).toBe(7.9);
    expect(lookupIntelligenceIndex('openai/gpt-oss-20b:fp8')).toBe(9);
  });

  it('prefers live Artificial Analysis API scores over seed values', () => {
    expect(resolveIntelligenceRating('gemini-3.8-flash', 'Large')).toEqual({ score: 56, source: 'seed' });
    setLiveArtificialAnalysisScores({ 'google/gemini-3.8-flash': 61.5, 'new-model-x': 44 });
    expect(resolveIntelligenceRating('gemini-3.8-flash', 'Large')).toEqual({ score: 61.5, source: 'api' });
    expect(resolveIntelligenceRating('new-model-x', 'Small')).toEqual({ score: 44, source: 'api' });
  });

  it('provides clearly tagged tier estimates for unrated models while lookup stays null', () => {
    expect(lookupIntelligenceIndex('koboldcpp/LFM-3-Coder-Claude-Distill.Q8_0.gguf')).toBeNull();
    expect(estimateIntelligenceFromTier('Frontier')).toBe(45);
    expect(estimateIntelligenceFromTier('Large')).toBe(32);
    expect(estimateIntelligenceFromTier('Medium')).toBe(22);
    expect(estimateIntelligenceFromTier('Small')).toBe(12);
    expect(estimateIntelligenceFromTier('Gateway')).toBe(15);

    expect(resolveIntelligenceRating('some-unknown-model-xyz', 'Large')).toEqual({
      score: 32,
      source: 'estimated',
    });
    expect(intelligenceIndexScore('some-unknown-model-xyz', 'Large')).toBeCloseTo(0.32, 6);
  });

  it('normalizes rated scores into [0, 1]', () => {
    for (const [id, score] of Object.entries(INTELLIGENCE_INDEX_SCORES)) {
      expect(score).toBeGreaterThanOrEqual(0);
      expect(score).toBeLessThanOrEqual(100);
      expect(intelligenceIndexScore(id)).toBeCloseTo(score / 100, 6);
    }
  });
});
