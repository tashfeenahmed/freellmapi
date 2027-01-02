import { useState, type FormEvent } from 'react'
import { useMutation } from '@tanstack/react-query'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogPopup, DialogTitle } from '@/components/ui/dialog'
import { FieldError } from '@/components/ui/field-error'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useI18n } from '@/i18n'
import { attachAgentRepo, type AgentSession } from '@/lib/agent-api'

// Moves an independent chat session into a local git worktree so the agent
// can inspect and edit files while keeping prior conversation history.

export function AttachRepoDialog({
  open,
  sessionId,
  defaultRepoPath = '',
  onOpenChange,
  onAttached,
}: {
  open: boolean
  sessionId: string
  defaultRepoPath?: string
  onOpenChange: (open: boolean) => void
  onAttached: (session: AgentSession) => void
}) {
  const { t } = useI18n()
  const [repoPath, setRepoPath] = useState(defaultRepoPath)

  const attach = useMutation({
    mutationFn: () => attachAgentRepo(sessionId, repoPath.trim()),
    onSuccess: session => {
      onAttached(session)
      onOpenChange(false)
    },
  })

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!repoPath.trim() || attach.isPending) return
    attach.mutate()
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup maxWidth="max-w-md">
        <DialogTitle>{t('workbench.attachRepoTitle')}</DialogTitle>
        <DialogDescription className="mt-1 text-xs">{t('workbench.attachRepoDescription')}</DialogDescription>
        <form onSubmit={submit} className="mt-4 space-y-4">
          <div className="space-y-1.5">
            <Label className="text-xs" htmlFor="workbench-attach-repo-path">{t('workbench.repoPath')}</Label>
            <Input
              id="workbench-attach-repo-path"
              autoFocus
              required
              value={repoPath}
              onChange={e => setRepoPath(e.target.value)}
              placeholder={t('workbench.repoPathPlaceholder')}
              aria-invalid={attach.isError || undefined}
              aria-describedby={attach.isError ? 'workbench-attach-repo-error' : undefined}
              className="font-mono text-xs"
            />
            <FieldError id="workbench-attach-repo-error" error={attach.isError ? (attach.error as Error).message : null} />
          </div>
          <div className="flex items-center justify-end gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" size="sm" disabled={!repoPath.trim() || attach.isPending}>
              {attach.isPending ? t('workbench.attaching') : t('workbench.attachRepoConfirm')}
            </Button>
          </div>
        </form>
      </DialogPopup>
    </Dialog>
  )
}
