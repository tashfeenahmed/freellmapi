import type { AgentEvent, AgentMessage, TurnSummary } from '@/lib/agent-api'

// What the conversation shows, built from the saved history and then from live
// events. Tool calls and their results become one item, so a tool reads as a
// single row in both cases.

export interface ToolItem {
  kind: 'tool'
  id: string
  name: string
  args: Record<string, unknown>
  /** Missing while the tool runs. `ok` is unknown for results read back from history. */
  result?: { ok?: boolean; output: string }
  /** Why a guardrail refused the call, when one did. */
  blocked?: string
}

/** The harness's own check after the agent said it was done (checked finish). */
export interface CheckItem {
  kind: 'check'
  command: string
  status: 'running' | 'passed' | 'failed'
  output?: string
}

export interface JobItem {
  kind: 'job'
  jobId: string
  command: string
  cwd: string
  /** The newest output, capped (see JOB_TAIL_CHARS). */
  output: string
  running: boolean
  exitCode: number | null
}

export type ConversationItem =
  | { kind: 'user'; text: string; attachments?: string[]; images?: string[] }
  | { kind: 'assistant'; text: string; model?: string; reasoning?: string; ms?: number }
  | ToolItem
  | CheckItem
  | { kind: 'summary'; summary: TurnSummary }
  | {
    kind: 'approval'
    callId: string
    command: string
    cwd: string
    approved?: boolean
    outside?: boolean
    prefix?: string
    canAlwaysAllow?: boolean
  }
  | { kind: 'question'; questionId: string; question: string; options: string[]; answer?: string }
  | { kind: 'compaction'; auto: boolean; digest: string; beforeTokens?: number; afterTokens?: number }
  | { kind: 'memories'; added: Array<{ key: string; text: string }> }
  | JobItem
  | { kind: 'error'; message: string }
  /** A note from the workbench itself, such as a model switch. */
  | { kind: 'notice'; message: string }

/** Tools that report through their own rows (plan panel, question row), not as tool rows. */
export const QUIET_TOOLS = new Set(['update_todos', 'ask_user'])

/** Marker the server puts before the contents of @-mentioned files (agent-runtime.ts). */
export const ATTACHED_MARKER = '\n\n[Attached files]\n'
const JOB_TAIL_CHARS = 20_000

/** A user prompt without the inlined files, and the paths of those files. */
export function splitAttachments(text: string): { text: string; attachments?: string[] } {
  const at = text.indexOf(ATTACHED_MARKER)
  if (at === -1) return { text }
  const files = [...text.slice(at).matchAll(/<file path="([^"]+)"/g)].map(m => m[1])
  return { text: text.slice(0, at), ...(files.length ? { attachments: files } : {}) }
}

/** The @path mentions in a prompt, as the server will resolve them. */
export function mentionsOf(text: string): string[] {
  return [...new Set([...text.matchAll(/(?:^|\s)@([\w./\\-]+[\w])/g)].map(m => m[1]))]
}

// The loop's fixed results for a denied or cancelled call (server/src/agent/loop.ts).
const FAILED_RESULTS = new Set(['The user denied this command.', 'Cancelled by the user.'])
// Prefixes the loop gives a refused call's result and a failed check message (loop.ts).
const BLOCKED_PREFIX = 'Blocked by a guardrail: '
export const CHECK_PREFIX = '[Harness check]'

/** The reason in a refused call's result, without the instructions to the model. */
function blockedReasonOf(output: string): string | undefined {
  if (!output.startsWith(BLOCKED_PREFIX)) return undefined
  return output.slice(BLOCKED_PREFIX.length).split('. Do not try')[0]
}

