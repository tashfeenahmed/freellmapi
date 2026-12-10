import { useState, type FormEvent } from 'react'
import { useMutation } from '@tanstack/react-query'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogPopup, DialogTitle } from '@/components/ui/dialog'
import { FieldError } from '@/components/ui/field-error'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useI18n } from '@/i18n'
import { deleteAgentSession, updateAgentSession, type AgentSession } from '@/lib/agent-api'
import { isFolderSession } from './workspace'

export function RenameSessionDialog({
  open,
  session,
  onOpenChange,
  onRenamed,
}: {
  open: boolean
  session: AgentSession
  onOpenChange: (open: boolean) => void
  onRenamed: (updated: AgentSession) => void
}) {
  const { t } = useI18n()
  const [title, setTitle] = useState(session.title || '')

  const rename = useMutation({
    mutationFn: () => updateAgentSession(session.id, { title: title.trim() }),
    onSuccess: updated => {
      onRenamed(updated)
      onOpenChange(false)
    },
  })

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!title.trim() || rename.isPending) return
    rename.mutate()
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup maxWidth="max-w-sm">
        <DialogTitle>{t('workbench.renameSessionTitle')}</DialogTitle>
        <form onSubmit={submit} className="mt-4 space-y-4">
          <div className="space-y-1.5">
            <Label className="text-xs" htmlFor="workbench-rename-session">
              {t('workbench.sessionTitle')}
            </Label>
            <Input
              id="workbench-rename-session"
              autoFocus
              required
              value={title}
              onChange={e => setTitle(e.target.value)}
              maxLength={200}
            />
            <FieldError error={rename.isError ? (rename.error as Error).message : null} />
          </div>
          <div className="flex items-center justify-end gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" size="sm" disabled={!title.trim() || rename.isPending}>
              {rename.isPending ? t('common.saving') : t('workbench.saveRename')}
            </Button>
          </div>
        </form>
      </DialogPopup>
    </Dialog>
  )
}

export function DeleteSessionDialog({
  open,
  session,
  onOpenChange,
  onDeleted,
}: {
  open: boolean
  session: AgentSession
  onOpenChange: (open: boolean) => void
  onDeleted: (sessionId: string) => void
}) {
  const { t } = useI18n()
  const [deleteBranch, setDeleteBranch] = useState(false)
  const folder = isFolderSession(session)
  const hasWorktree = Boolean(session.worktreePath) && !folder

  const remove = useMutation({
    mutationFn: () => deleteAgentSession(session.id, hasWorktree && deleteBranch),
    onSuccess: () => {
      onDeleted(session.id)
      onOpenChange(false)
    },
  })

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup maxWidth="max-w-sm">
        <DialogTitle>{t('workbench.deleteSessionTitle')}</DialogTitle>
        <DialogDescription className="mt-1 text-xs">
          {folder
            ? t('workbench.deleteSessionFolderHint', { title: session.title || t('workbench.untitled') })
            : hasWorktree
              ? t('workbench.deleteSessionWorktreeHint', { title: session.title || t('workbench.untitled') })
              : t('workbench.deleteSessionChatHint', { title: session.title || t('workbench.untitled') })}
        </DialogDescription>
        <div className="mt-4 space-y-4">
          {hasWorktree && (
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <input
                type="checkbox"
                checked={deleteBranch}
                onChange={e => setDeleteBranch(e.target.checked)}
                className="size-3.5 rounded border-input accent-primary"
              />
              <span>{t('workbench.alsoDeleteBranch', { branch: session.branch })}</span>
            </label>
          )}
          <FieldError error={remove.isError ? (remove.error as Error).message : null} />
          <div className="flex items-center justify-end gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={remove.isPending}
              onClick={() => remove.mutate()}
            >
              {remove.isPending ? t('workbench.deleting') : t('workbench.deleteSessionConfirm')}
            </Button>
          </div>
        </div>
      </DialogPopup>
    </Dialog>
  )
}
