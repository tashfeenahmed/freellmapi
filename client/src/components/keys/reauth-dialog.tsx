import { useState, type FormEvent } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ShieldCheck } from 'lucide-react'
import { Dialog, DialogPopup, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { FieldError } from '@/components/ui/field-error'
import { apiFetch, type ApiError } from '@/lib/api'
import { useI18n } from '@/i18n'
import type { AuthStatus } from '@/components/auth-gate'

/**
 * True when a failed request is the server asking for the password again
 * (lib/reauth.ts on the server): a 403 for a password account, or
 * `oidc_reauth_required` for an SSO account with no local password.
 */
export function needsReauth(err: unknown): boolean {
  const e = err as ApiError | undefined
  return e?.status === 403 && (e.code === 'authentication_error' || e.code === 'oidc_reauth_required')
}

/**
 * Asks for the dashboard password before a change that can expose stored
 * provider keys, such as a new proxy or Fetch Relay URL. `onConfirm` repeats
 * the request with the password (or with none, for an SSO session that has
 * just re-verified); when it throws, the error shows in place so a wrong
 * password can be fixed without closing the dialog.
 */
export function ReauthDialog({
  title,
  onConfirm,
  onOpenChange,
}: {
  title: string
  onConfirm: (password: string | undefined) => Promise<void>
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useI18n()
  const { data: authStatus } = useQuery<AuthStatus>({
    queryKey: ['auth-status'],
    queryFn: () => apiFetch('/api/auth/status'),
    staleTime: 30_000,
  })
  // Mounted only while open, so the password never outlives the dialog.
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const isOidcPasswordless = authStatus?.authSource === 'oidc' && authStatus?.hasLocalPassword === false
  const providerName = authStatus?.oidc?.providerName || 'SSO'

  async function startOidcReauth() {
    setBusy(true)
    setError(null)
    try {
      const { authorizeUrl } = await apiFetch<{ authorizeUrl: string }>('/api/auth/oidc/reauth/start', {
        method: 'POST',
        body: JSON.stringify({ returnPath: window.location.pathname }),
      })
      window.location.assign(authorizeUrl)
    } catch (err) {
      setError((err as Error).message)
      setBusy(false)
    }
  }

  async function submit(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await onConfirm(password)
      onOpenChange(false)
    } catch (err) {
      setError((err as Error).message)
      setPassword('')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogPopup maxWidth="max-w-md">
        <DialogTitle>{title}</DialogTitle>
        <form onSubmit={submit} className="mt-4 space-y-4">
          {isOidcPasswordless ? (
            <>
              <p className="text-xs text-muted-foreground">
                {t('auth.oidcReauthHint', { provider: providerName })}
              </p>
              <FieldError error={error} />
            </>
          ) : (
            <div className="space-y-1.5">
              <Label className="text-xs" htmlFor="reauth-password">{t('auth.password')}</Label>
              <Input
                id="reauth-password"
                type="password"
                autoFocus
                autoComplete="current-password"
                value={password}
                onChange={e => setPassword(e.target.value)}
                aria-invalid={!!error}
              />
              <FieldError error={error} />
            </div>
          )}
          <div className="flex items-center justify-end gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              {t('common.cancel')}
            </Button>
            {isOidcPasswordless ? (
              <Button type="button" size="sm" disabled={busy} onClick={startOidcReauth}>
                <ShieldCheck className="size-3.5" />
                {t('auth.reverifyWithSso', { provider: providerName })}
              </Button>
            ) : (
              <Button type="submit" size="sm" disabled={!password || busy}>
                {t('common.confirm')}
              </Button>
            )}
          </div>
        </form>
      </DialogPopup>
    </Dialog>
  )
}

/** The headers that carry a re-entered password to the server. */
export function reauthHeaders(password: string | undefined): Record<string, string> | undefined {
  return password ? { 'x-reauth-password': password } : undefined
}
