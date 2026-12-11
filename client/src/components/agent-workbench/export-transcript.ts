import type { AgentMessage, AgentSessionDetail } from '@/lib/agent-api'

const MAX_TOOL_OUTPUT = 2000

function fence(text: string): string {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map(m => m.length))
  const ticks = '`'.repeat(longest + 1)
  return `${ticks}text\n${text}\n${ticks}`
}

function messageMarkdown(m: AgentMessage): string {
  const content = typeof m.content === 'string' ? m.content : ''
  if (m.role === 'user') return `## You\n\n${content}`
  if (m.role === 'assistant') {
    const calls = (m.tool_calls ?? []).map(c => `- \`${c.function.name}\` ${c.function.arguments}`).join('\n')
    return ['## Agent', content, calls].filter(Boolean).join('\n\n')
  }
  if (m.role === 'tool') {
    const out = content.length > MAX_TOOL_OUTPUT ? `${content.slice(0, MAX_TOOL_OUTPUT)}\n[… ${content.length - MAX_TOOL_OUTPUT} more characters]` : content
    return `<details><summary>${m.name ?? 'tool'} result</summary>\n\n${fence(out)}\n\n</details>`
  }
  return ''
}

/** The conversation as a markdown document: prompts, replies, tool calls and (shortened) results. */
export function transcriptMarkdown(session: AgentSessionDetail, now = new Date()): string {
  const where = session.branch ? `${session.repoPath} (${session.branch})` : session.worktreePath || 'chat'
  const header = [
    `# ${session.title || 'Agent session'}`,
    '',
    `- Where: ${where}`,
    `- Model: ${session.model}`,
    `- Exported: ${now.toISOString()}`,
  ].join('\n')
  const body = session.messages
    .filter(m => m.role !== 'system')
    .map(messageMarkdown)
    .filter(Boolean)
    .join('\n\n')
  return `${header}\n\n${body}\n`
}

/** A file name for the transcript, from the session title. */
export function transcriptFileName(title: string): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60)
  return `${slug || 'agent-session'}.md`
}

export function downloadText(fileName: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }))
  const a = document.createElement('a')
  a.href = url
  a.download = fileName
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 0)
}
