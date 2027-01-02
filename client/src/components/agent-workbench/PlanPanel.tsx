import { useState } from 'react'
import { ChevronRight, Circle, CircleCheck, CircleDot } from 'lucide-react'
import { useI18n } from '@/i18n'
import type { TodoItem } from '@/lib/agent-api'
import { cn } from '@/lib/utils'

// The agent's plan, pinned above the composer. Collapsed it is one line with
// the progress and the item in progress; open it lists every item.

export function PlanPanel({ todos }: { todos: TodoItem[] }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(true)
  if (todos.length === 0) return null
  const done = todos.filter(item => item.status === 'done').length
  const active = todos.find(item => item.status === 'in_progress')

  return (
    <div role="region" aria-label={t('workbench.planLabel')} className="mx-4 mb-1 rounded-xl border bg-card/60 text-xs">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(o => !o)}
        className="flex w-full min-w-0 items-center gap-2 px-3 py-1.5 text-left"
      >
        <ChevronRight aria-hidden className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
        <span className="shrink-0 font-medium">{t('workbench.planTitle')}</span>
        <span className="shrink-0 font-mono tabular-nums text-muted-foreground">{`${done}/${todos.length}`}</span>
        {!open && active && <span className="min-w-0 truncate text-muted-foreground">{active.text}</span>}
      </button>
      {open && (
        <ol className="max-h-48 space-y-0.5 overflow-y-auto px-3 pb-2">
          {todos.map(item => (
            <li key={item.id} data-status={item.status} className="flex items-start gap-2 py-0.5">
              {item.status === 'done' ? (
                <CircleCheck aria-label={t('workbench.todoDone')} className="mt-px size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.5} />
              ) : item.status === 'in_progress' ? (
                <CircleDot aria-label={t('workbench.todoActive')} className="mt-px size-3.5 shrink-0 text-foreground" strokeWidth={1.5} />
              ) : (
                <Circle aria-label={t('workbench.todoPending')} className="mt-px size-3.5 shrink-0 text-muted-foreground/60" strokeWidth={1.5} />
              )}
              <span
                className={cn(
                  'min-w-0 wrap-break-word',
                  item.status === 'done' && 'text-muted-foreground line-through',
                  item.status === 'in_progress' && 'font-medium',
                )}
              >
                {item.text}
              </span>
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}
