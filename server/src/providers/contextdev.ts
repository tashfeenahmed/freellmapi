import { providerHttpError, type KeyValidationResult } from './base.js';
import { bearerAuthHeader, isAnonymousCredential } from '../lib/credential.js';
import { proxyFetch } from '../lib/proxy.js';
import { SearchOnlyProvider } from './search-only.js';

export const CONTEXTDEV_BASE_URL = 'https://api.context.dev/v1';

/** Most results a keyless search may ask for; more is refused with a 401. */
export const CONTEXTDEV_KEYLESS_MAX_RESULTS = 10;

// Context.dev (context.dev): keyless web search. POST /v1/search answers with
// no Authorization header, never billed, up to a daily quota (200 requests in
// December 2026) that resets at 00:00 UTC. So the Keys page stores the `no-key`
// sentinel and search runs there. A real key adds the news index and spends
// credits; a new free account gets 1,000 of them once.
export class ContextDevProvider extends SearchOnlyProvider {
  readonly platform = 'contextdev' as const;
  readonly name = 'Context.dev';
  keyless = true;
  override get apiBaseUrl(): string { return CONTEXTDEV_BASE_URL; }

  // Both checks spend something: one request of the keyless daily quota, or one
  // credit on a real key. Run them on first validation or manual checks, not on
  // the health timer.
  override get supportsKeyPolling(): boolean { return false; }

  async validateKey(apiKey: string): Promise<KeyValidationResult> {
    // No key to check, only that this address may search without one: an empty
    // body is refused (400) before any search runs.
    if (isAnonymousCredential(apiKey)) {
      return this.probe(`${CONTEXTDEV_BASE_URL}/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
    }
    // The API checks the body before the key, so an empty body cannot tell a
    // good key from a bad one. A one-result news search can: it needs
    // data:execute and costs at most one credit.
    const res = await proxyFetch(`${CONTEXTDEV_BASE_URL}/search`, {
      method: 'POST',
      headers: { ...bearerAuthHeader(apiKey), 'Content-Type': 'application/json' },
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
