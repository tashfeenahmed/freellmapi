import crypto from 'crypto';

// Prefix for every gateway API key this install mints: the unified key and the
// per-client keys alike. API_KEY_PREFIX overrides it; the value is validated so
// a typo cannot produce keys that break header parsing or copy-paste.
export const DEFAULT_API_KEY_PREFIX = 'vic_';

// Prefixes minted by earlier versions. Keys already handed out keep working;
// only newly minted keys use the current prefix.
export const LEGACY_CLIENT_KEY_PREFIXES: readonly string[] = ['sk-cp-'];

const PREFIX_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,15}$/;
const KEY_RANDOM_BYTES = 24;

export function getApiKeyPrefix(): string {
  const raw = process.env.API_KEY_PREFIX?.trim();
  if (!raw) return DEFAULT_API_KEY_PREFIX;
  if (!PREFIX_PATTERN.test(raw)) {
    throw new Error(
      `API_KEY_PREFIX="${raw}" is invalid: use 1-16 letters, digits, "_" or "-", starting with a letter or digit.`,
    );
  }
  return raw;
}

/** A fresh gateway API key: `<prefix><48 hex chars>`. */
export function mintApiKey(): string {
  return `${getApiKeyPrefix()}${crypto.randomBytes(KEY_RANDOM_BYTES).toString('hex')}`;
}

/** True when the token carries the current prefix or a legacy client-key prefix. */
export function hasClientKeyPrefix(token: string): boolean {
  return token.startsWith(getApiKeyPrefix())
    || LEGACY_CLIENT_KEY_PREFIXES.some(prefix => token.startsWith(prefix));
}
