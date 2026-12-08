import { describe, expect, it } from 'vitest';
import {
  WRAPPED_GENRE_NAMES,
  WRAPPED_GENRE_THRESHOLDS,
} from '../../lib/wrapped-config.js';
import { classifyWrappedGenre } from '../../lib/wrapped-genre.js';

describe('classifyWrappedGenre', () => {
  it('returns "Fresh Start" when there is no data', () => {
    const genre = classifyWrappedGenre({
      totalRequests: 0,
      rawTotalRequests: 0,
      topProvider: null,
      topModel: null,
      providerCount: 0,
      tokens: { input: 0, output: 0 },
    });
    expect(genre.title).toBe(WRAPPED_GENRE_NAMES.freshStart);
    expect(genre.reason.length).toBeGreaterThan(0);
  });

  it('matches Provider Loyalist at >= 0.70 and falls through at 0.69', () => {
    const atBoundary = classifyWrappedGenre({
      totalRequests: 100,
      rawTotalRequests: 100,
      topProvider: { name: 'groq', requests: 70 },
      topModel: { name: 'llama-3.3-70b', requests: 70 },
      providerCount: 1,
      tokens: { input: 10, output: 100 },
    });
    expect(atBoundary.title).toBe(WRAPPED_GENRE_NAMES.providerLoyalist);
    expect(atBoundary.reason).toContain('70%');

    const belowBoundary = classifyWrappedGenre({
      totalRequests: 100,
      rawTotalRequests: 100,
      topProvider: { name: 'groq', requests: 69 },
      topModel: { name: 'llama-3.3-70b', requests: 50 },
      providerCount: 3,
      tokens: { input: 200, output: 100 },
    });
    expect(belowBoundary.title).toBe(WRAPPED_GENRE_NAMES.balancedRouter);
  });

  it('matches One-Model Devotee at >= 0.60 and falls through at 0.59', () => {
    const atBoundary = classifyWrappedGenre({
      totalRequests: 100,
      rawTotalRequests: 100,
      topProvider: { name: 'groq', requests: 50 },
      topModel: { name: 'llama-3.3-70b', requests: 60 },
      providerCount: 6,
      tokens: { input: 10, output: 100 },
    });
    expect(atBoundary.title).toBe(WRAPPED_GENRE_NAMES.oneModelDevotee);
    expect(atBoundary.reason).toContain('60%');

    const belowBoundary = classifyWrappedGenre({
      totalRequests: 100,
      rawTotalRequests: 100,
      topProvider: { name: 'groq', requests: 50 },
      topModel: { name: 'llama-3.3-70b', requests: 59 },
      providerCount: 4,
      tokens: { input: 200, output: 100 },
    });
    expect(belowBoundary.title).toBe(WRAPPED_GENRE_NAMES.balancedRouter);
  });

  it('matches Free-Tier Explorer at >= 5 providers and falls through at 4', () => {
    const atBoundary = classifyWrappedGenre({
      totalRequests: 10,
      rawTotalRequests: 10,
      topProvider: { name: 'groq', requests: 3 },
      topModel: { name: 'm1', requests: 3 },
      providerCount: WRAPPED_GENRE_THRESHOLDS.explorerMinProviders,
      tokens: { input: 10, output: 100 },
    });
    expect(atBoundary.title).toBe(WRAPPED_GENRE_NAMES.freeTierExplorer);

    const belowBoundary = classifyWrappedGenre({
      totalRequests: 10,
      rawTotalRequests: 10,
      topProvider: { name: 'groq', requests: 3 },
      topModel: { name: 'm1', requests: 3 },
      providerCount: WRAPPED_GENRE_THRESHOLDS.explorerMinProviders - 1,
      tokens: { input: 200, output: 100 },
    });
    expect(belowBoundary.title).toBe(WRAPPED_GENRE_NAMES.balancedRouter);
  });

  it('matches Prolific Generator when output > input and falls through when output === input', () => {
    const above = classifyWrappedGenre({
      totalRequests: 10,
      rawTotalRequests: 10,
      topProvider: { name: 'groq', requests: 4 },
      topModel: { name: 'm1', requests: 4 },
      providerCount: 3,
      tokens: { input: 100, output: 101 },
    });
    expect(above.title).toBe(WRAPPED_GENRE_NAMES.prolificGenerator);

    const equal = classifyWrappedGenre({
      totalRequests: 10,
      rawTotalRequests: 10,
      topProvider: { name: 'groq', requests: 4 },
      topModel: { name: 'm1', requests: 4 },
      providerCount: 3,
      tokens: { input: 100, output: 100 },
    });
    expect(equal.title).toBe(WRAPPED_GENRE_NAMES.balancedRouter);
  });

  it('matches Context Devourer at input >= 5 * output (with input > 0) and falls through below or at 0', () => {
    const atBoundary = classifyWrappedGenre({
      totalRequests: 10,
      rawTotalRequests: 10,
      topProvider: { name: 'groq', requests: 4 },
      topModel: { name: 'm1', requests: 4 },
      providerCount: 3,
      tokens: { input: 100 * WRAPPED_GENRE_THRESHOLDS.contextDevourerRatio, output: 100 },
    });
    expect(atBoundary.title).toBe(WRAPPED_GENRE_NAMES.contextDevourer);

    const belowBoundary = classifyWrappedGenre({
      totalRequests: 10,
      rawTotalRequests: 10,
      topProvider: { name: 'groq', requests: 4 },
      topModel: { name: 'm1', requests: 4 },
      providerCount: 3,
      tokens: { input: 499, output: 100 },
    });
    expect(belowBoundary.title).toBe(WRAPPED_GENRE_NAMES.balancedRouter);

    const zeroTokens = classifyWrappedGenre({
      totalRequests: 10,
      rawTotalRequests: 10,
      topProvider: { name: 'groq', requests: 4 },
      topModel: { name: 'm1', requests: 4 },
      providerCount: 3,
      tokens: { input: 0, output: 0 },
    });
    expect(zeroTokens.title).toBe(WRAPPED_GENRE_NAMES.balancedRouter);
  });
});
