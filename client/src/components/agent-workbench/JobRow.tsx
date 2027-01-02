import { useState } from 'react'
import { ChevronRight, Square, SquareTerminal } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'
import type { JobItem } from './conversation-items'

// A background command (server, watcher, long build): its last lines live,
// the whole kept output on demand, and Stop while it runs.

const TAIL_LINES = 5

export function JobRow({ job, onStop }: { job: JobItem; onStop: () => Promise<void> }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [stopping, setStopping] = useState(false)
  const lines = job.output.replace(/\r/g, '').trimEnd().split('\n').filter(Boolean)
  const tail = lines.slice(-TAIL_LINES).join('\n')

  const stop = async () => {
    setStopping(true)
    try {
      await onStop()
    } finally {
      setStopping(false)
    }
  }

  return (
    <div data-job={job.jobId} className="space-y-1.5 rounded-xl border p-2.5 text-xs">
      <div className="flex min-w-0 items-center gap-2">
        <SquareTerminal aria-hidden className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.5} />
        <span className="min-w-0 flex-1 truncate font-mono" title={`${job.command}\n${job.cwd}`}>{job.command}</span>
        <span className="shrink-0 text-muted-foreground">
          {job.running ? t('workbench.jobRunning') : t('workbench.jobExited', { code: job.exitCode ?? '?' })}
        </span>
        {job.running && (
          <Button size="sm" variant="outline" className="h-6 gap-1 px-2 text-[11px]" disabled={stopping} onClick={() => void stop()}>
            <Square aria-hidden className="size-3" />
            {t('workbench.stop')}
          </Button>
        )}
      </div>
      {lines.length > 0 && (
        <>
          <pre className="overflow-x-auto rounded-lg bg-muted/40 px-2 py-1.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-all text-muted-foreground">
            {open ? job.output : tail}
          </pre>
          {lines.length > TAIL_LINES && (
            <button
              type="button"
              aria-expanded={open}
              onClick={() => setOpen(o => !o)}
              className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
            >
              <ChevronRight aria-hidden className={cn('size-3', open && 'rotate-90')} />
              {open ? t('workbench.jobShowLess') : t('workbench.jobShowAll', { count: lines.length })}
            </button>
          )}
        </>
      )}
    </div>
  )
}
