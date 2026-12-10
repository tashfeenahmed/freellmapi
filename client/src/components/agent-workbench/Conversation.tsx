import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChevronRight, CircleAlert, Loader2 } from 'lucide-react'
import { Markdown } from '@/components/markdown'
import { useI18n } from '@/i18n'
import {
  answerApproval,
  cancelAgentTurn,
  getAgentSession,
  sendAgentPrompt,
  type AgentSessionDetail,
  type AgentSessionStatus,
} from '@/lib/agent-api'
import { ApprovalRow } from './ApprovalRow'
import { Composer } from './Composer'
import { applyEvent, itemsFromHistory, resolveApproval, type ConversationItem } from './conversation-items'
import { ToolRow } from './ToolRow'
import { useWorkbenchEvent } from './workbench-events'

// The selected session's conversation: its saved history, then what happens
// live. A new session id starts from a clean slate.

export function Conversation({ sessionId, hasWorktree }: { sessionId: string; hasWorktree?: boolean }) {
  return <SessionConversation key={sessionId} sessionId={sessionId} hasWorktree={hasWorktree} />
}

const BUSY: AgentSessionStatus[] = ['running', 'waiting_approval']
// Within this distance of the bottom the view follows new items.
const STICK_PX = 80

function SessionConversation({ sessionId, hasWorktree }: { sessionId: string; hasWorktree?: boolean }) {
  const { t } = useI18n()
  // Read once per mount: live events carry on from this history, and the server
  // saves a turn's messages only when the turn ends.
  const [detail, setDetail] = useState<AgentSessionDetail | null>(null)
  const [history, setHistory] = useState<ConversationItem[]>([])
  const [loadFailed, setLoadFailed] = useState(false)
  useEffect(() => {
    let current = true
    getAgentSession(sessionId).then(
      d => {
        if (!current) return
        setDetail(d)
        setHistory(itemsFromHistory(d.messages))
      },
      () => { if (current) setLoadFailed(true) },
    )
    return () => { current = false }
  }, [sessionId])
  const [live, setLive] = useState<ConversationItem[]>([])
  const [liveStatus, setLiveStatus] = useState<AgentSessionStatus | null>(null)
  const [livePhase, setLivePhase] = useState<{ phase: string; detail?: string } | null>(null)
  const [liveReasoning, setLiveReasoning] = useState('')
  const [liveDraft, setLiveDraft] = useState('')

  useWorkbenchEvent(e => {
    if (e.type === 'status') {
      setLiveStatus(e.status)
      if (!BUSY.includes(e.status)) {
        setLivePhase(null)
        setLiveReasoning('')
        setLiveDraft('')
      }
      return
    }
    if (e.type === 'phase') {
      setLivePhase({ phase: e.phase, detail: e.detail })
      return
    }
    if (e.type === 'reasoning_delta') {
      setLiveReasoning(r => r + e.text)
      return
    }
    if (e.type === 'message_delta') {
      setLiveDraft(d => d + e.text)
      return
    }
    if (e.type === 'message' && e.role === 'assistant') {
      setLiveReasoning('')
      setLiveDraft('')
    }
    setLive(items => applyEvent(items, e))
  })

  // A status frame (sent on connect) is newer than the session read on mount.
  const status = liveStatus ?? detail?.status ?? 'idle'
  const busy = BUSY.includes(status)
  const inWorktree = hasWorktree ?? (detail ? Boolean(detail.worktreePath) : true)
  const count = history.length + live.length

  const scroller = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  useLayoutEffect(() => {
    const el = scroller.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [count, busy, liveReasoning.length, liveDraft.length])
  useEffect(() => {
    const el = scroller.current
    if (!el) return
    const onScroll = () => { stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_PX }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [])

  const answer = async (callId: string, approved: boolean) => {
    await answerApproval(sessionId, callId, approved)
    setLive(prev => resolveApproval(prev, callId, approved))
  }

  const send = async (prompt: string) => {
    await sendAgentPrompt(sessionId, prompt)
    // Accepted (202); the status frame follows, but the box closes now.
    setLiveStatus('running')
  }

  return (
    <section aria-label={t('workbench.conversation')} className="flex min-h-0 flex-1 flex-col">
      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-3 px-4 py-4">
          {loadFailed && <p className="text-sm text-muted-foreground">{t('workbench.historyFailed')}</p>}
          {detail && count === 0 && !busy && (
            <p className="py-8 text-center text-sm text-muted-foreground">
              {inWorktree ? t('workbench.conversationEmpty') : t('workbench.chatEmpty')}
            </p>
          )}
          {/* Both lists only grow, so an index key stays with its item. */}
          {history.map((item, i) => <Item key={`h${i}`} item={item} onAnswer={answer} />)}
          {live.map((item, i) => <Item key={`l${i}`} item={item} onAnswer={answer} />)}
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
                  : phaseLabel(livePhase, t)}
              </p>
            </div>
          )}
        </div>
      </div>
      <div className="mx-auto w-full max-w-3xl">
        <Composer busy={busy} hasWorktree={inWorktree} onSend={send} onStop={() => cancelAgentTurn(sessionId).then(() => undefined)} />
      </div>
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

function Item({ item, onAnswer }: { item: ConversationItem; onAnswer: (callId: string, approved: boolean) => Promise<void> }) {
  switch (item.kind) {
    case 'user':
      return (
        <div className="flex justify-end">
          <div data-role="user" className="max-w-[80%] rounded-2xl bg-muted px-4 py-2.5 text-sm leading-relaxed whitespace-pre-wrap wrap-break-word">
            {item.text}
          </div>
        </div>
      )
    case 'assistant':
      return (
        <div data-role="assistant" className="space-y-1">
          {item.reasoning && <ThoughtTrace reasoning={item.reasoning} defaultOpen={false} />}
          {item.text && <Markdown>{item.text}</Markdown>}
          {item.model && (
            <p className="font-mono text-[11px] text-muted-foreground/80">
              {item.model}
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
          onAnswer={approved => onAnswer(item.callId, approved)}
        />
      )
    case 'error':
      return (
        <p role="alert" className="flex items-start gap-2 rounded-xl border border-destructive/25 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
          <span className="min-w-0 wrap-break-word">{item.message}</span>
        </p>
      )
  }
}
