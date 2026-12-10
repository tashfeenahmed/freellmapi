import { useState, type FormEvent } from 'react'
import { useMutation } from '@tanstack/react-query'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogPopup, DialogTitle } from '@/components/ui/dialog'
import { FieldError } from '@/components/ui/field-error'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useI18n } from '@/i18n'
import { createAgentSession, type AgentProject, type AgentSession } from '@/lib/agent-api'
import { ModelSelector } from './ModelSelector'

// Starts a session, either as an independent chat stored locally or inside a
// dedicated git worktree when a repository path is provided. Mounted only while
// open so a closed dialog carries no stale input or error into the next launch.

export function NewSessionDialog({
  open,
  projects = [],
  initialProjectId = '',
  onOpenChange,
  onCreated,
}: {
  open: boolean
  projects?: AgentProject[]
  initialProjectId?: string
  onOpenChange: (open: boolean) => void
  onCreated: (session: AgentSession) => void
}) {
  const { t } = useI18n()
  const initialProj = projects.find(p => p.id === initialProjectId)
  const [projectId, setProjectId] = useState(initialProjectId)
  const [repoPath, setRepoPath] = useState(initialProj?.repoPath ?? '')
  const [repoTouched, setRepoTouched] = useState(false)
  const [title, setTitle] = useState('')
  const [model, setModel] = useState('auto')

  const create = useMutation({
    mutationFn: () =>
      createAgentSession({
        ...(repoPath.trim() ? { repoPath: repoPath.trim() } : {}),
        ...(projectId ? { projectId } : {}),
        ...(title.trim() ? { title: title.trim() } : {}),
        ...(model && model !== 'auto' ? { model } : {}),
      }),
    onSuccess: session => {
      onCreated(session)
      onOpenChange(false)
    },
  })

  const onProjectChange = (next: string | null) => {
    const id = next ?? ''
    setProjectId(id)
    if (!repoTouched) {
      const proj = projects.find(p => p.id === id)
      setRepoPath(proj?.repoPath ?? '')
    }
  }

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (create.isPending) return
    create.mutate()
  }

  const hasRepo = repoPath.trim().length > 0
  const selectedProjectName = projects.find(p => p.id === projectId)?.name ?? t('workbench.noProject')

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup maxWidth="max-w-md">
        <DialogTitle>{t('workbench.newSession')}</DialogTitle>
        <DialogDescription className="mt-1 text-xs">{t('workbench.newSessionDescriptionOptional')}</DialogDescription>
        <form onSubmit={submit} className="mt-4 space-y-4">
          {projects.length > 0 && (
            <div className="space-y-1.5">
              <Label className="text-xs" htmlFor="workbench-session-project">{t('workbench.projectLabel')}</Label>
              <Select value={projectId} onValueChange={onProjectChange}>
                <SelectTrigger id="workbench-session-project" size="sm" className="w-full">
                  <SelectValue>{selectedProjectName}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="">{t('workbench.noProject')}</SelectItem>
                  {projects.map(p => (
                    <SelectItem key={p.id} value={p.id}>
                      {p.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          <div className="space-y-1.5">
            <Label className="text-xs" htmlFor="workbench-repo-path">{t('workbench.repoPathOptional')}</Label>
            <Input
              id="workbench-repo-path"
              autoFocus
              value={repoPath}
              onChange={e => {
                setRepoTouched(true)
                setRepoPath(e.target.value)
              }}
              placeholder={t('workbench.repoPathPlaceholder')}
              aria-invalid={create.isError || undefined}
              aria-describedby={create.isError ? 'workbench-new-session-error' : undefined}
              className="font-mono text-xs"
            />
            <FieldError id="workbench-new-session-error" error={create.isError ? (create.error as Error).message : null} />
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label className="text-xs" htmlFor="workbench-session-title">{t('workbench.sessionTitle')}</Label>
              <Input
                id="workbench-session-title"
                value={title}
                onChange={e => setTitle(e.target.value)}
                placeholder={t('workbench.sessionTitlePlaceholder')}
                maxLength={200}
              />
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs" htmlFor="workbench-session-model">{t('workbench.model')}</Label>
              <ModelSelector
                id="workbench-session-model"
                value={model}
                onChange={setModel}
                className="h-8 w-full font-mono text-xs"
              />
            </div>
          </div>
          <div className="flex items-center justify-end gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" size="sm" disabled={create.isPending}>
              {create.isPending
                ? t('workbench.creating')
                : hasRepo
                  ? t('workbench.create')
                  : t('workbench.createChat')}
            </Button>
          </div>
        </form>
      </DialogPopup>
    </Dialog>
  )
}
