import { useState } from 'react'
import { Check, SquareTerminal, TriangleAlert, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useI18n } from '@/i18n'

// A shell command waiting for the user: the exact command and where it runs,
// with Deny, Allow and (for a simple command inside the repository copy)
// "Always allow <prefix>". Once answered it keeps a one-line record of the answer.

export function ApprovalRow({
  command,
  cwd,
  approved,
  outside = false,
  prefix,
  canAlwaysAllow = false,
  onAnswer,
}: {
  command: string
  cwd: string
  /** Undefined while the command is waiting. */
  approved?: boolean
  /** The command runs outside the session's repository copy. */
  outside?: boolean
  prefix?: string
  canAlwaysAllow?: boolean
  onAnswer: (approved: boolean, always?: boolean) => Promise<void>
}) {
  const { t } = useI18n()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const answer = async (value: boolean, always = false) => {
    setBusy(true)
    setError(null)
    try {
      await onAnswer(value, always)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div role="group" aria-label={t('workbench.approvalLabel')} className="space-y-2 rounded-xl border p-3">
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <SquareTerminal aria-hidden className="size-3.5 shrink-0" />
        {t('workbench.approvalPrompt')}
      </p>
      <pre className="overflow-x-auto rounded-lg bg-muted/40 px-2.5 py-2 font-mono text-xs whitespace-pre-wrap break-all">{command}</pre>
      <p className="flex min-w-0 gap-1.5 text-xs text-muted-foreground">
        <span className="shrink-0">{t('workbench.approvalCwd')}</span>
        <span className="min-w-0 font-mono whitespace-pre-wrap break-all">{cwd}</span>
      </p>
      {outside && (
        <p className="flex items-center gap-1.5 text-xs text-foreground">
          <TriangleAlert aria-hidden className="size-3.5 shrink-0" />
          {t('workbench.approvalOutside')}
        </p>
      )}
      {approved === undefined ? (
        <div className="flex items-center justify-end gap-2">
          {error && <p className="me-auto text-xs text-destructive">{error}</p>}
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void answer(false)}>{t('workbench.deny')}</Button>
          {canAlwaysAllow && prefix && (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void answer(true, true)} title={t('workbench.alwaysAllowHint')}>
              {t('workbench.alwaysAllow', { prefix })}
            </Button>
          )}
          <Button size="sm" disabled={busy} onClick={() => void answer(true)}>{t('workbench.allow')}</Button>
        </div>
      ) : (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          {approved ? <Check aria-hidden className="size-3.5" /> : <X aria-hidden className="size-3.5" />}
          {approved ? t('workbench.allowed') : t('workbench.denied')}
        </p>
      )}
    </div>
  )
}
