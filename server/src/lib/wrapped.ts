export type WrappedRange = '30d' | '90d';

export interface WrappedRankedItem {
  name: string;
  requests: number;
  tokens: number;
}

export interface WrappedGenre {
  title: string;
  reason: string;
}

export interface WrappedResponse {
  range: WrappedRange;
  since: string;
  until: string;
  topModels: WrappedRankedItem[];
  topProviders: WrappedRankedItem[];
  tokens: {
    input: number;
    output: number;
    total: number;
  };
  genre: WrappedGenre;
  totalRequests: number;
}

export interface WrappedGenreInput {
  range: WrappedRange;
  totalRequests: number;
  tokens: {
    input: number;
    output: number;
    total: number;
  };
  topModels: WrappedRankedItem[];
  topProviders: WrappedRankedItem[];
}

/**
 * Deterministic usage-persona classification for the Wrapped summary.
 * Pure so it can be unit-tested without SQLite.
 */
export function classifyWrappedGenre(input: WrappedGenreInput): WrappedGenre {
  const { range, totalRequests, tokens, topModels, topProviders } = input;

  if (totalRequests === 0) {
    return {
      title: 'Quiet Window',
      reason: `No requests recorded in the last ${range}.`,
    };
  }

  if (topProviders.length === 1 && totalRequests >= 10) {
    return {
      title: 'The Loyalist',
      reason: `100% of requests were served by ${topProviders[0]!.name}.`,
    };
  }

  if (tokens.input > 0 && tokens.output / tokens.input >= 1.5) {
    const ratio = (tokens.output / tokens.input).toFixed(1);
    return {
      title: 'The Storyteller',
      reason: `Output tokens exceeded input tokens by ${ratio}x.`,
    };
  }

  if (tokens.output > 0 && tokens.input / tokens.output >= 4) {
    return {
      title: 'The Deep Reader',
      reason: `Heavy prompt context: ${tokens.input.toLocaleString('en-US')} input vs ${tokens.output.toLocaleString('en-US')} output tokens.`,
    };
  }

  if (topProviders.length >= 4) {
    return {
      title: 'The Polyglot',
      reason: `Traffic spread across ${topProviders.length} providers.`,
    };
  }

  if (totalRequests >= 500) {
    return {
      title: 'The Power User',
      reason: `${totalRequests.toLocaleString('en-US')} requests and ${tokens.total.toLocaleString('en-US')} total tokens in ${range}.`,
    };
  }

  if (topModels.length > 0) {
    return {
      title: 'The Explorer',
      reason: `${totalRequests.toLocaleString('en-US')} requests across ${topModels.length} ${topModels.length === 1 ? 'model' : 'models'}.`,
    };
  }

  return {
    title: 'The Explorer',
    reason: `${totalRequests.toLocaleString('en-US')} requests recorded in the last ${range}.`,
  };
}
