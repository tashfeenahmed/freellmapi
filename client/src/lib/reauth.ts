import type { ApiError } from '@/lib/api'

/**
 * True when a failed request is the server asking for the password again
 * (lib/reauth.ts on the server): a 403 for a password account, or
 * `oidc_reauth_required` for an SSO account with no local password.
 */
export function needsReauth(err: unknown): boolean {
  const e = err as ApiError | undefined
  return e?.status === 403 && (e.code === 'authentication_error' || e.code === 'oidc_reauth_required')
}

/** The headers that carry a re-entered password to the server. */
export function reauthHeaders(password: string | undefined): Record<string, string> | undefined {
  return password ? { 'x-reauth-password': password } : undefined
}
