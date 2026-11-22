import { useId, useState } from 'react'
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { FolderGit2, TriangleAlert } from 'lucide-react'
import { ChangesPanel } from '@/components/agent-workbench/ChangesPanel'
import { Conversation } from '@/components/agent-workbench/Conversation'
import { NewSessionDialog } from '@/components/agent-workbench/NewSessionDialog'
import { SessionList } from '@/components/agent-workbench/SessionList'
import { ViewSwitch } from '@/components/agent-workbench/ViewSwitch'
import { WorkbenchUnavailable } from '@/components/agent-workbench/WorkbenchUnavailable'
import { WorkbenchEventsProvider } from '@/components/agent-workbench/WorkbenchEventsProvider'
import { useWorkbenchLayout, type WorkbenchTab } from '@/components/agent-workbench/workbench-layout'
import { EmptyState } from '@/components/empty-state'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { useI18n } from '@/i18n'
import {
  getAgentStatus,
  getChanges,
  listAgentSessions,
  updateAgentSession,
  type AgentEvent,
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
    queries: sessions.map(s => ({ queryKey: ['agent', 'changes', s.id], queryFn: () => getChanges(s.id) })),
  })
  const counts: Record<string, number | undefined> = {}
  sessions.forEach((s, i) => {
    const fetched = results[i]
    const event = live[s.id]
    counts[s.id] = event && (!fetched.data || event.at >= fetched.dataUpdatedAt)
      ? event.count
      : fetched.data?.uncommitted.length
  })
  return counts
}

function Workbench() {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const layout = useWorkbenchLayout()
  const { data: sessions = [] } = useQuery({ queryKey: ['agent', 'sessions'], queryFn: listAgentSessions })
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [newOpen, setNewOpen] = useState(false)
  const [live, setLive] = useState<Record<string, { count: number; at: number }>>({})

  const selected = sessions.find(s => s.id === selectedId) ?? sessions[0] ?? null
  const sessionId = selected?.id ?? null

  // The page's one event stream for the selected session; the panels subscribe to it.
  const onEvent = (e: AgentEvent) => {
    if (e.type !== 'changes' || !sessionId) return
    setLive(prev => ({ ...prev, [sessionId]: { count: e.count, at: Date.now() } }))
  }
  const counts = useChangeCounts(sessions, live)
  const changeCount = (sessionId && counts[sessionId]) || 0

  const onCreated = (session: AgentSession) => {
    queryClient.setQueryData<AgentSession[]>(['agent', 'sessions'], old => [session, ...(old ?? []).filter(s => s.id !== session.id)])
    void queryClient.invalidateQueries({ queryKey: ['agent', 'sessions'] })
    setSelectedId(session.id)
  }

  const tabs = layout.view === 'tabs'

  return (
    <WorkbenchEventsProvider sessionId={sessionId} onEvent={onEvent}>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden [&_svg]:stroke-[1.5]">
        <div className="flex h-12 shrink-0 items-center gap-3 border-b px-3">
          <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">{selected?.branch}</span>
          <ViewSwitch
            view={layout.view}
            onViewChange={layout.setView}
            forcedTabs={layout.forcedTabs}
            changesOpen={layout.changesOpen}
            onChangesOpenChange={layout.setChangesOpen}
            changeCount={changeCount}
          />
        </div>

        <div className="flex min-h-0 flex-1">
          <SessionList
            sessions={sessions}
            selectedId={sessionId}
            counts={counts}
            onSelect={setSelectedId}
            onNew={() => setNewOpen(true)}
          />

          {!selected ? (
            <div className="flex min-w-0 flex-1 items-center justify-center p-6">
              <EmptyState
                icon={FolderGit2}
                title={t('workbench.noSessions')}
                description={t('workbench.noSessionsHint')}
                action={<Button size="sm" onClick={() => setNewOpen(true)}>{t('workbench.newSession')}</Button>}
                className="w-full max-w-md"
              />
            </div>
          ) : (
            <>
              {/* The Conversation keeps its place in the tree in both views, so
                  switching views or tabs never remounts it; an inactive tab is
                  hidden, not unmounted. */}
              <div className="flex min-w-0 flex-1 flex-col">
                <SessionHeader session={selected} />
                {tabs && <PanelTabs tab={layout.tab} onTabChange={layout.setTab} changeCount={changeCount} />}
                <div
                  role={tabs ? 'tabpanel' : undefined}
                  hidden={tabs && layout.tab !== 'conversation'}
                  className="flex min-h-0 flex-1 flex-col"
                >
                  <Conversation sessionId={selected.id} />
                </div>
                {tabs && (
                  <div role="tabpanel" hidden={layout.tab !== 'changes'} className="flex min-h-0 flex-1 flex-col overflow-y-auto">
                    <ChangesPanel sessionId={selected.id} />
                  </div>
                )}
              </div>
              {!tabs && layout.changesOpen && (
                <aside aria-label={t('workbench.changes')} className="flex w-[360px] shrink-0 flex-col overflow-y-auto border-s">
                  <ChangesPanel sessionId={selected.id} />
                </aside>
              )}
            </>
          )}
        </div>

        {newOpen && <NewSessionDialog open onOpenChange={setNewOpen} onCreated={onCreated} />}
      </div>
    </WorkbenchEventsProvider>
  )
}

function SessionHeader({ session }: { session: AgentSession }) {
  const { t } = useI18n()
  return (
    <div className="shrink-0 space-y-1 border-b border-border/40 px-4 py-2.5">
      <div className="flex items-start gap-4">
        <div className="min-w-0 flex-1 space-y-1">
          <p className="truncate text-sm font-medium">{session.title || t('workbench.untitled')}</p>
          <p className="text-xs text-muted-foreground">{t('workbench.basedOn', { sha: session.baseCommit.slice(0, 7) })}</p>
        </div>
        <AllowCommandsSwitch session={session} />
      </div>
      {!session.hasNodeModules && (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <TriangleAlert className="size-3.5 shrink-0" />
          {t('workbench.depsMissing')}
        </p>
      )}
      {session.allowCommands && (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <TriangleAlert className="size-3.5 shrink-0" />
          {t('workbench.allowCommandsWarning')}
        </p>
      )}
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
