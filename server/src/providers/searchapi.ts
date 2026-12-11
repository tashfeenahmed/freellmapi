import type { KeyValidationResult } from './base.js';
import { SearchOnlyProvider } from './search-only.js';

export const SEARCHAPI_BASE_URL = 'https://www.searchapi.io/api/v1';

// SearchApi (searchapi.io): Google and other engines' results as JSON. 100 free
// searches on sign-up, no card. The key is a bearer token. Validation reads
// the account's usage and remaining credits (GET /me), which spends nothing:
// a bad key gets 401 {"error":"Invalid API key."}.
export class SearchApiProvider extends SearchOnlyProvider {
  readonly platform = 'searchapi' as const;
  readonly name = 'SearchApi';
  override get apiBaseUrl(): string { return SEARCHAPI_BASE_URL; }

  async validateKey(apiKey: string): Promise<KeyValidationResult> {
    return this.probe(`${SEARCHAPI_BASE_URL}/me`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey.trim()}`, Accept: 'application/json' },
    });
  }
}
