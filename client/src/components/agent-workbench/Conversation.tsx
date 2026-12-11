import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Brain, ChevronRight, CircleAlert, Layers, ListChecks, Loader2, Pencil, Play } from 'lucide-react'
import { useQueryClient } from '@tanstack/react-query'
import { CopyButton } from '@/components/copy-button'
import { Markdown } from '@/components/markdown'
import { Button } from '@/components/ui/button'
import { useI18n } from '@/i18n'
import {
  answerApproval,
  answerQuestion,
  cancelAgentTurn,
  clearAgentContext,
  compactAgentSession,
  continueAgentTurn,
  getAgentContext,
  getAgentSession,
  listAgentJobs,
  listCustomCommands,
  rewindAgentSession,
  searchSessionFiles,
  sendAgentPrompt,
  stopAgentJob,
  updateAgentSession,
  type CustomCommand,
  type AgentSessionDetail,
  type AgentSessionStatus,
  type AgentUsage,
  type AlwaysScope,
  type TodoItem,
} from '@/lib/agent-api'
import { ApprovalRow } from './ApprovalRow'
import { Composer, type SlashCommand } from './Composer'
import { ContextBar } from './ContextBar'
import {
  applyEvent,
  formatDuration,
  formatTokens,
  groupSteps,
  itemsWithDivider,
  resolveApproval,
  resolveQuestion,
  type ConversationItem,
  type StepGroup,
} from './conversation-items'
import { JobRow } from './JobRow'
import { MemoryDialog } from './MemoryDialog'
import { PlanPanel } from './PlanPanel'
import { QuestionRow } from './QuestionRow'
import { StepsGroup } from './StepsGroup'
import { ToolRow } from './ToolRow'
import { CheckRow, TurnSummaryCard } from './TurnRows'
import { useWorkbenchEvent } from './workbench-events'
import { downloadText, transcriptFileName, transcriptMarkdown } from './export-transcript'
import { MAX_IMAGES, type QueuedPrompt } from './pasted-images'
import { notificationsOn, notificationsSupported, setNotifications, useTurnNotifications } from './turn-notifications'

// The selected session's conversation: its saved history, then what happens
// live. A new session id starts from a clean slate. Above it a context meter,
// below it the agent's plan and the composer.

export function Conversation({ sessionId, hasWorktree }: { sessionId: string; hasWorktree?: boolean }) {
  return <SessionConversation key={sessionId} sessionId={sessionId} hasWorktree={hasWorktree} />
}

const BUSY: AgentSessionStatus[] = ['running', 'waiting_approval', 'waiting_answer']
// Within this distance of the bottom the view follows new items.
const STICK_PX = 80

/** The prompt /init sends: the agent studies the repository and writes AGENTS.md. */
const INIT_PROMPT = [
  'Study this repository and write (or update) AGENTS.md at its root: a short guide for an agent working here.',
  'Cover: what the project is, how it is laid out, the commands to install, build, test, lint and run it',
  '(check they work), code conventions you can see, and anything easy to get wrong.',
  'Keep it under 120 lines and only state what you verified.',
].join(' ')

/** The prompt /review sends: the agent reviews the session's changes and reports, changing nothing. */
const REVIEW_PROMPT = [
  'Review the changes made in this session so far (compare against where the session started; use the file tools and read-only commands).',
  'Look for bugs, missed edge cases, broken or missing tests, and anything that does not match how the project is written.',
  'Report findings as a short list, most serious first, each with the file and line and a suggested fix. Do not change any files.',
].join(' ')

/** What the agent is told when the user approves its plan. */
const APPROVE_PLAN_PROMPT = 'The plan is approved. Carry it out now, step by step, and check the result when you are done.'

const EMPTY_USAGE: AgentUsage = {
  promptTokens: 0, completionTokens: 0, cachedTokens: 0, calls: 0, contextTokens: 0, contextBudget: 0, estimated: false,
}

