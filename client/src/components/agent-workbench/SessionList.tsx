import { Folder, FolderPlus, MoreHorizontal, Pencil, Plus, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useI18n } from '@/i18n'
import { workspaceLabel } from './workspace'
import { cn } from '@/lib/utils'
import type { AgentProject, AgentSession } from '@/lib/agent-api'

// Left rail of the workbench: sessions grouped under projects (or flat when
// there are no projects yet), with quick actions to organize, rename, or delete.

function SessionRow({
  session,
  selected,
  count,
  projects,
  onSelect,
  onRename,
  onMove,
  onDelete,
}: {
  session: AgentSession
  selected: boolean
  count?: number
  projects: AgentProject[]
  onSelect: () => void
  onRename: () => void
  onMove: (projectId: string) => void
  onDelete: () => void
}) {
  const { t } = useI18n()
  const countText = count ? (count === 1 ? t('workbench.fileCountOne') : t('workbench.fileCount', { count })) : null
  const busy = session.status === 'running' || session.status === 'waiting_approval' || session.status === 'waiting_answer'

  return (
    <li
      className={cn(
        'group flex items-center gap-1 rounded-lg pr-1 transition-colors',
        selected ? 'bg-muted text-foreground' : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
      )}
    >
      <button
        type="button"
        onClick={onSelect}
        aria-current={selected ? 'true' : undefined}
        className="flex min-w-0 flex-1 flex-col gap-0.5 px-2.5 py-2 text-left"
      >
        <span className="truncate text-sm font-medium text-foreground">
          {session.title || t('workbench.untitled')}
        </span>
        <span className="flex items-center gap-2 font-mono text-xs text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">{workspaceLabel(session, t)}</span>
          {countText && <span className="shrink-0 tabular-nums">{countText}</span>}
        </span>
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label={t('workbench.sessionActions')}
          className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-background/60 hover:text-foreground group-hover:opacity-100 data-popup-open:opacity-100 focus-visible:opacity-100"
        >
          <MoreHorizontal className="size-3.5" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-44">
          <DropdownMenuItem onClick={onRename}>
            <Pencil className="size-3.5" />
            {t('workbench.renameSession')}
          </DropdownMenuItem>
          {projects.length > 0 && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <Folder className="size-3.5" />
                {t('workbench.moveToProject')}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="w-44">
                {projects.map(p => (
                  <DropdownMenuItem
                    key={p.id}
                    disabled={session.projectId === p.id}
                    onClick={() => onMove(p.id)}
                  >
                    <Folder className="size-3.5" />
                    <span className="truncate">{p.name}</span>
                  </DropdownMenuItem>
                ))}
                {session.projectId && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onClick={() => onMove('')}>
                      {t('workbench.removeFromProject')}
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" disabled={busy} onClick={onDelete}>
            <Trash2 className="size-3.5" />
            {t('workbench.deleteSession')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  )
}

export function SessionList({
  sessions,
  projects,
  selectedId,
  counts,
  onSelect,
  onNew,
  onNewProject,
  onEditProject,
  onDeleteProject,
  onRenameSession,
  onMoveSession,
  onDeleteSession,
}: {
  sessions: AgentSession[]
  projects: AgentProject[]
  selectedId: string | null
  counts: Record<string, number | undefined>
  onSelect: (id: string) => void
  onNew: (projectId?: string) => void
  onNewProject: () => void
  onEditProject: (project: AgentProject) => void
  onDeleteProject: (project: AgentProject) => void
  onRenameSession: (session: AgentSession) => void
  onMoveSession: (session: AgentSession, projectId: string) => void
  onDeleteSession: (session: AgentSession) => void
}) {
  const { t } = useI18n()

  const projectIds = new Set(projects.map(p => p.id))
  const independent = sessions.filter(s => !s.projectId || !projectIds.has(s.projectId))

  const renderRows = (list: AgentSession[]) =>
    list.map(s => (
      <SessionRow
        key={s.id}
        session={s}
        selected={s.id === selectedId}
        count={counts[s.id]}
        projects={projects}
        onSelect={() => onSelect(s.id)}
        onRename={() => onRenameSession(s)}
        onMove={projectId => onMoveSession(s, projectId)}
        onDelete={() => onDeleteSession(s)}
      />
    ))

  return (
    <nav aria-label={t('workbench.sessions')} className="flex w-[260px] shrink-0 flex-col border-e">
      <div className="flex items-center gap-1.5 border-b border-border/40 px-3 py-2">
        <Button variant="outline" size="sm" onClick={() => onNew()} className="min-w-0 flex-1 justify-start">
          <Plus className="size-3.5" />
          {t('workbench.newSession')}
        </Button>
        <Button
          variant="outline"
          size="icon-sm"
          onClick={onNewProject}
          aria-label={t('workbench.newProject')}
          title={t('workbench.newProject')}
        >
          <FolderPlus className="size-3.5" />
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {projects.length === 0 ? (
          <ul className="space-y-0.5">{renderRows(sessions)}</ul>
        ) : (
          <div className="space-y-3">
            {projects.map(project => {
              const projectSessions = sessions.filter(s => s.projectId === project.id)
              return (
                <section key={project.id} className="space-y-1">
                  <div className="group flex items-center gap-1 px-2 py-1 text-xs font-medium text-muted-foreground">
                    <Folder className="size-3.5 shrink-0" />
                    <span className="min-w-0 flex-1 truncate text-foreground" title={project.repoPath || project.name}>
                      {project.name}
                    </span>
                    <button
                      type="button"
                      onClick={() => onNew(project.id)}
                      aria-label={t('workbench.newSessionInProject', { name: project.name })}
                      title={t('workbench.newSession')}
                      className="rounded p-0.5 text-muted-foreground opacity-0 transition-opacity hover:bg-muted hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100"
                    >
                      <Plus className="size-3" />
                    </button>
                    <DropdownMenu>
                      <DropdownMenuTrigger
                        aria-label={t('workbench.projectActions', { name: project.name })}
                        className="rounded p-0.5 text-muted-foreground opacity-0 transition-opacity hover:bg-muted hover:text-foreground group-hover:opacity-100 data-popup-open:opacity-100 focus-visible:opacity-100"
                      >
                        <MoreHorizontal className="size-3" />
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="w-40">
                        <DropdownMenuGroup>
                          <DropdownMenuLabel className="truncate">{project.name}</DropdownMenuLabel>
                        </DropdownMenuGroup>
                        <DropdownMenuItem onClick={() => onEditProject(project)}>
                          <Pencil className="size-3.5" />
                          {t('workbench.editProject')}
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem variant="destructive" onClick={() => onDeleteProject(project)}>
                          <Trash2 className="size-3.5" />
                          {t('workbench.deleteProject')}
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                  {projectSessions.length > 0 ? (
                    <ul className="space-y-0.5">{renderRows(projectSessions)}</ul>
                  ) : (
                    <p className="px-2.5 py-1 text-xs text-muted-foreground/70">{t('workbench.projectEmpty')}</p>
                  )}
                </section>
              )
            })}
            {independent.length > 0 && (
              <section className="space-y-1">
                <p className="px-2 py-1 text-xs font-medium text-muted-foreground">
                  {t('workbench.independentChats')}
                </p>
                <ul className="space-y-0.5">{renderRows(independent)}</ul>
              </section>
            )}
          </div>
        )}
      </div>
    </nav>
  )
}
