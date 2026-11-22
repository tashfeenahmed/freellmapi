import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { CircleAlert, Loader2 } from 'lucide-react'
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

export function Conversation({ sessionId }: { sessionId: string }) {
  return <SessionConversation key={sessionId} sessionId={sessionId} />
}

const BUSY: AgentSessionStatus[] = ['running', 'waiting_approval']
// Within this distance of the bottom the view follows new items.
const STICK_PX = 80

function SessionConversation({ sessionId }: { sessionId: string }) {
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

  useWorkbenchEvent(e => {
    if (e.type === 'status') setLiveStatus(e.status)
    else setLive(items => applyEvent(items, e))
  })

  // A status frame (sent on connect) is newer than the session read on mount.
  const status = liveStatus ?? detail?.status ?? 'idle'
  const busy = BUSY.includes(status)
  const count = history.length + live.length

  const scroller = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  useLayoutEffect(() => {
    const el = scroller.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [count, busy])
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
            <p className="py-8 text-center text-sm text-muted-foreground">{t('workbench.conversationEmpty')}</p>
          )}
          {/* Both lists only grow, so an index key stays with its item. */}
          {history.map((item, i) => <Item key={`h${i}`} item={item} onAnswer={answer} />)}
          {live.map((item, i) => <Item key={`l${i}`} item={item} onAnswer={answer} />)}
          {busy && (
            <p className="flex items-center gap-2 px-2 text-xs text-muted-foreground">
              <Loader2 aria-hidden className="size-3.5 animate-spin" />
              {status === 'waiting_approval' ? t('workbench.waitingApproval') : t('workbench.working')}
            </p>
          )}
        </div>
      </div>
      <div className="mx-auto w-full max-w-3xl">
        <Composer busy={busy} onSend={send} onStop={() => cancelAgentTurn(sessionId).then(() => undefined)} />
      </div>
    </section>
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
      return <div data-role="assistant"><Markdown>{item.text}</Markdown></div>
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
