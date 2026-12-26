import { proxyFetch } from '../lib/proxy.js';
import type { KeyValidationResult } from './base.js';
import { FreeRouteProvider } from './free-route.js';

export const NAGAAI_BASE_URL = 'https://api.naga.ac/v1';

// NagaAI (naga.ac): models whose id ends in :free cost nothing and share 10
// requests a minute and 100 a day per account, no card. Everything else is paid.
export class NagaAiProvider extends FreeRouteProvider {
  constructor() {
    super({ platform: 'nagaai', name: 'NagaAI', baseUrl: NAGAAI_BASE_URL, freeSuffix: ':free' });
  }

  // The key check is a malformed request, so the health pass sends it once per
  // key and not on a timer.
  override get supportsKeyPolling(): boolean { return false; }

  // /models is public and the account routes need a different kind of key. An
  // empty chat body is refused before any model runs, and auth is checked
  // first: 401 for a bad key, 400 for a good one (measured 2026-12-25).
  override async validateKey(apiKey: string): Promise<KeyValidationResult> {
    const res = await proxyFetch(`${NAGAAI_BASE_URL}/chat/completions`, {
      method: 'POST', redirect: 'error', body: '{}', signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${apiKey.trim()}`, 'Content-Type': 'application/json' },
    }, this.platform, 'chat', 10_000);
    await res.body?.cancel();
    if (res.status === 401) return { valid: false, error: 'NagaAI key validation failed (HTTP 401): invalid API key' };
    if (res.status === 400) return true;
    throw new Error(`NagaAI key validation inconclusive (HTTP ${res.status})`);
  }
}
