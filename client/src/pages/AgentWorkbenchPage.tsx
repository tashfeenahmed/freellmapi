import { useId, useState } from 'react'
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { Folder, FolderGit2, Pencil, ShieldCheck, Trash2, TriangleAlert } from 'lucide-react'
import { AttachRepoDialog } from '@/components/agent-workbench/AttachRepoDialog'
import { ChangesPanel } from '@/components/agent-workbench/ChangesPanel'
import { folderName, isFolderSession, workspaceLabel } from '@/components/agent-workbench/workspace'
import { GuardrailsDialog } from '@/components/agent-workbench/GuardrailsDialog'
import { Conversation } from '@/components/agent-workbench/Conversation'
import { ModelSelector } from '@/components/agent-workbench/ModelSelector'
import { NewSessionDialog } from '@/components/agent-workbench/NewSessionDialog'
import { ProjectDialog } from '@/components/agent-workbench/ProjectDialog'
import { DeleteSessionDialog, RenameSessionDialog } from '@/components/agent-workbench/SessionDialogs'
import { SessionList } from '@/components/agent-workbench/SessionList'
import { ViewSwitch } from '@/components/agent-workbench/ViewSwitch'
import { WorkbenchUnavailable } from '@/components/agent-workbench/WorkbenchUnavailable'
import { WorkbenchEventsProvider } from '@/components/agent-workbench/WorkbenchEventsProvider'
import { useWorkbenchLayout, type WorkbenchTab } from '@/components/agent-workbench/workbench-layout'
import { EmptyState } from '@/components/empty-state'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogPopup, DialogTitle } from '@/components/ui/dialog'
import { Switch } from '@/components/ui/switch'
import { useI18n } from '@/i18n'
import {
  deleteAgentProject,
  getAgentStatus,
  getChanges,
  listAgentProjects,
  listAgentSessions,
  updateAgentSession,
  type AgentEvent,
  type AgentProject,
  type AgentSession,
} from '@/lib/agent-api'

// The agent workbench: sessions | the selected session's conversation | its
// Changes. Full-bleed like the Playground; every lucide glyph at stroke 1.5.

export default function AgentWorkbenchPage() {
  const { t } = useI18n()
  const status = useQuery({ queryKey: ['agent', 'status'], queryFn: getAgentStatus })

  if (status.isError) {
    return <p className="p-6 text-sm text-muted-foreground">{t('workbench.statusFailed')}</p>
  }
  if (!status.data) return null
  const { enabled, local, gitAvailable } = status.data
  if (!enabled || !local || !gitAvailable) return <WorkbenchUnavailable status={status.data} />
  return <Workbench />
}

/**
 * Uncommitted file count per session. A `changes` event is newer than the last
 * fetch until the next fetch (or a panel writing a fresh change set into the
 * cache) lands; whichever is newer wins.
 */
function useChangeCounts(sessions: AgentSession[], live: Record<string, { count: number; at: number }>) {
  const results = useQueries({
    queries: sessions.map(s => ({
      queryKey: ['agent', 'changes', s.id],
      queryFn: () => getChanges(s.id),
      enabled: Boolean(s.worktreePath),
    })),
  })
  const counts: Record<string, number | undefined> = {}
  sessions.forEach((s, i) => {
    if (!s.worktreePath) return
    const fetched = results[i]
    const event = live[s.id]
    counts[s.id] = event && (!fetched.data || event.at >= fetched.dataUpdatedAt)
      ? event.count
      : fetched.data?.uncommitted.length
  })
  return counts
}

/** The `?session=` of the address, removed once read so a reload keeps the user's own choice. */
function sessionFromUrl(): string | null {
  const url = new URL(window.location.href)
  const id = url.searchParams.get('session')
  if (!id) return null
  url.searchParams.delete('session')
  window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash)
  return id
}

