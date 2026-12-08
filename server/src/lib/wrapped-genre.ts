import { WRAPPED_GENRE_NAMES, WRAPPED_GENRE_THRESHOLDS } from './wrapped-config.js';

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
      title: WRAPPED_GENRE_NAMES.freshStart,
      reason: 'No requests recorded in this window yet.',
    };
  }

  const shareDenominator = rawTotalRequests && rawTotalRequests > 0
    ? rawTotalRequests
    : totalRequests;

  if (
    topProvider &&
    topProvider.requests / shareDenominator >= WRAPPED_GENRE_THRESHOLDS.providerLoyalistShare
  ) {
    const pct = Math.round((topProvider.requests / shareDenominator) * 100);
    return {
      title: WRAPPED_GENRE_NAMES.providerLoyalist,
      reason: `${pct}% of requests went to ${topProvider.name}.`,
    };
  }

  if (
    topModel &&
    topModel.requests / shareDenominator >= WRAPPED_GENRE_THRESHOLDS.oneModelDevoteeShare
  ) {
    const pct = Math.round((topModel.requests / shareDenominator) * 100);
    return {
      title: WRAPPED_GENRE_NAMES.oneModelDevotee,
      reason: `${pct}% of requests used ${topModel.name}.`,
    };
  }

  if (providerCount >= WRAPPED_GENRE_THRESHOLDS.explorerMinProviders) {
    return {
      title: WRAPPED_GENRE_NAMES.freeTierExplorer,
      reason: `Routed requests across ${providerCount} providers.`,
    };
  }

  if (tokens.output > tokens.input) {
    return {
      title: WRAPPED_GENRE_NAMES.prolificGenerator,
      reason: `Generated ${tokens.output.toLocaleString('en-US')} output vs ${tokens.input.toLocaleString('en-US')} input tokens.`,
    };
  }

  if (
    tokens.input > 0 &&
    tokens.input >= WRAPPED_GENRE_THRESHOLDS.contextDevourerRatio * tokens.output
  ) {
    return {
      title: WRAPPED_GENRE_NAMES.contextDevourer,
      reason: `Input tokens were at least ${WRAPPED_GENRE_THRESHOLDS.contextDevourerRatio}x output tokens.`,
    };
  }

  return {
    title: WRAPPED_GENRE_NAMES.balancedRouter,
    reason: `Spread ${totalRequests.toLocaleString('en-US')} requests evenly across models and providers.`,
  };
}
