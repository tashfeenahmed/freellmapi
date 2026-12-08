import { describe, expect, it } from 'vitest';
import {
  classifyWrappedGenre,
  CONTEXT_DEVOURER_RATIO,
  EXPLORER_MIN_PROVIDERS,
  ONE_MODEL_DEVOTEE_SHARE,
  PROVIDER_LOYALIST_SHARE,
} from '../../lib/wrapped-genre.js';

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
    expect(genre.title).toBe('Fresh Start');
    expect(genre.reason.length).toBeGreaterThan(0);
  });

  it('returns "Provider Loyalist" when top provider >= 70% of all requests (first match wins over model/providers)', () => {
    const genre = classifyWrappedGenre({
      totalRequests: 10,
      rawTotalRequests: 10,
      topProvider: { name: 'groq', requests: Math.ceil(10 * PROVIDER_LOYALIST_SHARE) },
      topModel: { name: 'llama-3.3-70b', requests: 7 },
      providerCount: 1,
      tokens: { input: 10, output: 100 },
    });
    expect(genre.title).toBe('Provider Loyalist');
    expect(genre.reason).toContain('70%');
    expect(genre.reason).toContain('groq');
  });

  it('returns "One-Model Devotee" when top model >= 60% of requests and provider < 70%', () => {
    const genre = classifyWrappedGenre({
      totalRequests: 10,
      rawTotalRequests: 10,
      topProvider: { name: 'groq', requests: 5 },
      topModel: { name: 'llama-3.3-70b', requests: Math.ceil(10 * ONE_MODEL_DEVOTEE_SHARE) },
      providerCount: 5,
      tokens: { input: 10, output: 100 },
    });
    expect(genre.title).toBe('One-Model Devotee');
    expect(genre.reason).toContain('60%');
    expect(genre.reason).toContain('llama-3.3-70b');
  });

  it('returns "Free-Tier Explorer" when 5+ providers are used', () => {
    const genre = classifyWrappedGenre({
      totalRequests: 10,
      rawTotalRequests: 10,
      topProvider: { name: 'groq', requests: 3 },
      topModel: { name: 'm1', requests: 3 },
      providerCount: EXPLORER_MIN_PROVIDERS,
      tokens: { input: 10, output: 100 },
    });
    expect(genre.title).toBe('Free-Tier Explorer');
    expect(genre.reason).toContain('5');
  });

  it('returns "Prolific Generator" when output tokens > input tokens', () => {
    const genre = classifyWrappedGenre({
      totalRequests: 10,
      rawTotalRequests: 10,
      topProvider: { name: 'groq', requests: 4 },
      topModel: { name: 'm1', requests: 4 },
      providerCount: 3,
      tokens: { input: 100, output: 101 },
    });
    expect(genre.title).toBe('Prolific Generator');
  });

  it('returns "Context Devourer" when input >= 5x output tokens', () => {
    const genre = classifyWrappedGenre({
      totalRequests: 10,
      rawTotalRequests: 10,
      topProvider: { name: 'groq', requests: 4 },
      topModel: { name: 'm1', requests: 4 },
      providerCount: 3,
      tokens: { input: 100 * CONTEXT_DEVOURER_RATIO, output: 100 },
    });
    expect(genre.title).toBe('Context Devourer');
  });

  it('returns "Balanced Router" otherwise', () => {
    const genre = classifyWrappedGenre({
      totalRequests: 10,
      rawTotalRequests: 10,
      topProvider: { name: 'groq', requests: 4 },
      topModel: { name: 'm1', requests: 4 },
      providerCount: 3,
      tokens: { input: 200, output: 100 },
    });
    expect(genre.title).toBe('Balanced Router');
  });
});
