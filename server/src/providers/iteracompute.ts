import type { KeyValidationResult } from './base.js';
import { OpenAICompatProvider } from './openai-compat.js';

export const ITERACOMPUTE_BASE_URL = 'https://api.iteracompute.com/v1';

/**
 * IteraCompute (#1649): retained for previously configured keys. The former
 * 30M-token monthly free promotion and its Qwen3.8-27B route have been retired
 * (see #2619); do not advertise a recurring free allowance for new accounts.
 *
 * Key validation remains deliberately OFF: GET /models is anonymous and
 * /chat/completions reserves against the account allowance. A health probe
 * would therefore either prove nothing or spend a user's remaining entitlement.
 * Existing credentials are validated by their first served request instead.
 */
export class IteraComputeProvider extends OpenAICompatProvider {
  constructor() {
    // Free capacity is shared and queues at peak times (429 + Retry-After when
    // full), so the first byte can be slower than the 60s compat default.
    super({ platform: 'iteracompute', name: 'IteraCompute', baseUrl: ITERACOMPUTE_BASE_URL, timeoutMs: 120_000 });
  }

  override get supportsKeyValidation(): boolean {
    return false;
  }

  override async validateKey(_apiKey: string): Promise<KeyValidationResult> {
    // No endpoint distinguishes genuine from bogus keys for free: /models
    // ignores credentials, /chat/completions reserves monthly allowance.
    // Throw so the health pass keeps the key's current state unknown.
    throw new Error('IteraCompute has no free credential-validation endpoint; key validity is unknown (no quota spent)');
  }
}
