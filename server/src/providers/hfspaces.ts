import type { ChatCompletionResponse, ChatCompletionChunk } from '@freellmapi/shared/types.js';
import { BaseProvider, type KeyValidationResult } from './base.js';

type Identity = {
  type?: unknown; isPro?: unknown; orgs?: unknown;
  auth?: { accessToken?: { role?: unknown; fineGrained?: {
    canReadGatedRepos?: unknown; global?: unknown; scoped?: unknown;
  } } };
};
export const SPACES_KEY_HINT = 'Use a fine-grained token from a free personal account without organization memberships, repository access or endpoint-management permissions, or enable anonymous access.';

/** Publisher-operated Spaces receive this opt-in token, unlike the ordinary HF router.
 * Only accept tokens with no privileges beyond calling serverless inference. */
export function eligibleSpacesIdentity(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const u = value as Identity;
  const token = u.auth?.accessToken, grants = token?.fineGrained;
  const minimal = (p: unknown) => Array.isArray(p) && p.every(v => v === 'inference.serverless.write');
  return u.type === 'user' && u.isPro === false && Array.isArray(u.orgs) && u.orgs.length === 0 &&
    token?.role === 'fineGrained' && grants?.canReadGatedRepos === false && minimal(grants.global) &&
    Array.isArray(grants.scoped) && grants.scoped.every(s => s && minimal(s.permissions));
}

/** Separate from HF Inference Providers: these are publisher-operated public Spaces. */
export class HFSpacesProvider extends BaseProvider {
  readonly platform = 'hfspaces' as const;
  readonly name = 'Hugging Face Spaces';
  override keyless = true;
  readonly supportsChat = false;
  async validateKey(key: string): Promise<KeyValidationResult> {
    if (key === 'no-key') return true;
    const r = await this.fetchWithTimeout('https://huggingface.co/api/whoami-v2', {
      headers: { Authorization: 'Bearer ' + key }, redirect: 'error',
    });
    if (r.status === 401 || r.status === 403) { await r.body?.cancel(); return false; }
    if (!r.ok) { await r.body?.cancel(); throw new Error('Hugging Face account check unavailable'); }
    return eligibleSpacesIdentity(await r.json()) ? true : { valid: false, error: SPACES_KEY_HINT };
  }
  async chatCompletion(): Promise<ChatCompletionResponse> { throw new Error('Spaces supports image and video generation only'); }
  // eslint-disable-next-line require-yield
  async *streamChatCompletion(): AsyncGenerator<ChatCompletionChunk> { throw new Error('Spaces supports image and video generation only'); }
}
