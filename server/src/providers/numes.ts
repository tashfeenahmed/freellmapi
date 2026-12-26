import { providerHttpError, type ProviderFetchOptions } from './base.js';
import { FreeRouteProvider } from './free-route.js';

const origin = 'https://api.numes.ai/api/v1';

// The unqualified name selects paid supply, so the :free suffix is never
// inferred or stripped.
export class NumesProvider extends FreeRouteProvider {
  constructor() {
    super({ platform: 'numes', name: 'Numes', baseUrl: origin, validateUrl: origin + '/key', freeSuffix: ':free' });
  }

  protected override async fetchWithTimeout(url: string, init: RequestInit, timeoutMs?: number, options?: ProviderFetchOptions) {
    const res = await super.fetchWithTimeout(url, init, timeoutMs, options);
    if (!res.ok && init.method === 'POST') {
      await res.body?.cancel();
      throw providerHttpError(res, 'Numes declined the free request (' + res.status + ')');
    }
    return res;
  }
}
