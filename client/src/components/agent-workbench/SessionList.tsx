import { Plus } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useI18n } from '@/i18n'
import type { AgentSession } from '@/lib/agent-api'

// The workbench's left column: one row per session (title, its agent/… branch,
// and how many files it has changed), plus the way to start a new one.
export function SessionList({
  sessions,
  selectedId,
  counts,
  onSelect,
  onNew,
}: {
  sessions: AgentSession[]
  selectedId: string | null
  /** Uncommitted file count per session id; absent while still loading. */
  counts: Record<string, number | undefined>
  onSelect: (id: string) => void
  onNew: () => void
}) {
  const { t } = useI18n()
  return (
    <nav aria-label={t('workbench.sessions')} className="flex w-[210px] shrink-0 flex-col border-e bg-card">
      <div className="flex shrink-0 flex-col gap-2 border-b border-border/40 p-2">
        <p className="px-1 pt-1 text-xs font-medium text-muted-foreground">{t('workbench.sessions')}</p>
        <Button variant="outline" size="sm" className="w-full justify-center gap-2" onClick={onNew}>
          <Plus className="size-4" />
          <span className="truncate">{t('workbench.newSession')}</span>
        </Button>
      </div>
      <ul className="min-h-0 flex-1 space-y-0.5 overflow-y-auto p-1.5">
        {sessions.map(s => {
          const count = counts[s.id]
          return (
            <li key={s.id}>
              <button
                type="button"
                onClick={() => onSelect(s.id)}
                aria-current={s.id === selectedId ? 'true' : undefined}
                className={`w-full rounded-lg px-2 py-1.5 text-left transition-colors ${
                  s.id === selectedId ? 'bg-muted' : 'hover:bg-muted/60'
                }`}
              >
                <span className="block truncate text-sm">{s.title || t('workbench.untitled')}</span>
                <span className="block truncate font-mono text-[11px] text-muted-foreground">{s.branch}</span>
                {count !== undefined && (
                  <Badge variant="outline" className="mt-1 h-4 px-1.5 text-[10px] font-normal text-muted-foreground">
                    {count === 1 ? t('workbench.fileCountOne') : t('workbench.fileCount', { count })}
                  </Badge>
                )}
              </button>
            </li>
          )
        })}
      </ul>
    </nav>
  )
}
