import { AsyncLocalStorage } from 'node:async_hooks';
import { OpenAICompatProvider } from './openai-compat.js';
import { providerHttpError, type KeyValidationResult, type ProviderFetchOptions } from './base.js';
import type { QuotaObservationContext } from '../services/provider-quota.js';

/** Domestic console (bigmodel.cn) — the historical registration default. */
const DOMESTIC_BASE_URL = 'https://open.bigmodel.cn/api/paas/v4';
/** Global console (z.ai). Same OpenAI-compatible surface, different key namespace. */
const GLOBAL_BASE_URL = 'https://api.z.ai/api/paas/v4';

/** Set only around validateKey's own probes: their explicit URLs must reach the
 *  host they name, whatever the key's cached verdict says. Scoped to the
 *  probe's call chain, so chats running at the same time are unaffected. */
const explicitProbe = new AsyncLocalStorage<true>();

/**
 * Zhipu AI / Z.ai. One platform, two consoles that do NOT share a key
 * namespace: a key minted on z.ai is a 401 at open.bigmodel.cn and vice versa.
 * Pinning the platform to the domestic host therefore made every global-console
 * key look like a bad key, with a 401 that says nothing about which host it
 * came from.
 *
 * So the domestic host stays the default — an existing bigmodel.cn deployment
 * behaves exactly as before, one request, same URL — and only a key the
 * domestic host actually REJECTS is re-probed against the global host during
 * validation. The verdict is remembered per key so the key's chat, streaming
 * and catalog traffic follows it.
 */
export class ZhipuProvider extends OpenAICompatProvider {
  /**
   * Keys proven to belong to the global console. Deliberately in-memory: it is
   * a cache of something validateKey can always re-derive, and health checks
   * re-run validateKey, so a restart costs one extra probe per global key and
   * nothing else. Everything absent from this set uses the domestic host.
   */
  private readonly globalKeys = new Set<string>();

  constructor(opts: { timeoutMs?: number } = {}) {
    super({
      platform: 'zhipu',
      name: 'Zhipu AI',
      baseUrl: DOMESTIC_BASE_URL,
      timeoutMs: opts.timeoutMs,
    });
  }

  /**
   * Recover the bearer from a request this provider built. OpenAICompatProvider
   * composes every URL from its own private base URL, so this is the only place
   * where the outgoing URL and the key that should choose it are both in scope.
   */
  private static apiKeyOf(init: RequestInit): string | undefined {
    const raw = init.headers;
    const auth = raw instanceof Headers
      ? raw.get('authorization')
      : (raw as Record<string, string> | undefined)?.['Authorization']
        ?? (raw as Record<string, string> | undefined)?.['authorization'];
    return auth?.startsWith('Bearer ') ? auth.slice('Bearer '.length) : undefined;
  }

  /**
   * Swap the pinned domestic host for the global one when this key validated
   * there. A URL that already names a host explicitly — the validateKey probes
   * below — is left alone, which keeps validation free of its own cache.
   */
  private resolveUrl(url: string, init: RequestInit): string {
    if (explicitProbe.getStore()) return url;
    if (!url.startsWith(DOMESTIC_BASE_URL)) return url;
    const apiKey = ZhipuProvider.apiKeyOf(init);
    if (!apiKey || !this.globalKeys.has(apiKey)) return url;
    return GLOBAL_BASE_URL + url.slice(DOMESTIC_BASE_URL.length);
  }

  protected override fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs?: number,
    fetchOpts?: ProviderFetchOptions,
  ): Promise<Response> {
    return super.fetchWithTimeout(this.resolveUrl(url, init), init, timeoutMs, fetchOpts);
  }

  override async validateKey(apiKey: string, quotaContext?: QuotaObservationContext): Promise<KeyValidationResult> {
    // A re-check starts from the domestic default (a key can be replaced in
    // place), but the earlier verdict is swapped only once the probes have
    // answered. It used to be dropped up front, so during every health check
    // the chats still running on a global key went to the domestic host, got
    // a 401 and benched the key. The probes bypass the verdict instead.
    const probe = (url: string) => explicitProbe.run(true, () => this.fetchCatalogEndpoint(url, apiKey, quotaContext));

    const domesticRes = await probe(`${DOMESTIC_BASE_URL}/models`);
    if (domesticRes.status !== 401 && domesticRes.status !== 403) {
      this.globalKeys.delete(apiKey);
      return this.validationResult(domesticRes);
    }

    // Only reached when the domestic host said "not my key" — which is exactly
    // what it says about a valid global-console key. Ask the global host before
    // calling the key invalid.
    let globalRes: Response;
    try {
      globalRes = await probe(`${GLOBAL_BASE_URL}/models`);
    } catch {
      // api.z.ai unreachable (no route, blocked, timeout). Nothing new learned,
      // so report the domestic rejection rather than turning a plainly invalid
      // key into a transport error that health.ts would log as 'error'.
      this.globalKeys.delete(apiKey);
      return this.validationResult(domesticRes);
    }

    if (globalRes.ok) {
      this.globalKeys.add(apiKey);
      return this.validationResult(globalRes);
    }

    this.globalKeys.delete(apiKey);

    if (globalRes.status !== 401 && globalRes.status !== 403) {
      // A global outage or rate limit proves neither the key nor its console.
      // Report an inconclusive probe rather than pinning an unverified key or
      // treating the domestic rejection as a confirmed invalid credential.
      throw providerHttpError(globalRes, `Zhipu global key validation failed (HTTP ${globalRes.status}); the key was not checked`);
    }

    // Rejected by both consoles. Report the domestic failure: that is the host
    // the key is used against by default, so its message is the relevant one.
    return this.validationResult(domesticRes);
  }
}