function Workbench() {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const layout = useWorkbenchLayout()
  const { data: sessions = [] } = useQuery({ queryKey: ['agent', 'sessions'], queryFn: listAgentSessions })
  const { data: projects = [] } = useQuery({
    queryKey: ['agent', 'projects'],
    queryFn: () => (listAgentProjects ? listAgentProjects() : Promise.resolve([])),
    retry: false,
  })
  // A link can name the session to open (the Playground's handover does).
  const [selectedId, setSelectedId] = useState<string | null>(() => sessionFromUrl())
  const [newOpen, setNewOpen] = useState(false)
  const [newProjectId, setNewProjectId] = useState('')
  const [projectDialog, setProjectDialog] = useState<{ open: boolean; project?: AgentProject | null }>({ open: false })
  const [renameTarget, setRenameTarget] = useState<AgentSession | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<AgentSession | null>(null)
  const [deleteProjectTarget, setDeleteProjectTarget] = useState<AgentProject | null>(null)
  const [attachSessionId, setAttachSessionId] = useState<string | null>(null)
  const [live, setLive] = useState<Record<string, { count: number; at: number }>>({})

  const selected = sessions.find(s => s.id === selectedId) ?? sessions[0] ?? null
  const sessionId = selected?.id ?? null
  const hasWorktree = Boolean(selected?.worktreePath)
  const selectedProject = selected?.projectId ? projects.find(p => p.id === selected.projectId) ?? null : null
  const attachTarget = attachSessionId ? sessions.find(s => s.id === attachSessionId) ?? null : null
  const attachDefaultRepo = attachTarget?.projectId
    ? projects.find(p => p.id === attachTarget.projectId)?.repoPath ?? ''
    : ''

  // The page's one event stream for the selected session; the panels subscribe to it.
  const onEvent = (e: AgentEvent) => {
    if (!sessionId) return
    // The header and the list read the status from the cached list, which is
    // fetched rarely: keep it in step, or a finished turn would leave Delete
    // and Attach repo disabled until the next refetch.
    if (e.type === 'status') {
      queryClient.setQueryData<AgentSession[]>(['agent', 'sessions'], old =>
        old?.map(s => (s.id === sessionId && s.status !== e.status ? { ...s, status: e.status } : s)),
      )
      return
    }
    if (e.type !== 'changes') return
    setLive(prev => ({ ...prev, [sessionId]: { count: e.count, at: Date.now() } }))
  }
  const counts = useChangeCounts(sessions, live)
  const changeCount = (sessionId && counts[sessionId]) || 0

  const patchSessionCache = (updated: AgentSession) => {
    queryClient.setQueryData<AgentSession[]>(['agent', 'sessions'], old =>
      old?.map(s => (s.id === updated.id ? updated : s)),
    )
    void queryClient.invalidateQueries({ queryKey: ['agent', 'sessions'] })
  }

  const onCreated = (session: AgentSession) => {
    queryClient.setQueryData<AgentSession[]>(['agent', 'sessions'], old => [session, ...(old ?? []).filter(s => s.id !== session.id)])
    void queryClient.invalidateQueries({ queryKey: ['agent', 'sessions'] })
    setSelectedId(session.id)
  }

  const onAttached = (updated: AgentSession) => {
    patchSessionCache(updated)
    void queryClient.invalidateQueries({ queryKey: ['agent', 'changes', updated.id] })
  }

  const onDeletedSession = (id: string) => {
    queryClient.setQueryData<AgentSession[]>(['agent', 'sessions'], old => old?.filter(s => s.id !== id))
    if (selectedId === id) setSelectedId(null)
    void queryClient.invalidateQueries({ queryKey: ['agent', 'sessions'] })
  }

  const onSavedProject = (project: AgentProject) => {
    queryClient.setQueryData<AgentProject[]>(['agent', 'projects'], old => {
      const rest = (old ?? []).filter(p => p.id !== project.id)
      return [project, ...rest]
    })
    void queryClient.invalidateQueries({ queryKey: ['agent', 'projects'] })
  }

  const moveSession = async (session: AgentSession, projectId: string) => {
    const updated = await updateAgentSession(session.id, { projectId })
    patchSessionCache(updated)
  }

  const removeProject = useMutation({
    mutationFn: (id: string) => deleteAgentProject(id),
    onSuccess: (_res, id) => {
      queryClient.setQueryData<AgentProject[]>(['agent', 'projects'], old => old?.filter(p => p.id !== id))
      queryClient.setQueryData<AgentSession[]>(['agent', 'sessions'], old =>
        old?.map(s => (s.projectId === id ? { ...s, projectId: '' } : s)),
      )
      setDeleteProjectTarget(null)
      void queryClient.invalidateQueries({ queryKey: ['agent', 'projects'] })
      void queryClient.invalidateQueries({ queryKey: ['agent', 'sessions'] })
    },
  })

  const openNewSession = (projectId = '') => {
    setNewProjectId(projectId)
    setNewOpen(true)
  }

  const tabs = hasWorktree && layout.view === 'tabs'

  return (
    <WorkbenchEventsProvider sessionId={sessionId} onEvent={onEvent}>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden [&_svg]:stroke-[1.5]">
        <div className="flex h-12 shrink-0 items-center gap-3 border-b px-3">
          <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
            {selected ? workspaceLabel(selected, t) : ''}
          </span>
          {(!selected || hasWorktree) && (
            <ViewSwitch
              view={layout.view}
              onViewChange={layout.setView}
              forcedTabs={layout.forcedTabs}
              changesOpen={layout.changesOpen}
              onChangesOpenChange={layout.setChangesOpen}
              changeCount={changeCount}
            />
          )}
        </div>

        <div className="flex min-h-0 flex-1">
          <SessionList
            sessions={sessions}
            projects={projects}
            selectedId={sessionId}
            counts={counts}
            onSelect={setSelectedId}
            onNew={pid => openNewSession(pid ?? '')}
            onNewProject={() => setProjectDialog({ open: true, project: null })}
            onEditProject={project => setProjectDialog({ open: true, project })}
            onDeleteProject={setDeleteProjectTarget}
            onRenameSession={setRenameTarget}
            onMoveSession={(s, projectId) => void moveSession(s, projectId)}
            onDeleteSession={setDeleteTarget}
          />

          {!selected ? (
            <div className="flex min-w-0 flex-1 items-center justify-center p-6">
              <EmptyState
                icon={FolderGit2}
                title={t('workbench.noSessions')}
                description={t('workbench.noSessionsHint')}
                action={<Button size="sm" onClick={() => openNewSession()}>{t('workbench.newSession')}</Button>}
                className="w-full max-w-md"
              />
            </div>
          ) : (
            <>
              {/* The Conversation keeps its place in the tree in both views, so
                  switching views or tabs never remounts it; an inactive tab is
                  hidden, not unmounted. */}
              <div className="flex min-w-0 flex-1 flex-col">
                <SessionHeader
                  session={selected}
                  project={selectedProject}
                  onAttachRepo={() => setAttachSessionId(selected.id)}
                  onRename={() => setRenameTarget(selected)}
                  onDelete={() => setDeleteTarget(selected)}
                  onSessionUpdated={patchSessionCache}
                />
                {tabs && <PanelTabs tab={layout.tab} onTabChange={layout.setTab} changeCount={changeCount} />}
                <div
                  role={tabs ? 'tabpanel' : undefined}
                  hidden={tabs && layout.tab !== 'conversation'}
                  className="flex min-h-0 flex-1 flex-col"
                >
                  <Conversation sessionId={selected.id} hasWorktree={hasWorktree} />
                </div>
                {tabs && (
                  <div role="tabpanel" hidden={layout.tab !== 'changes'} className="flex min-h-0 flex-1 flex-col overflow-y-auto">
                    <ChangesPanel sessionId={selected.id} folder={isFolderSession(selected)} root={selected.worktreePath} />
                  </div>
                )}
              </div>
              {hasWorktree && !tabs && layout.changesOpen && (
                <aside aria-label={t('workbench.changes')} className="flex w-[360px] shrink-0 flex-col overflow-y-auto border-s">
                  <ChangesPanel sessionId={selected.id} folder={isFolderSession(selected)} root={selected.worktreePath} />
                </aside>
              )}
            </>
          )}
        </div>

        {newOpen && (
          <NewSessionDialog
            open
            projects={projects}
            initialProjectId={newProjectId}
            onOpenChange={setNewOpen}
            onCreated={onCreated}
          />
        )}
        {projectDialog.open && (
          <ProjectDialog
            open
            project={projectDialog.project}
            onOpenChange={open => { if (!open) setProjectDialog({ open: false }) }}
            onSaved={onSavedProject}
          />
        )}
        {renameTarget && (
          <RenameSessionDialog
            open
            session={renameTarget}
            onOpenChange={open => { if (!open) setRenameTarget(null) }}
            onRenamed={patchSessionCache}
          />
        )}
        {deleteTarget && (
          <DeleteSessionDialog
            open
            session={deleteTarget}
            onOpenChange={open => { if (!open) setDeleteTarget(null) }}
            onDeleted={onDeletedSession}
          />
        )}
        {deleteProjectTarget && (
          <Dialog open onOpenChange={open => { if (!open) setDeleteProjectTarget(null) }}>
            <DialogPopup maxWidth="max-w-sm">
              <DialogTitle>{t('workbench.deleteProjectTitle')}</DialogTitle>
              <DialogDescription className="mt-1 text-xs">
                {t('workbench.deleteProjectHint', { name: deleteProjectTarget.name })}
              </DialogDescription>
              <div className="mt-4 flex items-center justify-end gap-2">
                <Button type="button" variant="outline" size="sm" onClick={() => setDeleteProjectTarget(null)}>
                  {t('common.cancel')}
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  disabled={removeProject.isPending}
                  onClick={() => removeProject.mutate(deleteProjectTarget.id)}
                >
                  {removeProject.isPending ? t('workbench.deleting') : t('workbench.deleteProjectConfirm')}
                </Button>
              </div>
            </DialogPopup>
          </Dialog>
        )}
        {attachSessionId && (
          <AttachRepoDialog
            open
            sessionId={attachSessionId}
            defaultRepoPath={attachDefaultRepo}
            onOpenChange={open => { if (!open) setAttachSessionId(null) }}
            onAttached={onAttached}
          />
        )}
      </div>
    </WorkbenchEventsProvider>
  )
}

