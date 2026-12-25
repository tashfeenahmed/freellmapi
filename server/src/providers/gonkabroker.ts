import type { ProviderFetchOptions } from './base.js';
import { OpenAICompatProvider } from './openai-compat.js';

export const GONKA_BROKER_BASE_URL = 'https://proxy.gonkabroker.com/v1';

/** The free tier spaces requests evenly: "6 RPM" means one every 10 seconds,
 *  and a second request inside that gap gets 429 with no Retry-After (measured
 *  2026-12-25). Add the header, so a key rests for the gap and not for the
 *  minutes the router assumes when a provider gives no hint. */
export async function withGonkaRetryAfter(res: Response): Promise<Response> {
  if (res.status !== 429 || res.headers.has('retry-after')) return res;
  const body = await res.text().catch(() => '');
  const rpm = Number(/\((\d+) RPM\)/.exec(body)?.[1]);
  const headers = new Headers(res.headers);
  if (rpm > 0) headers.set('retry-after', String(Math.ceil(60 / rpm)));
  return new Response(body, { status: res.status, statusText: res.statusText, headers });
}

// Gonka Broker (gonkabroker.com): at least 1M free tokens a month, shared by
// every model and renewed on the 1st, no card. /v1/models is public, so the key
// check uses /test-auth, which runs no model.
export class GonkaBrokerProvider extends OpenAICompatProvider {
  constructor() {
    super({ platform: 'gonkabroker', name: 'Gonka Broker', baseUrl: GONKA_BROKER_BASE_URL, validateUrl: 'https://proxy.gonkabroker.com/test-auth' });
  }

  protected override async fetchWithTimeout(url: string, init: RequestInit, timeoutMs?: number, options?: ProviderFetchOptions) {
    return withGonkaRetryAfter(await super.fetchWithTimeout(url, init, timeoutMs, options));
  }
}
