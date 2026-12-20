import { providerHttpError, type KeyValidationResult } from './base.js';
import { OpenAICompatProvider } from './openai-compat.js';

export const VAAYA_BASE_URL = 'https://vaaya.ai/api/llm/v1';

// Vaaya (vaaya.ai): OpenAI-compatible. The free models are the ids ending in
// `:free`: openai/gpt-oss-120b:free, deepseek/deepseek-v4.1-flash:free,
// google/gemma-4-26b-a4b-it:free and openai/gpt-oss-20b:free. `vaaya/free` is
// an alias for GPT-OSS 120B with DeepSeek V4.1 Flash as its fallback.
//
// GET /v1/models answers 200 with no key and with a bad key, and lists paid
// ids next to the free ones, so it proves nothing about a key (provider guide
// rule 1). A chat request with an empty body is checked for auth first: a bad
// key gets 401 invalid_api_key. A good key gets 402 paid_credit_required on an
// account with only the free tier, or 400 "model is required" on an account
// with paid credit, and no model runs. It is still a malformed request, so the
// scheduled health pass sends it once per key, not every pass (rule 3).
export class VaayaProvider extends OpenAICompatProvider {
  constructor() {
    super({ platform: 'vaaya', name: 'Vaaya', baseUrl: VAAYA_BASE_URL });
  }

  override get supportsKeyPolling(): boolean {
    return false;
  }

  override async validateKey(apiKey: string): Promise<KeyValidationResult> {
    // Without a bearer token Vaaya answers a different (keyless payment) path,
    // whose 400 would read as a good key below.
    const key = apiKey.trim();
    if (!key || key === 'no-key') return { valid: false, error: 'Vaaya key required' };
    const res = await this.fetchWithTimeout(`${VAAYA_BASE_URL}/chat/completions`, {
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: '{}',
    }, 10_000, { timeoutBounds: 'request' });
    if (res.status === 401 || res.status === 403) return this.validationResult(res);
    if (res.status === 400 || res.status === 402) return true;
    throw providerHttpError(res, `Vaaya key validation inconclusive (HTTP ${res.status})`);
  }
}
