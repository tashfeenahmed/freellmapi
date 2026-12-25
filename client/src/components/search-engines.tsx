import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  DndContext,
  closestCenter,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core'
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { ArrowDown, ArrowUp } from 'lucide-react'
import { apiFetch } from '@/lib/api'
import { dragDots } from '@/components/model-table'
import { Switch } from '@/components/ui/switch'
import { CardSkeleton } from '@/components/ui/skeleton'
import { PageHeader } from '@/components/page-header'
import { ModelsTabs } from '@/components/models-tabs'
import { UsageSummaryCard } from '@/components/usage-summary-card'
import { useI18n } from '@/i18n'
import { engineChain, freeFromDate, invalidateSearchQueries, moveEngine, type SearchAnalytics, type SearchEngine } from '@/lib/search'
import { useSearchReadiness } from '@/hooks/use-search-readiness'
import { SearchReadinessNotice } from './search-readiness-notice'

const pill = 'text-[10px] rounded-full px-1.5 py-0.5 bg-muted text-muted-foreground'

// One engine from the catalog's `searchEngines` section. Its position in the
// failover order is shown as a number; the first enabled engine is the
// default. Drag the handle or use the arrows to change the order (#2631);
// "Make default" stays as the one-click way to the top.
function SearchEngineCard({
  engine: e,
  position,
  index,
  count,
  isDefault,
  onToggle,
  onMove,
  pending,
}: {
  engine: SearchEngine
  position: number | null
  /** Place in the full list, switched-off engines included: what the server's
   *  `priority` means. `position` is the number shown, enabled engines only. */
  index: number
  count: number
  isDefault: boolean
  onToggle: (enabled: boolean) => void
  onMove: (to: number) => void
  pending: boolean
}) {
  const { t, locale } = useI18n()
  const queryClient = useQueryClient()
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: e.id })
  const test = useMutation({
    mutationFn: () => apiFetch(`/api/search/engines/${e.id}/test`, {
      method: 'POST', body: JSON.stringify({ query: 'OpenAI' }),
    }),
    onSettled: () => invalidateSearchQueries(queryClient),
  })
  const freeFrom = freeFromDate(e.premiumSince)
  const features = e.features ?? {}
  return (
    <section
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={`rounded-3xl border bg-card p-5 ${e.enabled ? '' : 'opacity-60'} ${isDragging ? 'relative z-10 shadow-lg' : ''}`}
    >
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <span className="font-mono text-sm font-medium">{e.engineId}</span>
        {e.creditsPerQuery != null && (
          <span className={`${pill} tabular-nums`}>
            {e.creditsPerQuery === 1
              ? t('search.creditsPerSearchOne')
              : t('search.creditsPerSearchOther', { count: e.creditsPerQuery })}
          </span>
        )}
        {freeFrom && (
          <span className="text-[10px] rounded-full px-1.5 py-0.5 bg-amber-600/15 text-amber-700 dark:bg-amber-400/15 dark:text-amber-400">
            {t('search.premiumBadge', {
              date: freeFrom.toLocaleDateString(locale, { day: 'numeric', month: 'short' }),
            })}
          </span>
        )}
        {features.news && <span className={pill}>{t('search.featureNews')}</span>}
        {features.answer && <span className={pill}>{t('search.featureAnswer')}</span>}
        {features.fullContent && <span className={pill}>{t('search.featureFullContent')}</span>}
        {/* One working key needs no count: the row already works. */}
        {(e.keyCount > 1 || e.healthyKeyCount < e.keyCount) && (
          <span className={`${pill} tabular-nums`}>
            {t('search.healthyKeys', { healthy: e.healthyKeyCount, total: e.keyCount })}
          </span>
        )}
        {isDefault ? (
          <span className="text-xs text-muted-foreground">{t('search.default')}</span>
        ) : e.enabled && (
          <button
            type="button"
            onClick={() => onMove(0)}
            className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground disabled:opacity-50"
          >
            {t('search.makeDefault')}
          </button>
        )}
        <span className="flex-1" />
        <span className="text-xs text-muted-foreground tabular-nums">
          {t('search.thisMonth', { count: e.searchesThisMonth })}
        </span>
      </div>

      <div className="flex items-center gap-3">
        {/* Phones have no room for the handle; the arrows do the same job. */}
        {count > 1 && (
          <button
            type="button"
            {...attributes}
            {...listeners}
            aria-label={`${t('models.dragToReorder')}: ${e.displayName}`}
            className="hidden touch-none cursor-grab text-muted-foreground/50 transition-colors sm:block hover:text-foreground active:cursor-grabbing"
          >
            {dragDots}
          </button>
        )}
        <span className="w-4 text-center text-xs text-muted-foreground tabular-nums">{position ?? '–'}</span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2">
            <span className="text-sm font-medium">{e.displayName}</span>
            {e.keyCount === 0 && (
              <span className="whitespace-nowrap text-[10px] rounded-full px-1.5 py-0.5 bg-amber-600/15 text-amber-700 dark:bg-amber-400/15 dark:text-amber-400">
                {t('models.noKey')}
              </span>
            )}
          </div>
          <div className="truncate text-[11px] text-muted-foreground">
            {[e.platform, e.quotaLabel].filter(Boolean).join(' · ')}
          </div>
        </div>
        {count > 1 && (
          <div className="flex gap-0.5">
            <button
              type="button"
              onClick={() => onMove(index - 1)}
              disabled={index === 0}
              aria-label={`${t('embeddings.moveUp')}: ${e.displayName}`}
              className="rounded-md p-1 text-muted-foreground/60 transition-colors hover:text-foreground disabled:opacity-25"
            >
              <ArrowUp className="size-3.5" />
            </button>
            <button
              type="button"
              onClick={() => onMove(index + 1)}
              disabled={index === count - 1}
              aria-label={`${t('embeddings.moveDown')}: ${e.displayName}`}
              className="rounded-md p-1 text-muted-foreground/60 transition-colors hover:text-foreground disabled:opacity-25"
            >
              <ArrowDown className="size-3.5" />
            </button>
          </div>
        )}
        <Switch
          checked={e.enabled}
          onCheckedChange={onToggle}
          disabled={pending}
          aria-label={e.displayName}
        />
        <button type="button" className="text-xs underline disabled:opacity-50"
          onClick={() => test.mutate()} disabled={!e.enabled || e.keyCount === 0 || test.isPending}>
          {test.isPending ? t('common.loading') : t('keys.testModel')}
        </button>
      </div>
      {test.isSuccess && <p role="status" className="mt-2 text-xs">{t('common.success')}</p>}
      {test.isError && <p role="alert" className="mt-2 text-xs text-destructive">{test.error.message}</p>}
    </section>
  )
}