function SessionConversation({ sessionId, hasWorktree }: { sessionId: string; hasWorktree?: boolean }) {
  const { t } = useI18n()
  // Read once per mount: live events carry on from this history, and the server
  // saves a turn's messages only when the turn ends.
  const [detail, setDetail] = useState<AgentSessionDetail | null>(null)
  const [history, setHistory] = useState<ConversationItem[]>([])
  const [loadFailed, setLoadFailed] = useState(false)
  const [live, setLive] = useState<ConversationItem[]>([])
  const [todos, setTodos] = useState<TodoItem[]>([])
  const [usage, setUsage] = useState<AgentUsage>(EMPTY_USAGE)
  const [context, setContext] = useState<{ tokens: number; budget: number }>({ tokens: 0, budget: 0 })
  const [compactions, setCompactions] = useState(0)
  const [compacting, setCompacting] = useState(false)
  const [memoryOpen, setMemoryOpen] = useState(false)
  const [planMode, setPlanModeState] = useState(false)
  const [customCommands, setCustomCommands] = useState<CustomCommand[]>([])
  // A rewound prompt goes back into a fresh composer.
  const [composer, setComposer] = useState<{ key: number; text: string; images: string[] }>({ key: 0, text: '', images: [] })
  const [notify, setNotify] = useState(notificationsOn)
  // A message typed while the agent works; sent when the turn ends.
  const [queued, setQueued] = useState<QueuedPrompt | null>(null)
  const queuedRef = useRef<QueuedPrompt | null>(null)
  const queue = (next: QueuedPrompt | null) => {
    queuedRef.current = next
    setQueued(next)
  }
  const queryClient = useQueryClient()

  useEffect(() => {
    let current = true
    getAgentSession(sessionId).then(
      d => {
        if (!current) return
        setDetail(d)
        setPlanModeState(Boolean(d.planMode))
        setHistory(itemsWithDivider(d.messages, d.contextStart ?? 0, d.digest ?? ''))
        setTodos(d.todos ?? [])
        if (d.usage) {
          setUsage(d.usage)
          if (d.usage.contextBudget) setContext({ tokens: d.usage.contextTokens, budget: d.usage.contextBudget })
        }
        setCompactions(d.compactions ?? 0)
      },
      () => { if (current) setLoadFailed(true) },
    )
    // The estimate for the next turn, from the server's view of the session.
    getAgentContext(sessionId).then(
      c => { if (current) setContext({ tokens: c.tokens, budget: c.budget }) },
      () => {},
    )
    // The project's own slash commands.
    listCustomCommands(sessionId).then(
      ({ commands }) => { if (current) setCustomCommands(commands ?? []) },
      () => {},
    )
    // Background commands still running from earlier turns.
    listAgentJobs(sessionId).then(
      ({ jobs }) => {
        if (!current) return
        const running = (jobs ?? []).filter(j => j.running)
        if (running.length) {
          setLive(items => [
            ...items,
            ...running.map(j => ({
              kind: 'job' as const, jobId: j.id, command: j.command, cwd: j.cwd, output: '', running: true, exitCode: null,
            })),
          ])
        }
      },
      () => {},
    )
    return () => { current = false }
  }, [sessionId])

  const [liveStatus, setLiveStatus] = useState<AgentSessionStatus | null>(null)
  const [livePhase, setLivePhase] = useState<{ phase: string; detail?: string } | null>(null)
  const [liveReasoning, setLiveReasoning] = useState('')
  const [liveDraft, setLiveDraft] = useState('')

  const send = async (prompt: string, images: string[] = []) => {
    await sendAgentPrompt(sessionId, prompt, images)
    // Accepted (202); the status frame follows, but the box closes now.
    setLiveStatus('running')
  }

  useWorkbenchEvent(e => {
    switch (e.type) {
      case 'status':
        setLiveStatus(e.status)
        // The turn finished: the queued message goes out. After a pause or an error it waits.
        if (e.status === 'idle' && queuedRef.current) {
          const next = queuedRef.current
          queue(null)
          void send(next.prompt, next.images).catch(() => queue(next))
        }
        if (!BUSY.includes(e.status)) {
          setLivePhase(null)
          setLiveReasoning('')
          setLiveDraft('')
        }
        return
      case 'phase':
        setLivePhase({ phase: e.phase, detail: e.detail })
        return
      case 'reasoning_delta':
        setLiveReasoning(r => r + e.text)
        return
      case 'message_delta':
        setLiveDraft(d => d + e.text)
        return
      case 'todos':
        setTodos(e.todos)
        return
      case 'usage':
        setUsage(e.usage)
        return
      case 'context':
        setContext({ tokens: e.tokens, budget: e.budget })
        return
      case 'compaction':
        setCompactions(c => c + 1)
        break
      case 'message':
        if (e.role === 'assistant') {
          setLiveReasoning('')
          setLiveDraft('')
        }
        break
    }
    setLive(items => applyEvent(items, e))
  })

  // A status frame (sent on connect) is newer than the session read on mount.
  const status = liveStatus ?? detail?.status ?? 'idle'
  const busy = BUSY.includes(status)
  const inWorktree = hasWorktree ?? (detail ? Boolean(detail.worktreePath) : true)
  const all = [...history, ...live]
  const rows = groupSteps(all)
  const prompts = all.flatMap(i => (i.kind === 'user' ? [i.text] : []))
  // The turn's last word, past its summary card.
  const lastRow = [...rows].reverse().find(r => r.kind !== 'summary')
  const planReady = planMode && !busy && lastRow?.kind === 'assistant'

  useTurnNotifications(status, detail?.title || t('workbench.untitled'), reason => t(`workbench.notify_${reason}`))

  const scroller = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const liveChars = live.reduce((n, i) => n + (i.kind === 'job' ? i.output.length : 0), 0)
  useLayoutEffect(() => {
    const el = scroller.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [all.length, busy, liveReasoning.length, liveDraft.length, liveChars])
  useEffect(() => {
    const el = scroller.current
    if (!el) return
    const onScroll = () => { stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_PX }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [])

  const togglePlan = async (on = !planMode) => {
    setPlanModeState(on)
    try {
      await updateAgentSession(sessionId, { planMode: on })
      void queryClient.invalidateQueries({ queryKey: ['agent', 'sessions'] })
    } catch (err) {
      setPlanModeState(!on)
      throw err
    }
  }

  const approvePlan = async () => {
    await togglePlan(false)
    await send(APPROVE_PLAN_PROMPT)
  }

  /**
   * Rewinds to before the user's `ordinal`-th prompt and puts it back in the
   * composer; with `files`, the files go back to how they were then too.
   */
  const editPrompt = async (ordinal: number, files: boolean) => {
    const { session, prompt, images, files: restored } = await rewindAgentSession(sessionId, ordinal, files)

    setDetail(session)
    setHistory(itemsWithDivider(session.messages, session.contextStart ?? 0, session.digest ?? ''))
    setLive(restored
      ? [{ kind: 'notice', message: t('workbench.filesRestored', { count: restored.restored.length + restored.removed.length }) }]
      : [])
    setLiveStatus(null)
    setComposer(c => ({ key: c.key + 1, text: prompt, images: images ?? [] }))
    // The Changes panel reads the files again.
    if (restored) void queryClient.invalidateQueries({ queryKey: ['agent', 'changes', sessionId] })
    const c = await getAgentContext(sessionId).catch(() => null)
    if (c) setContext({ tokens: c.tokens, budget: c.budget })
  }

  const exportTranscript = async () => {
    const d = await getAgentSession(sessionId)
    downloadText(transcriptFileName(d.title), transcriptMarkdown(d))
  }

  const toggleNotify = () => {
    void setNotifications(!notify).then(setNotify)
  }

  const handlers: ItemHandlers = {
    edit: busy ? undefined : editPrompt,
    canRestore: hasWorktree !== false,
    approve: async (callId, approved, always) => {
      await answerApproval(sessionId, callId, approved, always)
      setLive(prev => resolveApproval(prev, callId, approved))
    },
    answer: async (questionId, answer) => {
      await answerQuestion(sessionId, questionId, answer)
      setLive(prev => resolveQuestion(prev, questionId, answer))
    },
    stopJob: async jobId => {
      await stopAgentJob(sessionId, jobId)
    },
  }

  const keepGoing = async () => {
    await continueAgentTurn(sessionId)
    setLiveStatus('running')
  }

  const compact = async (focus?: string) => {
    setCompacting(true)
    try {
      const result = await compactAgentSession(sessionId, focus)
      // The server's compaction frame adds the divider; this covers "nothing to compact".
      if (!result.compacted) setLive(items => [...items, { kind: 'notice', message: t('workbench.nothingToCompact') }])
    } finally {
      setCompacting(false)
    }
  }

  const command = async (name: SlashCommand, arg: string) => {
    switch (name) {
      case 'compact':
        return compact(arg || undefined)
      case 'clear': {
        await clearAgentContext(sessionId)
        setLive(items => [...items, { kind: 'compaction', auto: false, digest: '' }])
        const c = await getAgentContext(sessionId).catch(() => null)
        if (c) setContext({ tokens: c.tokens, budget: c.budget })
        return
      }
      case 'init':
        return send(INIT_PROMPT)
      case 'continue':
        return keepGoing()
      case 'memory':
        setMemoryOpen(true)
        return
      case 'review':
        return send(arg ? `${REVIEW_PROMPT}\n\nFocus: ${arg}` : REVIEW_PROMPT)
      case 'plan':
        return togglePlan()
      case 'model': {
        if (!arg) throw new Error(t('workbench.modelUsage'))
        await updateAgentSession(sessionId, { model: arg })
        void queryClient.invalidateQueries({ queryKey: ['agent', 'sessions'] })
        setLive(items => [...items, { kind: 'notice', message: t('workbench.modelSwitched', { model: arg }) }])
        return
      }
      case 'export':
        return exportTranscript()
      case 'help':
        return
    }
  }

  return (
    <section aria-label={t('workbench.conversation')} className="flex min-h-0 flex-1 flex-col">
      <ContextBar
        tokens={context.tokens}
        budget={context.budget}
        usage={usage}
        compactions={compactions}
        busy={busy}
        compacting={compacting}
        onCompact={() => void compact()}
        onMemory={() => setMemoryOpen(true)}
      />
      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-3 px-4 py-4">
          {loadFailed && <p className="text-sm text-muted-foreground">{t('workbench.historyFailed')}</p>}
          {detail && all.length === 0 && !busy && (
            <p className="py-8 text-center text-sm text-muted-foreground">
              {inWorktree ? t('workbench.conversationEmpty') : t('workbench.chatEmpty')}
            </p>
          )}
          {/* The list only grows at its end, so an index key stays with its row. */}
          {(() => {
            let ordinal = -1
            return rows.map((row, i) => (
              <Row
                key={`${i}-${row.kind}`}
                row={row}
                live={busy && i === rows.length - 1}
                handlers={handlers}
                ordinal={row.kind === 'user' ? ++ordinal : undefined}
              />
            ))
          })()}
          {planReady && (
            <div data-plan-ready className="flex items-center gap-3 rounded-xl border border-dashed px-3 py-2 text-xs text-muted-foreground">
              <ListChecks aria-hidden className="size-3.5 shrink-0" />
              <span className="min-w-0 flex-1">{t('workbench.planReady')}</span>
              <Button size="sm" variant="outline" onClick={() => void togglePlan(false)}>
                {t('workbench.planKeepEditing')}
              </Button>
              <Button size="sm" onClick={() => void approvePlan()}>
                {t('workbench.planApprove')}
              </Button>
            </div>
          )}
          {busy && (
            <div className="space-y-2">
              {liveReasoning && (
                <ThoughtTrace reasoning={liveReasoning} defaultOpen={!liveDraft} />
              )}
              {liveDraft && (
                <div data-role="assistant"><Markdown>{liveDraft}</Markdown></div>
              )}
              <p className="flex items-center gap-2 px-2 text-xs text-muted-foreground">
                <Loader2 aria-hidden className="size-3.5 animate-spin" />
                {status === 'waiting_approval'
                  ? t('workbench.waitingApproval')
                  : status === 'waiting_answer'
                    ? t('workbench.waitingAnswer')
                    : phaseLabel(livePhase, t)}
              </p>
            </div>
          )}
          {status === 'paused' && (
            <div className="flex items-center gap-3 rounded-xl border px-3 py-2 text-xs text-muted-foreground">
              <span className="min-w-0 flex-1">{t('workbench.pausedNote')}</span>
              <Button size="sm" variant="outline" onClick={() => void keepGoing()}>
                <Play aria-hidden className="size-3.5" />
                {t('workbench.continue')}
              </Button>
            </div>
          )}
        </div>
      </div>
      <div className="mx-auto w-full max-w-3xl">
        <PlanPanel todos={todos} />
        <Composer
          key={composer.key}
          initialText={composer.text}
          initialImages={composer.images}
          busy={busy}
          hasWorktree={inWorktree}
          history={prompts}
          customCommands={customCommands}
          planMode={planMode}
          onTogglePlan={inWorktree ? () => void togglePlan() : undefined}
          notify={notificationsSupported() ? notify : undefined}
          queued={queued}
          onQueue={(prompt, images) => queue(
            queuedRef.current
              ? { prompt: `${queuedRef.current.prompt}\n\n${prompt}`, images: [...queuedRef.current.images, ...images].slice(0, MAX_IMAGES) }
              : { prompt, images },
          )}
          onCancelQueue={() => queue(null)}
          onToggleNotify={toggleNotify}
          onSend={send}
          onStop={() => cancelAgentTurn(sessionId).then(() => undefined)}
          onCommand={command}
          searchFiles={async q => (await searchSessionFiles(sessionId, q)).files}
        />
      </div>
      {memoryOpen && <MemoryDialog sessionId={sessionId} open onOpenChange={setMemoryOpen} />}
    </section>
  )
}

function phaseLabel(
  phase: { phase: string; detail?: string } | null,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  if (!phase) return t('workbench.working')
  switch (phase.phase) {
    case 'thinking':
      return t('workbench.phaseThinking')
    case 'tool':
      return phase.detail ? t('workbench.phaseTool', { tool: phase.detail }) : t('workbench.working')
    case 'subagent':
      return phase.detail ? t('workbench.phaseSubagent', { detail: phase.detail }) : t('workbench.working')
    case 'responding':
      return t('workbench.phaseResponding')
    case 'compacting':
      return t('workbench.phaseCompacting')
    case 'verifying':
      return phase.detail ? t('workbench.phaseVerifying', { command: phase.detail }) : t('workbench.working')
    default:
      return t('workbench.working')
  }
}

function ThoughtTrace({ reasoning, defaultOpen = false }: { reasoning: string; defaultOpen?: boolean }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(defaultOpen)
  const touched = useRef(false)
  useEffect(() => {
    if (!touched.current) setOpen(defaultOpen)
  }, [defaultOpen])

  return (
    <div className="mb-1 text-muted-foreground/80">
      <button
        type="button"
        onClick={() => {
          touched.current = true
          setOpen(o => !o)
        }}
        aria-expanded={open}
        className="inline-flex items-center gap-1 font-mono text-[10px] leading-snug hover:text-foreground transition-colors"
      >
        <ChevronRight className={`size-3 transition-transform duration-200 ${open ? 'rotate-90' : ''}`} />
        {t('workbench.thoughtProcess')}
      </button>
      {open && (
        <div className="mt-1 whitespace-pre-wrap border-l border-border/60 pl-2.5 text-xs leading-relaxed text-muted-foreground">
          {reasoning}
        </div>
      )}
    </div>
  )
}

/** A divider where the model's view of the conversation starts again. */
function CompactionDivider({ item }: { item: Extract<ConversationItem, { kind: 'compaction' }> }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const label = !item.digest
    ? t('workbench.contextCleared')
    : item.beforeTokens !== undefined && item.afterTokens !== undefined
      ? t('workbench.compactedTokens', { before: formatTokens(item.beforeTokens), after: formatTokens(item.afterTokens) })
      : t('workbench.compacted')

  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
        <span className="h-px flex-1 bg-border" />
        <button
          type="button"
          disabled={!item.digest}
          aria-expanded={open}
          onClick={() => setOpen(o => !o)}
          className="inline-flex items-center gap-1 hover:text-foreground disabled:hover:text-muted-foreground"
        >
          <Layers aria-hidden className="size-3" strokeWidth={1.5} />
          {label}
          {item.digest && <ChevronRight aria-hidden className={`size-3 ${open ? 'rotate-90' : ''}`} />}
        </button>
        <span className="h-px flex-1 bg-border" />
      </div>
      {open && item.digest && (
        <div className="rounded-xl border bg-muted/30 px-3 py-2 text-xs">
          <Markdown>{item.digest}</Markdown>
        </div>
      )}
    </div>
  )
}

interface ItemHandlers {
  /** Rewind to before this prompt and edit it, with the files too or not; absent while the agent works. */
  edit?: (ordinal: number, files: boolean) => Promise<void>
  /** Whether a rewind can put files back (sessions with a folder). */
  canRestore?: boolean
  approve: (callId: string, approved: boolean, always?: AlwaysScope) => Promise<void>
  answer: (questionId: string, answer: string) => Promise<void>
  stopJob: (jobId: string) => Promise<void>
}

function Row({ row, live, handlers, ordinal }: {
  row: ConversationItem | StepGroup
  live: boolean
  handlers: ItemHandlers
  /** For a prompt: which of the user's prompts it is, from 0. */
  ordinal?: number
}) {
  if (row.kind === 'steps') return <StepsGroup tools={row.tools} live={live} />
  return <Item item={row} handlers={handlers} ordinal={ordinal} />
}

function Item({ item, handlers, ordinal }: { item: ConversationItem; handlers: ItemHandlers; ordinal?: number }) {
  const { t } = useI18n()
  switch (item.kind) {
    case 'user':
      return (
        <div className="group flex flex-col items-end gap-1">
          <div className="flex max-w-[80%] items-start gap-1.5">
            {handlers.edit && ordinal !== undefined && (
              <EditPromptButton canRestore={handlers.canRestore} onEdit={files => handlers.edit!(ordinal, files)} />
            )}
            <div data-role="user" className="min-w-0 rounded-2xl bg-muted px-4 py-2.5 text-sm leading-relaxed whitespace-pre-wrap wrap-break-word">
              {item.text}
            </div>
          </div>
          {item.images && (
            <div className="flex max-w-[80%] flex-wrap justify-end gap-1.5">
              {item.images.map((src, i) => (
                <a key={i} href={src} target="_blank" rel="noreferrer" data-image>
                  <img src={src} alt={t('workbench.imageAlt', { n: i + 1 })} className="max-h-32 max-w-48 rounded-lg border object-cover" />
                </a>
              ))}
            </div>
          )}
          {item.attachments && (
            <div className="flex max-w-[80%] flex-wrap justify-end gap-1">
              {item.attachments.map(path => (
                <span key={path} className="rounded-md border px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">{path}</span>
              ))}
            </div>
          )}
        </div>
      )
    case 'assistant':
      return (
        <div data-role="assistant" className="space-y-1">
          {item.reasoning && <ThoughtTrace reasoning={item.reasoning} defaultOpen={false} />}
          {item.text && <Markdown>{item.text}</Markdown>}
          {(item.model || item.ms !== undefined || item.text) && (
            <p className="group flex items-center gap-2 font-mono text-[11px] text-muted-foreground/80">
              <span>{[item.model, item.ms !== undefined ? formatDuration(item.ms, t) : ''].filter(Boolean).join(' · ')}</span>
              {item.text && (
                <CopyButton
                  text={item.text}
                  label={t('workbench.copyReply')}
                  className="size-5 border-0 bg-transparent opacity-60 group-hover:opacity-100 [&_svg]:size-3"
                />
              )}
            </p>
          )}
        </div>
      )
    case 'tool':
      return <ToolRow tool={item} />
    case 'approval':
      return (
        <ApprovalRow
          command={item.command}
          cwd={item.cwd}
          approved={item.approved}
          outside={item.outside}
          prefix={item.prefix}
          canAlwaysAllow={item.canAlwaysAllow}
          onAnswer={(approved, always) => handlers.approve(item.callId, approved, always)}
        />
      )
    case 'question':
      return (
        <QuestionRow
          question={item.question}
          options={item.options}
          answer={item.answer}
          onAnswer={answer => handlers.answer(item.questionId, answer)}
        />
      )
    case 'compaction':
      return <CompactionDivider item={item} />
    case 'check':
      return <CheckRow check={item} />
    case 'summary':
      return <TurnSummaryCard summary={item.summary} />
    case 'memories':
      return (
        <p className="flex items-start gap-1.5 px-2 text-xs text-muted-foreground">
          <Brain aria-hidden className="mt-px size-3.5 shrink-0" strokeWidth={1.5} />
          <span className="min-w-0">
            {t('workbench.remembered', { keys: item.added.map(m => m.key).join(', ') })}
          </span>
        </p>
      )
    case 'job':
      return <JobRow job={item} onStop={() => handlers.stopJob(item.jobId)} />
    case 'error':
      return (
        <p role="alert" className="flex items-start gap-2 rounded-xl border border-destructive/25 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
          <span className="min-w-0 wrap-break-word">{item.message}</span>
        </p>
      )
    case 'notice':
      return (
        <p role="status" data-notice className="px-1 text-center text-xs text-muted-foreground">
          {item.message}
        </p>
      )
  }
}

/**
 * Rewinds the conversation to before a prompt, asking once before it does:
 * the conversation alone, or the conversation and the files.
 */
function EditPromptButton({ onEdit, canRestore }: { onEdit: (files: boolean) => Promise<void>; canRestore?: boolean }) {
  const { t } = useI18n()
  const [armed, setArmed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const run = (files: boolean) => {
    setBusy(true)
    setError(null)
    onEdit(files).then(
      () => setArmed(false),
      err => setError((err as Error).message),
    ).finally(() => setBusy(false))
  }
  if (armed) {
    return (
      <span className="flex shrink-0 flex-wrap items-center justify-end gap-1 pt-1.5 text-[11px] text-muted-foreground">
        <span>{t('workbench.editPromptConfirm')}</span>
        <button type="button" disabled={busy} onClick={() => run(false)} className="rounded px-1 text-foreground hover:bg-muted">
          {t('workbench.editPromptYes')}
        </button>
        {canRestore && (
          <button
            type="button"
            disabled={busy}
            onClick={() => run(true)}
            title={t('workbench.editPromptRestoreHint')}
            className="rounded px-1 text-foreground hover:bg-muted"
          >
            {t('workbench.editPromptRestore')}
          </button>
        )}
        <button type="button" onClick={() => { setArmed(false); setError(null) }} className="rounded px-1 hover:bg-muted">
          {t('common.cancel')}
        </button>
        {error && <span role="alert" className="basis-full text-right">{error}</span>}
      </span>
    )
  }
  return (
    <button
      type="button"
      onClick={() => setArmed(true)}
      aria-label={t('workbench.editPrompt')}
      title={t('workbench.editPrompt')}
      className="mt-1.5 shrink-0 rounded p-1 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 hover:bg-muted hover:text-foreground focus-visible:opacity-100"
    >
      <Pencil aria-hidden className="size-3.5" />
    </button>
  )
}
