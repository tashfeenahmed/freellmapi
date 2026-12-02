import { useQuery } from '@tanstack/react-query'
import { useInRouterContext, useNavigate } from 'react-router-dom'
import { Clock, Plus } from 'lucide-react'
import { apiFetch } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { useI18n } from '@/i18n'
import type { ApiKey, Platform } from '../../../shared/types'
import {
  formatPauseReturnTime,
  pickSuggestedProviders,
  summarizePausedKeys,
  type CatalogProviderEntry,
} from '@/lib/paused-keys'

interface ProvidersCatalogResponse {
  providers?: CatalogProviderEntry[]
}

export interface PausedKeysBannerProps {
  /** Called when the user clicks "Add more providers" or a suggested provider chip. */
  onAddProvider?: (platform?: Platform) => void
  /**
   * Optional explicit pause snapshot (e.g. from a Playground 429 or model Test
   * response). When omitted, the banner reads live state from /api/keys.
   */
  override?: {
    pausedCount?: number
    soonestResumeAtMs?: number | null
    allReturnSameMinute?: boolean
  }
  /** Compact layout for dialogs and chat bubbles. */
  compact?: boolean
  className?: string
}

function keysPath(platform?: Platform): string {
  return platform ? `/keys?add=${encodeURIComponent(platform)}` : '/keys'
}

function RouterAwareBanner(props: PausedKeysBannerProps) {
  const navigate = useNavigate()
  return (
    <PausedKeysBannerInner
      {...props}
      onAddProvider={props.onAddProvider ?? (platform => navigate(keysPath(platform)))}
    />
  )
}

/**
 * Calm status block shown whenever keys are paused by provider free limits.
 * Separated by background shades only (no border lines) to match the dashboard
 * design system. When the user only has one or two providers set up, suggests
 * additional free chat providers from the runtime catalog.
 */
export function PausedKeysBanner(props: PausedKeysBannerProps) {
  const inRouter = useInRouterContext()
  if (props.onAddProvider || !inRouter) {
    return (
      <PausedKeysBannerInner
        {...props}
        onAddProvider={props.onAddProvider ?? (platform => {
          if (typeof window !== 'undefined') window.location.assign(keysPath(platform))
        })}
      />
    )
  }
  return <RouterAwareBanner {...props} />
}

function PausedKeysBannerInner({
  onAddProvider,
  override,
  compact = false,
  className = '',
}: PausedKeysBannerProps & { onAddProvider: (platform?: Platform) => void }) {
  const { t } = useI18n()

  const { data: keys = [] } = useQuery<ApiKey[]>({
    queryKey: ['keys'],
    queryFn: () => apiFetch('/api/keys'),
    refetchInterval: 30_000,
  })

  const { data: providersData } = useQuery<ProvidersCatalogResponse>({
    queryKey: ['keys-providers'],
    queryFn: () => apiFetch('/api/keys/providers'),
  })

  const live = summarizePausedKeys(keys)
  const pausedCount = override?.pausedCount !== undefined
    ? (override.pausedCount > 0 ? override.pausedCount : live.pausedCount)
    : live.pausedCount
  const resumeAtMs = override?.soonestResumeAtMs !== undefined
    ? (override.soonestResumeAtMs ?? live.soonestResumeAtMs)
    : live.soonestResumeAtMs
  const allReturnSameMinute = override?.allReturnSameMinute !== undefined
    ? override.allReturnSameMinute
    : (override?.pausedCount !== undefined && override.pausedCount !== live.pausedCount
      ? false
      : live.allReturnSameMinute)

  // Without an explicit override, hide when nothing is paused.
  if (!override && pausedCount === 0) return null

  const formattedTime = resumeAtMs != null ? formatPauseReturnTime(resumeAtMs) : ''
  let headline: string
  if (pausedCount === 1) {
    headline = formattedTime
      ? t('pausedKeys.oneWithTime', { time: formattedTime })
      : t('pausedKeys.oneNoTime')
  } else if (pausedCount > 1) {
    headline = formattedTime
      ? t(allReturnSameMinute ? 'pausedKeys.manyWithTime' : 'pausedKeys.manyFirstWithTime', { count: pausedCount, time: formattedTime })
      : t('pausedKeys.manyNoTime', { count: pausedCount })
  } else {
    headline = formattedTime
      ? t('pausedKeys.allNoCountWithTime', { time: formattedTime })
      : t('pausedKeys.allNoCount')
  }

  const catalogProviders = Array.isArray(providersData?.providers) ? providersData.providers : []
  const lowProviderCount = live.configuredProviderCount > 0 && live.configuredProviderCount <= 2
  const suggested = lowProviderCount ? pickSuggestedProviders(catalogProviders, 4) : []

  return (
    <section
      role="status"
      data-testid="paused-keys-banner"
      className={`rounded-2xl bg-amber-500/10 text-foreground dark:bg-amber-400/12 ${compact ? 'px-3.5 py-3' : 'px-4 py-3.5 sm:px-5 sm:py-4'} ${className}`}
    >
      <div className={`flex flex-col gap-3 ${compact ? '' : 'sm:flex-row sm:items-start sm:justify-between'}`}>
        <div className="flex min-w-0 items-start gap-3">
          <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-xl bg-amber-500/15 text-amber-700 dark:bg-amber-400/15 dark:text-amber-300">
            <Clock className="size-4" aria-hidden="true" />
          </span>
          <div className="min-w-0 space-y-1.5">
            <p className="text-sm font-medium leading-snug text-foreground">
              {headline}
            </p>
            {lowProviderCount && (
              <div className="space-y-1.5">
                <p className="text-xs leading-relaxed text-foreground/75">
                  {t('pausedKeys.moreProvidersHint')}
                </p>
                {suggested.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5" data-testid="paused-keys-suggestions">
                    <span className="text-xs text-foreground/70">{t('pausedKeys.tryAdding')}</span>
                    {suggested.map(provider => (
                      <button
                        key={provider.platform}
                        type="button"
                        onClick={() => onAddProvider(provider.platform as Platform)}
                        className="inline-flex items-center gap-1 rounded-full bg-background/85 px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:bg-background/45 dark:hover:bg-background/75"
                      >
                        <Plus className="size-3 text-amber-700 dark:text-amber-300" aria-hidden="true" />
                        {provider.name}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        <div className={compact ? 'pl-11' : 'shrink-0 pl-11 sm:pl-0'}>
          <Button size="sm" onClick={() => onAddProvider()}>
            <Plus className="size-3.5" aria-hidden="true" />
            {t('pausedKeys.addMoreProviders')}
          </Button>
        </div>
      </div>
    </section>
  )
}