// Models → Search: the catalog's search engines in failover order, with the
// same month-to-date usage card the media tabs use. Rows sync from the signed
// catalog like every other modality; the toggles and the order are the
// operator's local overrides.
export function SearchEnginesView() {
  const { t } = useI18n()
  const queryClient = useQueryClient()

  const readiness = useSearchReadiness()
  const engines = readiness.engines
  const isLoading = readiness.loading

  // Only `today` is read here; the month total is the sum of the engine rows.
  const { data: analytics } = useQuery<SearchAnalytics>({
    queryKey: ['analytics', 'search', '30d'],
    queryFn: () => apiFetch('/api/analytics/search?range=30d'),
    refetchInterval: 30_000,
  })

  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: number; enabled: boolean }) =>
      apiFetch(`/api/search/engines/${id}`, { method: 'PATCH', body: JSON.stringify({ enabled }) }),
    onSuccess: () => invalidateSearchQueries(queryClient),
  })

  // Moves show at once and save in the background. Each PATCH is relative to
  // the order the one before it left, so the scope sends them one at a time,
  // and only the last one refetches: an earlier refetch would undo the moves
  // still waiting on screen.
  const move = useMutation({
    mutationKey: ['search-engine-move'],
    scope: { id: 'search-engine-move' },
    mutationFn: ({ id, priority }: { id: number; priority: number }) =>
      apiFetch(`/api/search/engines/${id}`, { method: 'PATCH', body: JSON.stringify({ priority }) }),
    onMutate: async ({ id, priority }) => {
      // Cancel first: cancelling a running refetch puts its old data back.
      await queryClient.cancelQueries({ queryKey: ['search-engines'] })
      queryClient.setQueryData<SearchEngine[]>(['search-engines'], old => old && moveEngine(old, id, priority))
    },
    onSettled: () => {
      if (queryClient.isMutating({ mutationKey: ['search-engine-move'] }) === 1) invalidateSearchQueries(queryClient)
    },
  })

  const sensors = useSensors(
    useSensor(PointerSensor),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )

  // Ties keep the server's own order, which is what it tries engines in and
  // what a move's index counts from.
  const ordered = engines.slice().sort((a, b) => a.priority - b.priority)

  function handleDragEnd({ active, over }: DragEndEvent) {
    const to = over ? ordered.findIndex(e => e.id === over.id) : -1
    if (to < 0 || active.id === over?.id) return
    move.mutate({ id: Number(active.id), priority: to })
  }

  const chain = engineChain(engines)
  const positions = new Map(chain.map((e, i) => [e.id, i + 1]))
  const total = engines.reduce((n, e) => n + e.searchesThisMonth, 0)

  return (
    <div>
      <PageHeader title={t('models.title')} description={t('search.pageDesc')} divider={false} actions={<ModelsTabs />} />

      <div className="space-y-4">
        <p className="text-xs text-muted-foreground">
          {t('search.endpointHint')}{' '}
          <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px]">POST /v1/search</code>{' '}
          {t('search.agentsHint')}
        </p>

        {engines.length > 0 && (
          <UsageSummaryCard
            unit="requests"
            total={total}
            requestsToday={analytics?.today ?? 0}
            rows={ordered.map(e => ({
              label: e.displayName,
              platform: e.platform,
              quotaLabel: e.quotaLabel,
              amount: e.searchesThisMonth,
              requestsToday: 0,
            }))}
          />
        )}

        <SearchReadinessNotice {...readiness} onRetry={readiness.retry} />
        {isLoading ? (
          <>
            <CardSkeleton />
            <CardSkeleton />
          </>
        ) : readiness.failed || ordered.length === 0 ? null : (
          <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
            <SortableContext items={ordered.map(e => e.id)} strategy={verticalListSortingStrategy}>
              {ordered.map((e, i) => (
                <SearchEngineCard
                  key={e.id}
                  engine={e}
                  position={positions.get(e.id) ?? null}
                  index={i}
                  count={ordered.length}
                  isDefault={chain[0]?.id === e.id}
                  onToggle={enabled => toggle.mutate({ id: e.id, enabled })}
                  onMove={to => move.mutate({ id: e.id, priority: to })}
                  pending={toggle.isPending}
                />
              ))}
            </SortableContext>
          </DndContext>
        )}
      </div>
    </div>
  )
}
