export const PROVIDER_LOYALIST_SHARE = 0.7;
export const ONE_MODEL_DEVOTEE_SHARE = 0.6;
export const EXPLORER_MIN_PROVIDERS = 5;
export const CONTEXT_DEVOURER_RATIO = 5;

export interface WrappedGenre {
  title: string;
  reason: string;
}

export interface WrappedGenreInput {
  totalRequests: number;
  rawTotalRequests?: number;
  topProvider?: { name: string; requests: number } | null;
  topModel?: { name: string; requests: number } | null;
  providerCount: number;
  tokens: {
    input: number;
    output: number;
  };
}

/**
 * Deterministic usage-persona classification for /api/analytics/wrapped.
 * Evaluates rules in priority order; first match wins.
 */
export function classifyWrappedGenre(input: WrappedGenreInput): WrappedGenre {
  const {
    totalRequests,
    rawTotalRequests,
    topProvider,
    topModel,
    providerCount,
    tokens,
  } = input;

  if (totalRequests <= 0) {
    return {
      title: 'Fresh Start',
      reason: 'No requests recorded in this window yet.',
    };
  }

  const shareDenominator = rawTotalRequests && rawTotalRequests > 0
    ? rawTotalRequests
    : totalRequests;

  if (topProvider && topProvider.requests / shareDenominator >= PROVIDER_LOYALIST_SHARE) {
    const pct = Math.round((topProvider.requests / shareDenominator) * 100);
    return {
      title: 'Provider Loyalist',
      reason: `${pct}% of requests went to ${topProvider.name}.`,
    };
  }

  if (topModel && topModel.requests / shareDenominator >= ONE_MODEL_DEVOTEE_SHARE) {
    const pct = Math.round((topModel.requests / shareDenominator) * 100);
    return {
      title: 'One-Model Devotee',
      reason: `${pct}% of requests used ${topModel.name}.`,
    };
  }

  if (providerCount >= EXPLORER_MIN_PROVIDERS) {
    return {
      title: 'Free-Tier Explorer',
      reason: `Routed requests across ${providerCount} providers.`,
    };
  }

  if (tokens.output > tokens.input) {
    return {
      title: 'Prolific Generator',
      reason: `Generated ${tokens.output.toLocaleString('en-US')} output vs ${tokens.input.toLocaleString('en-US')} input tokens.`,
    };
  }

  if (tokens.input > 0 && tokens.input >= CONTEXT_DEVOURER_RATIO * tokens.output) {
    return {
      title: 'Context Devourer',
      reason: `Input tokens were at least ${CONTEXT_DEVOURER_RATIO}x output tokens.`,
    };
  }

  return {
    title: 'Balanced Router',
    reason: `Spread ${totalRequests.toLocaleString('en-US')} requests evenly across models and providers.`,
  };
}
