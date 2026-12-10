import { useState, type FormEvent } from 'react'
import { useMutation } from '@tanstack/react-query'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogPopup, DialogTitle } from '@/components/ui/dialog'
import { FieldError } from '@/components/ui/field-error'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useI18n } from '@/i18n'
import { createAgentProject, updateAgentProject, type AgentProject } from '@/lib/agent-api'

// Creates a project folder to group sessions and optionally remember a default
// local git repository path, or edits an existing project.

export function ProjectDialog({
  open,
  project,
  onOpenChange,
  onSaved,
}: {
  open: boolean
  project?: AgentProject | null
  onOpenChange: (open: boolean) => void
  onSaved: (project: AgentProject) => void
}) {
  const { t } = useI18n()
  const [name, setName] = useState(project?.name ?? '')
  const [repoPath, setRepoPath] = useState(project?.repoPath ?? '')
  const editing = Boolean(project)

  const save = useMutation({
    mutationFn: () =>
      editing && project
        ? updateAgentProject(project.id, { name: name.trim(), repoPath: repoPath.trim() })
        : createAgentProject({
            name: name.trim(),
            ...(repoPath.trim() ? { repoPath: repoPath.trim() } : {}),
          }),
    onSuccess: saved => {
      onSaved(saved)
      onOpenChange(false)
    },
  })

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!name.trim() || save.isPending) return
    save.mutate()
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup maxWidth="max-w-md">
        <DialogTitle>{editing ? t('workbench.editProjectTitle') : t('workbench.newProjectTitle')}</DialogTitle>
        <DialogDescription className="mt-1 text-xs">{t('workbench.projectDescription')}</DialogDescription>
        <form onSubmit={submit} className="mt-4 space-y-4">
          <div className="space-y-1.5">
            <Label className="text-xs" htmlFor="workbench-project-name">
              {t('workbench.projectName')}
            </Label>
            <Input
              id="workbench-project-name"
              autoFocus
              required
              value={name}
              onChange={e => setName(e.target.value)}
              placeholder={t('workbench.projectNamePlaceholder')}
              maxLength={200}
            />
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs" htmlFor="workbench-project-repo">
              {t('workbench.projectRepoOptional')}
            </Label>
            <Input
              id="workbench-project-repo"
              value={repoPath}
              onChange={e => setRepoPath(e.target.value)}
              placeholder={t('workbench.repoPathPlaceholder')}
              aria-invalid={save.isError || undefined}
              aria-describedby={save.isError ? 'workbench-project-error' : undefined}
              className="font-mono text-xs"
            />
            <FieldError id="workbench-project-error" error={save.isError ? (save.error as Error).message : null} />
          </div>
          <div className="flex items-center justify-end gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" size="sm" disabled={!name.trim() || save.isPending}>
              {save.isPending
                ? t('common.saving')
                : editing
                  ? t('workbench.saveProject')
                  : t('workbench.createProject')}
            </Button>
          </div>
        </form>
      </DialogPopup>
    </Dialog>
  )
}
