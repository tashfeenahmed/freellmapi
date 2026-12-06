import type { KeyValidationResult } from './base.js';
import { SearchOnlyProvider } from './search-only.js';
import { proxyFetch } from '../lib/proxy.js';

export const BRAVE_BASE_URL = 'https://api.search.brave.com/res/v1';

/** Brave answers a bad key with 422 (not 401) and this error code; a 422 with
 *  any other code (VALIDATION) is a bad parameter and the key is fine. */
export const BRAVE_BAD_KEY_CODE = 'SUBSCRIPTION_TOKEN_INVALID';

/** First field of `X-RateLimit-Limit` on Search-plan web/search: the plan's
 *  per-second capacity. Brave's rate-limit guide puts that value first
 *  (example `50, 0`; a third field is an organization limit) and the pricing
 *  page lists Search at 50/s, Answers at 2/s, Autosuggest and Spellcheck at
 *  100/s. Parsed as an integer so `500` is not mistaken for `50` (#2324). */
export const BRAVE_SEARCH_PER_SECOND_LIMIT = 50;

/** One-hit probe. A request with no `q` is HTTP 422 for every Brave plan, so
 *  it cannot tell a Search key from Answers, Autosuggest or Spellcheck. */
const KEY_CHECK_QUERY = 'ping';

/** Per-second capacities that are not the Search plan. Autosuggest and
 *  Spellcheck share 100, so the header cannot tell those two apart. */
const OTHER_PLAN_BY_PER_SECOND: Record<number, string> = {
  2: 'Answers',
  100: 'Autosuggest or Spellcheck',
};

/** First comma-separated field of `X-RateLimit-Limit`, the per-second cap. */
export function bravePerSecondLimit(header: string | null | undefined): number | undefined {
  if (!header) return undefined;
  const first = header.split(',')[0]?.trim() ?? '';
  if (!/^\d+$/.test(first)) return undefined;
  return Number(first);
}

/** Search-plan web responses carry `mixed` (and `web` when there are hits).
 *  Search-plan news responses carry `results`. The other plans answer the
 *  same URL with 200 and only `type` and `query` (#2324). */
export function braveBodyIsSearchPlan(body: unknown, news = false): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  if ('web' in body || 'mixed' in body) return true;
  return news && 'results' in body;
}

/** Clause explaining that this key cannot serve Brave web/news search. */
export function braveNonSearchPlanMessage(perSecond: number | undefined, searchShaped = false): string {
  const plan = perSecond !== undefined ? OTHER_PLAN_BY_PER_SECOND[perSecond] : undefined;
  if (plan) return `this key belongs to the ${plan} plan; the Brave engine needs the Search plan`;
  if (perSecond !== undefined && perSecond !== BRAVE_SEARCH_PER_SECOND_LIMIT) {
    return `this key is not on the Search plan (X-RateLimit-Limit ${perSecond}); the Brave engine needs the Search plan`;
  }
  if (!searchShaped) {
    return 'this key did not return a web search (no web or mixed results); the Brave engine needs the Search plan';
  }
  return `this key's X-RateLimit-Limit did not start with the Search plan limit (${BRAVE_SEARCH_PER_SECOND_LIMIT}); the Brave engine needs the Search plan`;
}

// Brave Search API (brave.com/search/api). The key rides in X-Subscription-Token.
// Only the Search plan can answer /web/search and /news/search. Answers,
// Autosuggest and Spellcheck each have their own key; those keys authenticate
// and return HTTP 200 with no hits. The check is one real web search
// (q + count=1). Brave bills a successful request, so (like Exa, #1599) the
// health pass sends it once per key rather than on a timer.
export class BraveProvider extends SearchOnlyProvider {
  readonly platform = 'brave' as const;
  readonly name = 'Brave Search';
  override get apiBaseUrl(): string { return BRAVE_BASE_URL; }

  override get supportsKeyPolling(): boolean {
    return false;
  }

  async validateKey(apiKey: string): Promise<KeyValidationResult> {
    const url = new URL(`${BRAVE_BASE_URL}/web/search`);
    url.searchParams.set('q', KEY_CHECK_QUERY);
    url.searchParams.set('count', '1');
    let res: Response;
    try {
      res = await proxyFetch(url.toString(), {
        method: 'GET',
        headers: { 'X-Subscription-Token': apiKey, Accept: 'application/json' },
        signal: AbortSignal.timeout(10_000),
      }, this.platform, 'search', 10_000);
    } catch (err) {
      // #2242: same contract as SearchOnlyProvider.probe (#1717): inconclusive
      // throws, because a returned {valid:false} is stored as 'invalid' and
      // counts toward auto-disable, while a throw is a transport error.
      throw new Error(`${this.name} key validation inconclusive: ${err instanceof Error ? err.message : String(err)}`);
    }
    const body = await res.text().catch(() => '');
    if (res.status === 401 || res.status === 403 || body.includes(BRAVE_BAD_KEY_CODE)) {
      return { valid: false, error: `${this.name} key validation failed (HTTP ${res.status}): invalid API key` };
    }
    if (res.ok) {
      let parsed: unknown;
      try {
        parsed = body ? JSON.parse(body) : null;
      } catch {
        throw new Error(`${this.name} key validation inconclusive (HTTP ${res.status}): response was not JSON`);
      }
      const limit = bravePerSecondLimit(res.headers?.get('x-ratelimit-limit'));
      const searchShaped = braveBodyIsSearchPlan(parsed);
      // A Search-plan body without the Search per-second limit, or a 200 that
      // has neither `web` nor `mixed`, is another plan's key (#2324).
      if (!searchShaped || limit !== BRAVE_SEARCH_PER_SECOND_LIMIT) {
        return {
          valid: false,
          error: `${this.name} key validation failed (HTTP ${res.status}): ${braveNonSearchPlanMessage(limit, searchShaped)}`,
        };
      }
      return true;
    }
    if (res.status >= 400 && res.status < 500) return true;
    throw new Error(`${this.name} key validation inconclusive (HTTP ${res.status})`);
  }
}
