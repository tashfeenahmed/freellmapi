import { Brain, Layers } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useI18n } from '@/i18n'
import type { AgentUsage } from '@/lib/agent-api'
import { formatTokens } from './conversation-items'

// A thin strip above the conversation: how full the model's context is, the
// tokens the session has used, and buttons to compact and to open memory.

export function ContextBar({
  tokens,
  budget,
  usage,
  compactions,
  busy,
  compacting,
  onCompact,
  onMemory,
}: {
  tokens: number
  budget: number
  usage: AgentUsage
  compactions: number
  busy: boolean
  compacting: boolean
  onCompact: () => void
  onMemory: () => void
}) {
  const { t } = useI18n()
  const ratio = budget > 0 ? Math.min(tokens / budget, 1) : 0
  const pct = Math.round(ratio * 100)
  const total = usage.promptTokens + usage.completionTokens
  const title = [
    t('workbench.contextTooltip', { used: formatTokens(tokens), budget: formatTokens(budget), pct }),
    t('workbench.usageTooltip', {
      prompt: formatTokens(usage.promptTokens),
      completion: formatTokens(usage.completionTokens),
      cached: formatTokens(usage.cachedTokens),
      calls: usage.calls,
    }),
    compactions > 0 ? t('workbench.compactionsTooltip', { count: compactions }) : '',
    usage.estimated ? t('workbench.usageEstimated') : '',
  ].filter(Boolean).join('\n')

  return (
    <div className="flex shrink-0 items-center gap-3 border-b border-border/40 px-4 py-1.5 text-[11px] text-muted-foreground">
      <div className="flex min-w-0 items-center gap-2" title={title}>
        <span className="shrink-0">{t('workbench.contextLabel')}</span>
        <div
          role="meter"
          aria-label={t('workbench.contextLabel')}
          aria-valuemin={0}
          aria-valuemax={budget}
          aria-valuenow={tokens}
          className="h-1 w-20 overflow-hidden rounded-full bg-muted"
        >
          <div className="h-full rounded-full bg-foreground/60" style={{ width: `${pct}%` }} />
        </div>
        <span className="shrink-0 font-mono tabular-nums">
          {budget > 0 ? `${formatTokens(tokens)} / ${formatTokens(budget)}` : '—'}
        </span>
      </div>
      {total > 0 && (
        <span className="hidden shrink-0 font-mono tabular-nums sm:inline" title={title}>
          {t('workbench.tokensUsed', { tokens: formatTokens(total) })}
        </span>
      )}
      <div className="ms-auto flex items-center gap-1">
        <Button
          variant="ghost"
          size="sm"
          className="h-6 gap-1 px-2 text-[11px]"
          disabled={busy || compacting}
          onClick={onCompact}
          title={t('workbench.compactHint')}
        >
          <Layers className="size-3" strokeWidth={1.5} />
          {compacting ? t('workbench.compacting') : t('workbench.compact')}
        </Button>
        <Button variant="ghost" size="sm" className="h-6 gap-1 px-2 text-[11px]" onClick={onMemory} title={t('workbench.memoryHint')}>
          <Brain className="size-3" strokeWidth={1.5} />
          {t('workbench.memory')}
        </Button>
      </div>
    </div>
  )
}
