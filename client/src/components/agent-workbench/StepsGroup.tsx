import { useState } from 'react'
import { ChevronRight, CircleX, Loader2 } from 'lucide-react'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'
import type { ToolItem } from './conversation-items'
import { ToolRow } from './ToolRow'

// Several tool calls in a row, shown as one "N steps" line with the tools used.
// The group the agent is still working in stays open; finished ones collapse.

export function StepsGroup({ tools, live }: { tools: ToolItem[]; live: boolean }) {
  const { t } = useI18n()
  const [toggled, setToggled] = useState<boolean | null>(null)
  const open = toggled ?? live
  const running = tools.some(tool => !tool.result)
  const failed = tools.filter(tool => tool.result?.ok === false && !tool.blocked).length
  const names = [...new Set(tools.map(tool => tool.name))]

  return (
    <div className="min-w-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setToggled(!open)}
        className="flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-muted/60"
      >
        <ChevronRight aria-hidden className={cn('size-3.5 shrink-0', open && 'rotate-90')} />
        <span className="shrink-0 text-foreground">{t('workbench.steps', { count: tools.length })}</span>
        <span className="min-w-0 flex-1 truncate font-mono">{names.join(', ')}</span>
        {failed > 0 && (
          <span className="flex shrink-0 items-center gap-1">
            <CircleX aria-hidden className="size-3.5" />
            {failed}
          </span>
        )}
        {running && <Loader2 aria-label={t('workbench.toolRunning')} className="size-3.5 shrink-0 animate-spin" />}
      </button>
      {open && (
        <div className="ml-3 border-l border-border/60 pl-1.5">
          {tools.map(tool => <ToolRow key={tool.id} tool={tool} />)}
        </div>
      )}
    </div>
  )
}
