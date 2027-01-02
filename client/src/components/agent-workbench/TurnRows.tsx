import { useState } from 'react'
import { ChevronRight, CircleCheck, CircleX, Loader2, ShieldAlert } from 'lucide-react'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'
import type { TurnSummary } from '@/lib/agent-api'
import { formatDuration, formatTokens, type CheckItem } from './conversation-items'

// The harness's own rows: the check it runs when the agent says it is done,
// and the card that closes every turn.

export function CheckRow({ check }: { check: CheckItem }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const label =
    check.status === 'running'
      ? t('workbench.checkRunning')
      : check.status === 'passed'
        ? t('workbench.checkPassed')
        : t('workbench.checkFailed')
  const Icon = check.status === 'running' ? Loader2 : check.status === 'passed' ? CircleCheck : CircleX

  return (
    <div data-check={check.status} className="min-w-0">
      <button
        type="button"
        aria-expanded={open}
        disabled={!check.output}
        onClick={() => setOpen(o => !o)}
        className="flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1 text-left text-xs transition-colors hover:bg-muted/60 disabled:hover:bg-transparent"
      >
        <Icon aria-hidden className={cn('size-3.5 shrink-0 text-muted-foreground', check.status === 'running' && 'animate-spin')} strokeWidth={1.5} />
        <span className="shrink-0 text-foreground">{label}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground">{check.command}</span>
        {check.output && <ChevronRight aria-hidden className={cn('size-3.5 shrink-0 text-muted-foreground', open && 'rotate-90')} />}
      </button>
      {open && check.output && (
        <pre className="mt-1 ml-5.5 max-h-72 overflow-auto rounded-lg border bg-muted/40 p-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all text-muted-foreground">
          {check.output}
        </pre>
      )}
    </div>
  )
}

const OUTCOME_KEYS: Record<TurnSummary['outcome'], string> = {
  done: 'workbench.turnDone',
  paused: 'workbench.turnPaused',
  error: 'workbench.turnError',
  cancelled: 'workbench.turnCancelled',
}

export function TurnSummaryCard({ summary }: { summary: TurnSummary }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const facts = [
    formatDuration(summary.durationMs, t),
    t('workbench.turnSteps', { count: summary.steps }),
    t('workbench.turnTokens', { tokens: formatTokens(summary.promptTokens + summary.completionTokens) }),
    summary.files.length ? t('workbench.turnFiles', { count: summary.files.length }) : t('workbench.turnNoFiles'),
  ]
  const warnings = [
    summary.blocked > 0 ? t('workbench.turnBlocked', { count: summary.blocked }) : '',
    summary.protectedTouched?.length ? t('workbench.turnProtectedTouched', { files: summary.protectedTouched.join(', ') }) : '',
  ].filter(Boolean)

  return (
    <div data-turn-summary={summary.outcome} className="rounded-xl border px-3 py-2 text-xs text-muted-foreground">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-medium text-foreground">{t(OUTCOME_KEYS[summary.outcome])}</span>
        {facts.map(fact => (
          <span key={fact} className="before:me-2 before:content-['·']">{fact}</span>
        ))}
        {summary.verify && (
          <span className="inline-flex items-center gap-1 before:me-1 before:content-['·']">
            {summary.verify.ok
              ? <CircleCheck aria-hidden className="size-3.5" strokeWidth={1.5} />
              : <CircleX aria-hidden className="size-3.5" strokeWidth={1.5} />}
            {summary.verify.ok ? t('workbench.turnChecked') : t('workbench.turnCheckFailed')}
            <span className="font-mono">{summary.verify.command}</span>
          </span>
        )}
        {summary.files.length > 0 && (
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen(o => !o)}
            className="ms-auto inline-flex items-center gap-0.5 hover:text-foreground"
          >
            {open ? t('common.hide') : t('workbench.turnShowFiles')}
            <ChevronRight aria-hidden className={cn('size-3', open && 'rotate-90')} />
          </button>
        )}
      </div>
      {warnings.map(w => (
        <p key={w} className="mt-1.5 flex items-start gap-1.5 text-foreground">
          <ShieldAlert aria-hidden className="mt-px size-3.5 shrink-0" strokeWidth={1.5} />
          <span className="min-w-0 wrap-break-word">{w}</span>
        </p>
      ))}
      {open && (
        <ul className="mt-1.5 space-y-0.5 font-mono">
          {summary.files.map(f => <li key={f} className="truncate" title={f}>{f}</li>)}
        </ul>
      )}
    </div>
  )
}
