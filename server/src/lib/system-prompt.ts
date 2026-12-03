import crypto from 'crypto';
import type { ChatMessage } from '@freellmapi/shared/types.js';
import { getDb, getUnifiedApiKey } from '../db/index.js';
import { getApiKeyPrefix, hasClientKeyPrefix, mintApiKey } from './api-key-prefix.js';
import { setRequestApiKey } from './client-context.js';

// Per-client API keys with server-enforced system prompts (#411). A client
// profile is a second kind of inference credential: it authenticates ONLY the
// /v1 inference surface (proxy + responses), never the /api dashboard routes —
// those require a dashboard session (middleware/requireAuth). The unified key
// keeps today's behavior exactly: full inference access, no injected prompt.

// Legacy prefix of client keys minted before API_KEY_PREFIX (still accepted).
export const CLIENT_PROFILE_KEY_PREFIX = 'sk-cp-';

// Constant-time string comparison for inference credentials. Plain `===` leaks
// length and per-character timing, which a network attacker could in principle
// use to recover the key one byte at a time.
export function timingSafeStringEqual(provided: string, expected: string): boolean {
  // Use HMAC to produce fixed-length digests so timingSafeEqual always
  // receives same-length buffers regardless of input length. This eliminates
  // both the per-character timing leak and the length-branch timing leak that
  // the Buffer.alloc-on-mismatch approach had.
  const key = Buffer.alloc(32);
  const a = crypto.createHmac('sha256', key).update(provided).digest();
  const b = crypto.createHmac('sha256', key).update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

export function mintClientProfileKey(): string {
  return mintApiKey();
}

// Profile keys are stored and looked up by SHA-256 digest, so the DB never
// holds the plaintext for auth purposes (the encrypted copy exists only for
// masked display in the dashboard). The digest also makes the indexed lookup
// timing-independent of the secret's bytes.
export function hashClientProfileKey(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex');
}

// requests.client_api_key_id value for the unified key; client keys use their
// client_profiles.id (always >= 1).
export const UNIFIED_API_KEY_ID = 0;

export type ResolvedAuth =
  | { kind: 'unified'; systemPrompt: null }
  | { kind: 'profile'; profileId: number; name: string; systemPrompt: string | null };

interface ProfileRow {
  id: number;
  name: string;
  system_prompt: string | null;
  enabled: number;
}

/**
 * Resolve an inference credential. The unified key maps to today's behavior
 * (no enforced prompt); a client-profile key carries its own prompt; a
 * disabled profile is rejected exactly like an unknown key so a revoked
 * client can't distinguish "disabled" from "deleted".
 */
/**
 * The 401 text for a rejected inference key. A FreeLLMAPI licence key
 * (`fla_…`) pasted where the API key belongs is the most common cause, and a
 * bare "Invalid API key" sent people hunting for the wrong problem, so that
 * case names the right key. Only the prefix is checked: the licence key is not
 * looked up or echoed.
 */
export function invalidApiKeyMessage(token: string | undefined): string {
  if (token?.trim().toLowerCase().startsWith('fla_')) {
    return 'Invalid API key: this is your FreeLLMAPI licence key (fla_...). It unlocks Premium and is not an API key. '
      + `Use the Unified API key or a client key from the Keys page (they start with "${getApiKeyPrefix()}"), or click "Connect to FreeLLMAPI" on the Agents page.`;
  }
  return 'Invalid API key';
}

export function resolveAuth(token: string | undefined): ResolvedAuth | null {
  if (!token) return null;
  if (timingSafeStringEqual(token, getUnifiedApiKey())) {
    // Attribute this request's usage to the unified key (lib/request-log.ts).
    setRequestApiKey(UNIFIED_API_KEY_ID);
    return { kind: 'unified', systemPrompt: null };
  }
  if (!hasClientKeyPrefix(token)) return null;
  const row = getDb().prepare(
    'SELECT id, name, system_prompt, enabled FROM client_profiles WHERE token_hash = ?',
  ).get(hashClientProfileKey(token)) as ProfileRow | undefined;
  if (!row || !row.enabled) return null;
  const prompt = row.system_prompt != null && row.system_prompt.trim().length > 0
    ? row.system_prompt
    : null;
  setRequestApiKey(row.id);
  return { kind: 'profile', profileId: row.id, name: row.name, systemPrompt: prompt };
}

/**
 * Prepend the server-enforced system prompt. It goes FIRST, ahead of any
 * caller-supplied system message, so the enforced instructions take priority
 * while the caller's own system message is preserved after it — the caller
 * can add context but cannot override or remove the profile's prompt.
 * An empty/null prompt is a neutral passthrough: nothing is injected.
 */
export function prependSystemPrompt(messages: ChatMessage[], prompt: string | null | undefined): ChatMessage[] {
  if (prompt == null || prompt.trim().length === 0) return messages;
  return [{ role: 'system', content: prompt }, ...messages];
}
