import { useState, type FormEvent } from 'react'
import { useMutation } from '@tanstack/react-query'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogPopup, DialogTitle } from '@/components/ui/dialog'
import { FieldError } from '@/components/ui/field-error'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useI18n } from '@/i18n'
import { createAgentSession, type AgentSession } from '@/lib/agent-api'

// Starts a session on a local repo. Mounted only while open, so every open
// starts empty. A refusal (not a git repo, path missing) stays in the dialog
// with the server's own words, next to the path that caused it.
export function NewSessionDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated: (session: AgentSession) => void
}) {
  const { t } = useI18n()
  const [repoPath, setRepoPath] = useState('')
  const [title, setTitle] = useState('')

  const create = useMutation({
    meta: { silenceToast: true },
    mutationFn: () => createAgentSession({ repoPath: repoPath.trim(), ...(title.trim() ? { title: title.trim() } : {}) }),
    onSuccess: session => {
      onCreated(session)
      onOpenChange(false)
    },
  })

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!repoPath.trim() || create.isPending) return
    create.mutate()
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup maxWidth="max-w-md">
        <DialogTitle>{t('workbench.newSession')}</DialogTitle>
        <DialogDescription className="mt-1 text-xs">{t('workbench.newSessionDescription')}</DialogDescription>
        <form onSubmit={submit} className="mt-4 space-y-4">
          <div className="space-y-1.5">
            <Label className="text-xs" htmlFor="workbench-repo-path">{t('workbench.repoPath')}</Label>
            <Input
              id="workbench-repo-path"
              autoFocus
              required
              value={repoPath}
              onChange={e => setRepoPath(e.target.value)}
              placeholder={t('workbench.repoPathPlaceholder')}
              aria-invalid={create.isError || undefined}
              aria-describedby={create.isError ? 'workbench-repo-path-error' : undefined}
              className="font-mono text-xs"
            />
            <FieldError id="workbench-repo-path-error" error={create.isError ? (create.error as Error).message : null} />
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs" htmlFor="workbench-session-title">{t('workbench.sessionTitle')}</Label>
            <Input
              id="workbench-session-title"
              value={title}
              onChange={e => setTitle(e.target.value)}
              placeholder={t('workbench.sessionTitlePlaceholder')}
            />
          </div>
          <div className="flex items-center justify-end gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" size="sm" disabled={!repoPath.trim() || create.isPending}>
              {create.isPending ? t('workbench.creating') : t('workbench.create')}
            </Button>
          </div>
        </form>
      </DialogPopup>
    </Dialog>
  )
}
