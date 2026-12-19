import type { KeyValidationResult } from './base.js';
import { SearchOnlyProvider } from './search-only.js';

// #2234: Serper.dev burns one of the monthly free searches on any probe and
// documents no no-cost usage endpoint. So no health pass or "Check now"
// sends a request — the first real search confirms the key, like SerpSearch.
export const SERPER_BASE_URL = 'https://google.serper.dev/search';
export class SerperProvider extends SearchOnlyProvider {
  readonly platform = 'serper' as const;
  readonly name = 'Serper';
  override get apiBaseUrl(): string { return SERPER_BASE_URL; }
  override get supportsKeyValidation(): boolean { return false; }
  override get supportsKeyPolling(): boolean { return false; }
  async validateKey(): Promise<KeyValidationResult> {
    throw new Error('Serper keys are not validated with a request; the first real search confirms the key (no request sent)');
  }
}