/** A failed check the harness sent the agent: the command and its output. */
export function parseCheckMessage(content: string): CheckItem | null {
  if (!content.startsWith(CHECK_PREFIX)) return null
  const command = /`([^`]+)`/.exec(content)?.[1] ?? ''
  const output = /```text\n([\s\S]*?)\n```/.exec(content)?.[1]
  return { kind: 'check', command, status: 'failed', ...(output !== undefined ? { output } : {}) }
}

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

const TAG_CALL = /<tool_call(?:\s+name=["']([^"']+)["'])?>([\s\S]*?)<\/tool_call>/gi
const SELF_CLOSING_CALL = /<tool_call\s+([^>]*?)\/>/gi

/**
 * Splits an assistant turn written in the `<tool_call>` text dialect into its
 * prose and its calls (the forms the server's parser accepts). The calls carry
 * no ids in the saved text; their results follow in the same order.
 */
function splitTextCalls(content: string): { text: string; calls: { name: string; args: Record<string, unknown> }[] } {
  const calls: { name: string; args: Record<string, unknown> }[] = []
  let text = content.replace(TAG_CALL, (_, name: string | undefined, body: string) => {
    let args = parseArgs(body.trim().replace(/^```[a-zA-Z]*\n?/, '').replace(/\n?```$/, ''))
    let toolName = name?.trim()
    if (!toolName && typeof args.name === 'string') {
      toolName = args.name
      const nested = args.arguments ?? args.args ?? args.parameters
      args = nested && typeof nested === 'object' ? nested as Record<string, unknown> : {}
    } else if (args.arguments && typeof args.arguments === 'object') {
      args = args.arguments as Record<string, unknown>
    }
    if (toolName) calls.push({ name: toolName, args })
    return ''
  })
  text = text.replace(SELF_CLOSING_CALL, (_, attrs: string) => {
    const name = /\bname=(?:"([^"]+)"|'([^']+)')/i.exec(attrs)
    const args = /\b(?:args|arguments)=(?:"([^"]*)"|'([^']*)')/i.exec(attrs)
    if (name) calls.push({ name: (name[1] || name[2]).trim(), args: parseArgs(args ? args[1] || args[2] : '{}') })
    return ''
  })
  return { text: text.trim(), calls }
}

const TEXT_RESULT = /\[tool_result name=(\S+) id=(\S+)\]\n/g

/** The `[tool_result …]` blocks of a text-dialect results message. */
function textResults(content: string): { name: string; id: string; output: string }[] {
  const heads = [...content.matchAll(TEXT_RESULT)]
  return heads.map((m, i) => {
    const start = m.index! + m[0].length
    const end = i + 1 < heads.length ? heads[i + 1].index! : content.length
    return { name: m[1], id: m[2], output: content.slice(start, end).replace(/\n\n$/, '') }
  })
}

function resultOf(output: string): ToolItem['result'] {
  return FAILED_RESULTS.has(output) || output.startsWith(BLOCKED_PREFIX) ? { ok: false, output } : { output }
}

function withResult(tool: ToolItem, output: string): ToolItem {
  const blocked = blockedReasonOf(output)
  return { ...tool, result: resultOf(output), ...(blocked ? { blocked } : {}) }
}

/** The saved conversation as items. System prompts are left out. */
export function itemsFromHistory(messages: AgentMessage[]): ConversationItem[] {
  const items: ConversationItem[] = []
  // Text-dialect calls waiting for the results message that follows them.
  let pending: ToolItem[] = []

  for (const [index, m] of messages.entries()) {
    if (m.role === 'assistant') {
      const { text, calls } = m.tool_calls?.length ? { text: (m.content ?? '').trim(), calls: [] } : splitTextCalls(m.content ?? '')
      if (text || m.reasoning) {
        items.push({
          kind: 'assistant',
          text,
          ...(m.model ? { model: m.model } : {}),
          ...(m.reasoning ? { reasoning: m.reasoning } : {}),
          ...(typeof m.ms === 'number' ? { ms: m.ms } : {}),
        })
      }
      for (const call of m.tool_calls ?? []) {
        items.push({ kind: 'tool', id: call.id, name: call.function.name, args: parseArgs(call.function.arguments || '{}') })
      }
      pending = calls.map((c, n) => ({ kind: 'tool', id: `text-${index}-${n}`, name: c.name, args: c.args }))
      items.push(...pending)
    } else if (m.role === 'tool') {
      const at = items.findIndex(i => i.kind === 'tool' && i.id === m.tool_call_id)
      if (at !== -1) items[at] = withResult(items[at] as ToolItem, m.content)
      else items.push(withResult({ kind: 'tool', id: m.tool_call_id ?? `tool-${index}`, name: m.name ?? '', args: {} }, m.content))
    } else if (m.role === 'user' && m.content?.startsWith('[tool_result')) {
      for (const r of textResults(m.content)) {
        const at = pending.findIndex(p => p.name === r.name && !p.result)
        if (at !== -1) Object.assign(pending[at], withResult(pending[at], r.output))
        else items.push(withResult({ kind: 'tool', id: r.id, name: r.name, args: {} }, r.output))
      }
      pending = []
    } else if (m.role === 'user' && m.content?.startsWith(CHECK_PREFIX)) {
      const check = parseCheckMessage(m.content)
      if (check) items.push(check)
    } else if (m.role === 'user') {
      const { text, attachments } = splitAttachments(m.content)
      items.push({ kind: 'user', text, ...(attachments ? { attachments } : {}), ...(m.images?.length ? { images: m.images } : {}) })
    }
    if (m.summary) items.push({ kind: 'summary', summary: m.summary })
  }
  return items.filter(i => !(i.kind === 'tool' && QUIET_TOOLS.has(i.name)))
}

/**
 * The saved conversation with a divider where the model's view starts: what
 * came before it is only seen by the model through the summary.
 */
export function itemsWithDivider(messages: AgentMessage[], contextStart: number, digest: string): ConversationItem[] {
  if (contextStart <= 0 || contextStart > messages.length) return itemsFromHistory(messages)
  return [
    ...itemsFromHistory(messages.slice(0, contextStart)),
    { kind: 'compaction', auto: true, digest },
    ...itemsFromHistory(messages.slice(contextStart)),
  ]
}

/** The items after one live event. Events that change nothing return the same array. */
export function applyEvent(items: ConversationItem[], e: AgentEvent): ConversationItem[] {
  switch (e.type) {
    case 'message':
      if (e.role === 'user') {
        const { text, attachments } = splitAttachments(e.content)
        return [...items, { kind: 'user', text, ...(attachments ? { attachments } : {}), ...(e.images?.length ? { images: e.images } : {}) }]
      }
      if (e.role === 'assistant' && (e.content.trim() || e.reasoning)) {
        return [
          ...items,
          {
            kind: 'assistant',
            text: e.content.trim(),
            ...(e.model ? { model: e.model } : {}),
            ...(e.reasoning ? { reasoning: e.reasoning } : {}),
            ...(typeof e.ms === 'number' ? { ms: e.ms } : {}),
          },
        ]
      }
      return items
    case 'tool_call':
      if (QUIET_TOOLS.has(e.name)) return items
      return [...items, { kind: 'tool', id: e.id, name: e.name, args: e.args ?? {} }]
    case 'tool_result': {
      const result = { ok: e.ok, output: e.output }
      const at = items.findIndex(i => i.kind === 'tool' && i.id === e.id)
      if (at === -1 && QUIET_TOOLS.has(e.name)) return items
      if (at === -1) return [...items, { kind: 'tool', id: e.id, name: e.name, args: {}, result }]
      return items.map((i, n) => (n === at ? { ...i as ToolItem, result } : i))
    }
    case 'guardrail': {
      const at = items.findIndex(i => i.kind === 'tool' && i.id === e.callId)
      if (at === -1) return [...items, { kind: 'tool', id: e.callId, name: e.name, args: {}, blocked: e.reason }]
      return items.map((i, n) => (n === at ? { ...i as ToolItem, blocked: e.reason } : i))
    }
    case 'verify': {
      if (e.status === 'running') return [...items, { kind: 'check', command: e.command, status: 'running' }]
      const at = items.findLastIndex(i => i.kind === 'check' && i.status === 'running')
      const done: CheckItem = { kind: 'check', command: e.command, status: e.status, ...(e.output !== undefined ? { output: e.output } : {}) }
      if (at === -1) return [...items, done]
      return items.map((i, n) => (n === at ? done : i))
    }
    case 'turn_summary':
      return [...items, { kind: 'summary', summary: e.summary }]
    case 'approval_required':
      // A reconnecting client is sent the open approval again.
      if (items.some(i => i.kind === 'approval' && i.callId === e.callId)) return items
      return [...items, {
        kind: 'approval',
        callId: e.callId,
        command: e.command,
        cwd: e.cwd,
        outside: e.outside,
        prefix: e.prefix,
        canAlwaysAllow: e.canAlwaysAllow,
      }]
    case 'approval_resolved':
      return resolveApproval(items, e.callId, e.approved)
    case 'question':
      if (items.some(i => i.kind === 'question' && i.questionId === e.questionId)) return items
      return [...items, { kind: 'question', questionId: e.questionId, question: e.question, options: e.options }]
    case 'question_resolved':
      return resolveQuestion(items, e.questionId, e.answer)
    case 'compaction':
      return [...items, { kind: 'compaction', auto: e.auto, digest: e.digest, beforeTokens: e.beforeTokens, afterTokens: e.afterTokens }]
    case 'memories':
      return e.added.length ? [...items, { kind: 'memories', added: e.added }] : items
    case 'job_start':
      return [...items, { kind: 'job', jobId: e.jobId, command: e.command, cwd: e.cwd, output: '', running: true, exitCode: null }]
    case 'job_output':
      return items.map(i => (i.kind === 'job' && i.jobId === e.jobId
        ? { ...i, output: (i.output + e.text).slice(-JOB_TAIL_CHARS) }
        : i))
    case 'job_exit':
      return items.map(i => (i.kind === 'job' && i.jobId === e.jobId ? { ...i, running: false, exitCode: e.exitCode } : i))
    case 'error':
      return [...items, { kind: 'error', message: e.message }]
    default:
      return items
  }
}

export function resolveApproval(items: ConversationItem[], callId: string, approved: boolean): ConversationItem[] {
  return items.map(i => (i.kind === 'approval' && i.callId === callId ? { ...i, approved } : i))
}

export function resolveQuestion(items: ConversationItem[], questionId: string, answer: string): ConversationItem[] {
  return items.map(i => (i.kind === 'question' && i.questionId === questionId ? { ...i, answer } : i))
}

/** A run of consecutive tool rows, shown as one collapsible "N steps" group. */
export interface StepGroup {
  kind: 'steps'
  tools: ToolItem[]
}

/**
 * Folds runs of two or more consecutive tool rows into step groups, so a long
 * run reads as a few lines. Other items pass through unchanged.
 */
export function groupSteps(items: ConversationItem[]): Array<ConversationItem | StepGroup> {
  const out: Array<ConversationItem | StepGroup> = []
  let run: ToolItem[] = []
  const flush = () => {
    if (run.length >= 2) out.push({ kind: 'steps', tools: run })
    else out.push(...run)
    run = []
  }
  for (const item of items) {
    if (item.kind === 'tool') run.push(item)
    else {
      flush()
      out.push(item)
    }
  }
  flush()
  return out
}

/** A token count for display: 950, 12.3k, 1.2M. */
export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}k`
  return String(Math.round(n))
}

type Translate = (key: string, params?: Record<string, string | number>) => string

/** A duration for display: 850ms, 12.3s, 4m 05s. */
export function formatDuration(ms: number, t: Translate): string {
  if (ms < 1000) return t('workbench.durationMs', { ms: Math.round(ms) })
  if (ms < 60_000) return t('workbench.durationSeconds', { seconds: (ms / 1000).toFixed(ms < 10_000 ? 1 : 0) })
  const minutes = Math.floor(ms / 60_000)
  const seconds = String(Math.floor((ms % 60_000) / 1000)).padStart(2, '0')
  return t('workbench.durationMinutes', { minutes, seconds })
}
