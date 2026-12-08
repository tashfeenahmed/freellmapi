export type WrappedRange = '30d' | '90d';

export interface WrappedRankedItem {
  name: string;
  requests: number;
  tokens: number;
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
  genre: {
    title: string;
    reason: string;
  };
  totalRequests: number;
}
