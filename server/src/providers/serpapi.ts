import type { KeyValidationResult } from './base.js';
import { SearchOnlyProvider } from './search-only.js';

// #2234: SerpApi is pay-per-credit; every documented key endpoint is a real
// search that spends the user's credits, and nothing no-cost is documented.
// So no health pass or "Check now" sends a request — the first real search
// confirms the key, like SerpSearch.
export const SERPAPI_BASE_URL = 'https://serpapi.com/search';
export class SerpApiProvider extends SearchOnlyProvider {
  readonly platform = 'serpapi' as const;
  readonly name = 'SerpApi';
  override get apiBaseUrl(): string { return SERPAPI_BASE_URL; }
  override get supportsKeyValidation(): boolean { return false; }
  override get supportsKeyPolling(): boolean { return false; }
  async validateKey(): Promise<KeyValidationResult> {
    throw new Error('SerpApi keys are not validated with a request; the first real search confirms the key (no request sent)');
  }
}
