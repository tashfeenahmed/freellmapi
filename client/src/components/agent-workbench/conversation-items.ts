import type { AgentEvent, AgentMessage } from '@/lib/agent-api'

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
}

export type ConversationItem =
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string; model?: string; reasoning?: string }
  | ToolItem
  | { kind: 'approval'; callId: string; command: string; cwd: string; approved?: boolean }
  | { kind: 'error'; message: string }

// The loop's fixed results for a denied or cancelled call (server/src/agent/loop.ts).
const FAILED_RESULTS = new Set(['The user denied this command.', 'Cancelled by the user.'])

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
  return FAILED_RESULTS.has(output) ? { ok: false, output } : { output }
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
        })
      }
      for (const call of m.tool_calls ?? []) {
        items.push({ kind: 'tool', id: call.id, name: call.function.name, args: parseArgs(call.function.arguments || '{}') })
      }
      pending = calls.map((c, n) => ({ kind: 'tool', id: `text-${index}-${n}`, name: c.name, args: c.args }))
      items.push(...pending)
    } else if (m.role === 'tool') {
      const tool = items.find((i): i is ToolItem => i.kind === 'tool' && i.id === m.tool_call_id)
      if (tool) tool.result = resultOf(m.content)
      else items.push({ kind: 'tool', id: m.tool_call_id ?? `tool-${index}`, name: m.name ?? '', args: {}, result: resultOf(m.content) })
    } else if (m.role === 'user' && m.content?.startsWith('[tool_result')) {
      for (const r of textResults(m.content)) {
        const at = pending.findIndex(p => p.name === r.name && !p.result)
        if (at !== -1) pending[at].result = resultOf(r.output)
        else items.push({ kind: 'tool', id: r.id, name: r.name, args: {}, result: resultOf(r.output) })
      }
      pending = []
    } else if (m.role === 'user') {
      items.push({ kind: 'user', text: m.content })
    }
  }
  return items
}

/** The items after one live event. Events that change nothing return the same array. */
export function applyEvent(items: ConversationItem[], e: AgentEvent): ConversationItem[] {
  switch (e.type) {
    case 'message':
      if (e.role === 'user') return [...items, { kind: 'user', text: e.content }]
      if (e.role === 'assistant' && (e.content.trim() || e.reasoning)) {
        return [
          ...items,
          {
            kind: 'assistant',
            text: e.content.trim(),
            ...(e.model ? { model: e.model } : {}),
            ...(e.reasoning ? { reasoning: e.reasoning } : {}),
          },
        ]
      }
      return items
    case 'tool_call':
      return [...items, { kind: 'tool', id: e.id, name: e.name, args: e.args ?? {} }]
    case 'tool_result': {
      const result = { ok: e.ok, output: e.output }
      const at = items.findIndex(i => i.kind === 'tool' && i.id === e.id)
      if (at === -1) return [...items, { kind: 'tool', id: e.id, name: e.name, args: {}, result }]
      return items.map((i, n) => (n === at ? { ...i as ToolItem, result } : i))
    }
    case 'approval_required':
      // A reconnecting client is sent the open approval again.
      if (items.some(i => i.kind === 'approval' && i.callId === e.callId)) return items
      return [...items, { kind: 'approval', callId: e.callId, command: e.command, cwd: e.cwd }]
    case 'approval_resolved':
      return resolveApproval(items, e.callId, e.approved)
    case 'error':
      return [...items, { kind: 'error', message: e.message }]
    default:
      return items
  }
}

export function resolveApproval(items: ConversationItem[], callId: string, approved: boolean): ConversationItem[] {
  return items.map(i => (i.kind === 'approval' && i.callId === callId ? { ...i, approved } : i))
}
