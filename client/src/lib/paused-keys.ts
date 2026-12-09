import type { ApiKey } from '../../../shared/types'
import { isSearchPlatform } from './search'

export interface CatalogProviderEntry {
  platform: string
  name: string
  kind?: 'chat' | 'search'
  supportsChat?: boolean
  keyless?: boolean
  configured: boolean
  keyCount?: number
  enabledKeyCount?: number
  modelCount?: number
  bestRank?: number | null
}

export interface PausedKeysState {
  /** Number of enabled chat keys currently paused by free-limit cooldowns. */
  pausedCount: number
  /** Earliest epoch ms when a paused key comes back, or null if unknown. */
  soonestResumeAtMs: number | null
  /** True when 0 or 1 keys are paused, or every paused key returns in the same minute. */
  allReturnSameMinute: boolean
  /** Number of distinct chat providers with at least one enabled key. */
  configuredProviderCount: number
}

/**
 * Soonest active non-checkin cooldown expiry for a single key, or null when
 * the key is not paused.
 */
export function keyPausedUntil(key: Pick<ApiKey, 'enabled' | 'cooldowns'>, now = Date.now()): number | null {
  if (!key.enabled || !Array.isArray(key.cooldowns) || key.cooldowns.length === 0) return null
  let soonest: number | null = null
  for (const c of key.cooldowns) {
    if (c.source === 'checkin') continue
    if (typeof c.expiresAtMs !== 'number' || c.expiresAtMs <= now) continue
    if (soonest === null || c.expiresAtMs < soonest) soonest = c.expiresAtMs
  }
  return soonest
}

/**
 * Roll active key cooldowns up into a calm summary for dashboard status views.
 * Ignores disabled keys, search-only providers, and APINex website check-in
 * pauses (which have their own dedicated notice).
 */
export function summarizePausedKeys(keys: readonly ApiKey[] | unknown, now = Date.now()): PausedKeysState {
  const configuredProviders = new Set<string>()
  let pausedCount = 0
  let soonestResumeAtMs: number | null = null
  let latestResumeAtMs: number | null = null

  if (!Array.isArray(keys)) {
    return { pausedCount: 0, soonestResumeAtMs: null, allReturnSameMinute: true, configuredProviderCount: 0 }
  }

  for (const key of keys as readonly ApiKey[]) {
    if (!key.enabled || isSearchPlatform(key.platform)) continue
    const providerKey = key.platform === 'custom'
      ? `custom:${key.baseUrl || key.id}`
      : key.platform
    configuredProviders.add(providerKey)

    const resumeAt = keyPausedUntil(key, now)
    if (resumeAt !== null) {
      pausedCount += 1
      if (soonestResumeAtMs === null || resumeAt < soonestResumeAtMs) {
        soonestResumeAtMs = resumeAt
      }
      if (latestResumeAtMs === null || resumeAt > latestResumeAtMs) {
        latestResumeAtMs = resumeAt
      }
    }
  }

  const allReturnSameMinute =
    pausedCount <= 1 ||
    (soonestResumeAtMs !== null &&
      latestResumeAtMs !== null &&
      Math.floor(soonestResumeAtMs / 60_000) === Math.floor(latestResumeAtMs / 60_000))

  return {
    pausedCount,
    soonestResumeAtMs,
    allReturnSameMinute,
    configuredProviderCount: configuredProviders.size,
  }
}

/**
 * Format a resume epoch timestamp as a short local clock time.
 * Uses no leading zero in 12-hour locales ("8:21 PM", not "08:21 PM") and
 * keeps the browser locale's native format otherwise.
 */
export function formatPauseReturnTime(resumeAtMs: number, locale?: string): string {
  const date = new Date(resumeAtMs)
  if (Number.isNaN(date.getTime())) return ''
  const targetLocale = locale || undefined
  const hour12 = new Intl.DateTimeFormat(targetLocale, { hour: 'numeric', minute: '2-digit' }).resolvedOptions().hour12
  return date.toLocaleTimeString(targetLocale, {
    hour: hour12 ? 'numeric' : '2-digit',
    minute: '2-digit',
  })
}

/**
 * Pick unconfigured free chat providers from the runtime catalog data, ranked
 * by catalog model coverage and intelligence rank (no hard-coded names).
 */
export function pickSuggestedProviders(
  providers: readonly CatalogProviderEntry[] | unknown,
  limit = 4,
): CatalogProviderEntry[] {
  if (!Array.isArray(providers)) return []
  return (providers as readonly CatalogProviderEntry[])
    .filter(p => !p.configured && p.kind !== 'search' && p.supportsChat !== false && (p.modelCount ?? 0) > 0)
    .sort((a, b) => {
      const countDiff = (b.modelCount ?? 0) - (a.modelCount ?? 0)
      if (countDiff !== 0) return countDiff
      const rankA = a.bestRank ?? Number.MAX_SAFE_INTEGER
      const rankB = b.bestRank ?? Number.MAX_SAFE_INTEGER
      if (rankA !== rankB) return rankA - rankB
      return a.name.localeCompare(b.name)
    })
    .slice(0, limit)
}
