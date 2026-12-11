import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogPopup, DialogTitle } from '@/components/ui/dialog'
import { FieldError } from '@/components/ui/field-error'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { useI18n } from '@/i18n'
import { commitKept, draftCommitMessage, type ChangeSet } from '@/lib/agent-api'

// Commits the kept files. Mounted only while open: each open asks for a fresh
// draft, which fills the message only if the user has not typed one first.
export function CommitDialog({
  sessionId,
  keptCount,
  onOpenChange,
  onCommitted,
}: {
  sessionId: string
  keptCount: number
  onOpenChange: (open: boolean) => void
  onCommitted: (changes: ChangeSet) => void
}) {
  const { t } = useI18n()
  const [message, setMessage] = useState('')
  const [drafting, setDrafting] = useState(true)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // The server found what looks like a credential in the kept changes.
  const [secrets, setSecrets] = useState(false)
  const edited = useRef(false)

  useEffect(() => {
    let current = true
    draftCommitMessage(sessionId).then(
      d => { if (current && !edited.current) setMessage(d.message) },
      () => {},
    ).finally(() => { if (current) setDrafting(false) })
    return () => { current = false }
  }, [sessionId])

  const commit = async (allowSecrets: boolean) => {
    if (!message.trim() || keptCount === 0 || pending) return
    setPending(true)
    setError(null)
    try {
      const result = await commitKept(sessionId, message.trim(), allowSecrets)
      onCommitted(result.changes)
      onOpenChange(false)
    } catch (err) {
      const e = err as Error & { code?: string }
      setSecrets(e.code === 'secrets_found')
      setError(e.message || t('common.unknownError'))
      setPending(false)
    }
  }

  const submit = (e: FormEvent) => {
    e.preventDefault()
    void commit(false)
  }

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogPopup maxWidth="max-w-md">
        <DialogTitle>{t('workbench.commitTitle')}</DialogTitle>
        <DialogDescription className="mt-1 text-xs">{t('workbench.commitDescription')}</DialogDescription>
        <form onSubmit={submit} className="mt-4 space-y-4">
          <div className="space-y-1.5">
            <Label className="text-xs" htmlFor="workbench-commit-message">{t('workbench.commitMessage')}</Label>
            <Textarea
              id="workbench-commit-message"
              autoFocus
              rows={4}
              value={message}
              onChange={e => {
                edited.current = true
                setMessage(e.target.value)
              }}
              placeholder={drafting ? t('workbench.commitDraftLoading') : undefined}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? 'workbench-commit-error' : undefined}
              className="font-mono text-xs"
            />
            <FieldError id="workbench-commit-error" error={error} />
            {keptCount === 0 && <p className="text-xs text-muted-foreground">{t('workbench.nothingKept')}</p>}
            {secrets && <p className="text-xs text-muted-foreground">{t('workbench.secretsHint')}</p>}
          </div>
          <div className="flex items-center justify-end gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              {t('common.cancel')}
            </Button>
            {secrets && (
              <Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => void commit(true)}>
                {t('workbench.commitAnyway')}
              </Button>
            )}
            <Button type="submit" size="sm" disabled={!message.trim() || keptCount === 0 || pending}>
              {pending ? t('workbench.committing') : t('workbench.commit')}
            </Button>
          </div>
        </form>
      </DialogPopup>
    </Dialog>
  )
}
