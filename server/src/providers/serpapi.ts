import type { KeyValidationResult } from './base.js';
import { SearchOnlyProvider } from './search-only.js';

export const SERPAPI_BASE_URL = 'https://serpapi.com';

// SerpApi (serpapi.com): 250 free searches a month, no card. It accepts the
// key only as the `api_key` query parameter; a header gets 401 (live check on
// 2026-12-25). Validation reads the account endpoint, which spends no search.
export class SerpApiProvider extends SearchOnlyProvider {
  readonly platform = 'serpapi' as const;
  readonly name = 'SerpApi';
  override get apiBaseUrl(): string { return SERPAPI_BASE_URL; }

  async validateKey(apiKey: string): Promise<KeyValidationResult> {
    const url = new URL('/account.json', SERPAPI_BASE_URL);
    url.searchParams.set('api_key', apiKey.trim());
    return this.probe(url.toString(), { method: 'GET', redirect: 'error' });
  }
}
