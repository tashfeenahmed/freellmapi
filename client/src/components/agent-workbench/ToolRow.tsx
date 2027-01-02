import { useState } from 'react'
import { ChevronRight, CircleX, Loader2, ShieldAlert } from 'lucide-react'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'
import type { ToolItem } from './conversation-items'

// One tool call as one line: mono `name target`, `+a −d` for file edits, and
// its output on demand.

const str = (v: unknown) => (typeof v === 'string' ? v : '')

/** The argument that says what the call works on. */
function targetOf(name: string, args: Record<string, unknown>): string {
  switch (name) {
    case 'run_command': return str(args.command)
    case 'glob_search': return str(args.pattern)
    case 'grep_search': return str(args.query)
    case 'list_directory': return str(args.path) || '.'
    case 'spawn_subagent': return str(args.role) ? `${str(args.role)}: ${str(args.task)}` : str(args.task)
    default: return str(args.path) || str(Object.values(args).find(v => typeof v === 'string'))
  }
}

function lineCount(text: string): number {
  if (!text) return 0
  return text.replace(/\r?\n$/, '').split(/\r?\n/).length
}

/** Lines added and removed by a write or edit, from its arguments; null when unknown. */
function lineStats(name: string, args: Record<string, unknown>): { added: number; removed?: number } | null {
  if (name === 'write_file') return typeof args.content === 'string' ? { added: lineCount(args.content) } : null
  if (name !== 'edit_file') return null
  if (typeof args.patch === 'string' && args.patch) {
    const lines = args.patch.split(/\r?\n/)
    return {
      added: lines.filter(l => l.startsWith('+') && !l.startsWith('+++')).length,
      removed: lines.filter(l => l.startsWith('-') && !l.startsWith('---')).length,
    }
  }
  const edits = Array.isArray(args.edits) ? args.edits as { target?: unknown; replacement?: unknown }[] : [args]
  let added = 0
  let removed = 0
  for (const edit of edits) {
    if (typeof edit?.target !== 'string' || typeof edit.replacement !== 'string') continue
    added += lineCount(edit.replacement)
    removed += lineCount(edit.target)
  }
  return added || removed ? { added, removed } : null
}

export function ToolRow({ tool }: { tool: ToolItem }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const target = targetOf(tool.name, tool.args)
  const blocked = tool.blocked
  const failed = !blocked && tool.result?.ok === false
  const stats = tool.result && !failed && !blocked ? lineStats(tool.name, tool.args) : null
  const done = Boolean(tool.result || blocked)

  return (
    <div data-tool={tool.name} className="min-w-0">
      <button
        type="button"
        aria-expanded={open}
        disabled={!done}
        onClick={() => setOpen(o => !o)}
        className="flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1 text-left text-xs transition-colors hover:bg-muted/60 disabled:hover:bg-transparent"
      >
        <ChevronRight aria-hidden className={cn('size-3.5 shrink-0 text-muted-foreground', open && 'rotate-90')} />
        <span className="shrink-0 font-mono text-foreground">{tool.name}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground" title={target}>{target}</span>
        {stats && (
          <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
            {`+${stats.added}`}{stats.removed !== undefined && ` −${stats.removed}`}
          </span>
        )}
        {blocked && (
          <span className="inline-flex shrink-0 items-center gap-1 text-foreground" title={blocked}>
            <ShieldAlert aria-hidden className="size-3.5" strokeWidth={1.5} />
            {t('workbench.toolBlocked')}
          </span>
        )}
        {!done && <Loader2 aria-label={t('workbench.toolRunning')} className="size-3.5 shrink-0 animate-spin text-muted-foreground" />}
        {failed && <CircleX aria-label={t('workbench.toolFailed')} className="size-3.5 shrink-0 text-muted-foreground" />}
      </button>
      {open && blocked && (
        <p className="mt-1 ml-5.5 rounded-lg border bg-muted/40 p-2.5 text-xs leading-relaxed text-muted-foreground">
          {t('workbench.toolBlockedReason', { reason: blocked })}
        </p>
      )}
      {open && !blocked && tool.result && (
        <pre className="mt-1 ml-5.5 max-h-72 overflow-auto rounded-lg border bg-muted/40 p-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all text-muted-foreground">
          {tool.result.output || t('workbench.toolNoOutput')}
        </pre>
      )}
    </div>
  )
}
