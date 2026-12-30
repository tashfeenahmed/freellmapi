import { providerHttpError, type KeyValidationResult } from './base.js';
import { proxyFetch } from '../lib/proxy.js';
import { SearchOnlyProvider } from './search-only.js';

export const CONTEXTDEV_BASE_URL = 'https://api.context.dev/v1';

export class ContextDevProvider extends SearchOnlyProvider {
  readonly platform = 'contextdev' as const;
  readonly name = 'Context.dev';
  override get apiBaseUrl(): string { return CONTEXTDEV_BASE_URL; }

  // A one-result news search requires data:execute and can cost one credit.
  // Run it on first validation or manual checks, not on the health timer.
  override get supportsKeyPolling(): boolean { return false; }

  async validateKey(apiKey: string): Promise<KeyValidationResult> {
    const res = await proxyFetch(`${CONTEXTDEV_BASE_URL}/search`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey.trim()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'technology', index: { id: 'news' }, limit: 1 }),
      signal: AbortSignal.timeout(10_000),
    }, this.platform, 'search', 10_000);
    if (res.status === 401 || res.status === 403) return this.validationResult(res);
    // Insufficient credits still confirm the key authenticated.
    if (res.status === 402) return true;
    if (!res.ok) throw providerHttpError(res, `Context.dev key validation inconclusive (HTTP ${res.status})`);
    const body = await res.json();
    if (!body || typeof body !== 'object' || !('results' in body) || !Array.isArray(body.results)) throw new Error('Context.dev key validation returned malformed search results');
    return true;
  }
}