function SessionHeader({
  session,
  project,
  onAttachRepo,
  onRename,
  onDelete,
  onSessionUpdated,
}: {
  session: AgentSession
  project: AgentProject | null
  onAttachRepo: () => void
  onRename: () => void
  onDelete: () => void
  onSessionUpdated: (updated: AgentSession) => void
}) {
  const { t } = useI18n()
  const hasWorktree = Boolean(session.worktreePath)
  const busy = session.status === 'running' || session.status === 'waiting_approval' || session.status === 'waiting_answer'
  const [modelPending, setModelPending] = useState(false)
  const [guardrailsOpen, setGuardrailsOpen] = useState(false)

  const changeModel = async (model: string) => {
    setModelPending(true)
    try {
      const updated = await updateAgentSession(session.id, { model })
      onSessionUpdated(updated)
    } finally {
      setModelPending(false)
    }
  }

  return (
    <div className="shrink-0 space-y-1 border-b border-border/40 px-4 py-2.5">
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-w-0 items-center gap-2">
            <p className="truncate text-sm font-medium">{session.title || t('workbench.untitled')}</p>
            {project && (
              <Badge variant="secondary" className="h-5 shrink-0 gap-1 px-1.5 text-[11px] font-normal">
                <Folder className="size-3" />
                {project.name}
              </Badge>
            )}
            <button
              type="button"
              onClick={onRename}
              aria-label={t('workbench.renameSession')}
              title={t('workbench.renameSession')}
              className="rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <Pencil className="size-3" />
            </button>
          </div>
          <p className="text-xs text-muted-foreground">
            {isFolderSession(session)
              ? <span title={session.worktreePath}>{t('workbench.folderSubtitle', { path: folderName(session.worktreePath) })}</span>
              : hasWorktree
                ? t('workbench.basedOn', { sha: session.baseCommit.slice(0, 7) })
                : t('workbench.chatSubtitle')}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <ModelSelector
            value={session.model}
            onChange={m => void changeModel(m)}
            disabled={busy || modelPending}
          />
          {hasWorktree ? (
            <>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setGuardrailsOpen(true)}
                title={t('workbench.guardrailsHint')}
                className="shrink-0 text-muted-foreground"
              >
                <ShieldCheck className="size-3.5" strokeWidth={1.5} />
                {t('workbench.guardrails')}
              </Button>
              <AllowCommandsSwitch session={session} />
            </>
          ) : (
            <Button variant="outline" size="sm" disabled={busy} onClick={onAttachRepo} className="shrink-0">
              <FolderGit2 className="size-3.5" />
              {t('workbench.attachRepo')}
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon-sm"
            disabled={busy}
            onClick={onDelete}
            aria-label={t('workbench.deleteSession')}
            title={t('workbench.deleteSession')}
          >
            <Trash2 className="size-3.5" />
          </Button>
        </div>
      </div>
      {session.worktreeMissing && (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <TriangleAlert className="size-3.5 shrink-0" />
          {t('workbench.worktreeMissing')}
        </p>
      )}
      {hasWorktree && !session.worktreeMissing && (session.depsMissing ?? !session.hasNodeModules) && (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <TriangleAlert className="size-3.5 shrink-0" />
          {t('workbench.depsMissing')}
        </p>
      )}
      {hasWorktree && session.allowCommands && (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <TriangleAlert className="size-3.5 shrink-0" />
          {t('workbench.allowCommandsWarning')}
        </p>
      )}
      {guardrailsOpen && <GuardrailsDialog sessionId={session.id} onOpenChange={setGuardrailsOpen} />}
    </div>
  )
}

/** "Run commands without asking": PATCHes the session and updates the cached list. */
function AllowCommandsSwitch({ session }: { session: AgentSession }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const labelId = useId()
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)

  const patchCache = (next: AgentSession) =>
    queryClient.setQueryData<AgentSession[]>(['agent', 'sessions'], old => old?.map(s => (s.id === next.id ? next : s)))

  const onChange = async (allowCommands: boolean) => {
    setPending(true)
    setFailed(false)
    patchCache({ ...session, allowCommands })
    try {
      patchCache(await updateAgentSession(session.id, { allowCommands }))
    } catch {
      patchCache(session)
      setFailed(true)
    } finally {
      setPending(false)
    }
  }

  return (
    <div className="flex shrink-0 flex-col items-end gap-1 pt-0.5">
      <label className="flex items-center gap-2 text-xs text-muted-foreground">
        <span id={labelId}>{t('workbench.allowCommands')}</span>
        <Switch
          size="sm"
          aria-labelledby={labelId}
          checked={session.allowCommands}
          disabled={pending}
          onCheckedChange={v => void onChange(v)}
        />
      </label>
      {failed && <p role="alert" className="text-xs text-destructive">{t('workbench.allowCommandsFailed')}</p>}
    </div>
  )
}

function PanelTabs({
  tab,
  onTabChange,
  changeCount,
}: {
  tab: WorkbenchTab
  onTabChange: (tab: WorkbenchTab) => void
  changeCount: number
}) {
  const { t } = useI18n()
  const tabs: { value: WorkbenchTab; label: string }[] = [
    { value: 'conversation', label: t('workbench.conversation') },
    { value: 'changes', label: t('workbench.changes') },
  ]
  return (
    <div role="tablist" aria-label={t('workbench.panels')} className="flex shrink-0 gap-1 border-b border-border/40 px-3 py-2">
      {tabs.map(o => (
        <button
          key={o.value}
          type="button"
          role="tab"
          aria-selected={tab === o.value}
          onClick={() => onTabChange(o.value)}
          className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs transition-colors ${
            tab === o.value ? 'bg-muted font-medium text-foreground' : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'
          }`}
        >
          {o.label}
          {o.value === 'changes' && changeCount > 0 && (
            <Badge variant="secondary" className="h-4 px-1.5 text-[10px] tabular-nums">{changeCount}</Badge>
          )}
        </button>
      ))}
    </div>
  )
}
