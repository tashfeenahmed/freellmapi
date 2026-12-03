import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { apiFetch } from '@/lib/api'
import { formatTokens } from '@/lib/routing'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Badge } from '@/components/ui/badge'
import { useI18n } from '@/i18n'

type UsageRange = '24h' | '7d' | '30d' | '90d' | 'all'

const USAGE_RANGES: readonly UsageRange[] = ['24h', '7d', '30d', '90d', 'all']
const RANGE_LABEL_KEYS: Record<UsageRange, string> = {
  '24h': 'analytics.range24h',
  '7d': 'analytics.range7d',
  '30d': 'analytics.range30d',
  '90d': 'analytics.range90d',
  all: 'analytics.rangeAll',
}
const REFRESH_MS = 30_000

interface UsageCounts {
  requests: number
  successCount: number
  errorCount: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
}

interface ApiKeyUsageRow extends UsageCounts {
  id: number
  kind: 'unified' | 'client'
  name: string
  maskedKey: string | null
  enabled: boolean
  deleted: boolean
  lastUsedHour: string | null
  tokenShare: number
}

interface ApiKeyUsageResponse {
  range: UsageRange
  since: string
  totals: UsageCounts
  keys: ApiKeyUsageRow[]
}

interface StatProps {
  label: string
  value: string
  hint?: string
}

function Stat({ label, value, hint }: StatProps) {
  return (
    <div className="rounded-2xl border bg-background px-4 py-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-lg font-semibold tabular-nums mt-0.5">{value}</p>
      {hint && <p className="text-[11px] text-muted-foreground mt-0.5">{hint}</p>}
    </div>
  )
}

// 'YYYY-MM-DD HH:00:00' UTC hour key -> the viewer's local date and hour.
function formatHour(hour: string | null, locale: string): string {
  if (!hour) return '—'
  const date = new Date(hour.replace(' ', 'T') + 'Z')
  if (Number.isNaN(date.getTime())) return hour
  return date.toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })
}

function formatCount(n: number, locale: string): string {
  return n.toLocaleString(locale)
}

// Requests and tokens per gateway API key (the unified key and every client
// key), plus their combined total, read from /api/analytics/api-keys.
export function ApiKeyUsageSection() {
  const { t, locale } = useI18n()
  const [range, setRange] = useState<UsageRange>('30d')

  const { data, isLoading, isError } = useQuery<ApiKeyUsageResponse>({
    queryKey: ['api-key-usage', range],
    queryFn: () => apiFetch<ApiKeyUsageResponse>(`/api/analytics/api-keys?range=${range}`),
    refetchInterval: REFRESH_MS,
  })

  const totals = data?.totals
  const successRate = totals && totals.successCount + totals.errorCount > 0
    ? Math.round((totals.successCount / (totals.successCount + totals.errorCount)) * 100)
    : null

  return (
    <section className="rounded-3xl border bg-card p-5 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-medium">{t('keys.usageTitle')}</h2>
          <p className="text-xs text-muted-foreground mt-0.5">{t('keys.usageDesc')}</p>
        </div>
        <SegmentedControl
          value={range}
          onValueChange={(v) => setRange(v as UsageRange)}
          options={USAGE_RANGES.map(r => ({ value: r, label: t(RANGE_LABEL_KEYS[r]) }))}
          ariaLabel={t('keys.usageRangeAria')}
        />
      </div>

      {isError && <p className="text-xs text-destructive">{t('keys.usageError')}</p>}
      {isLoading && <p className="text-xs text-muted-foreground">{t('common.loading')}</p>}

      {totals && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <Stat label={t('keys.usageRequests')} value={formatCount(totals.requests, locale)}
            hint={successRate == null ? undefined : t('keys.usageSuccessRate', { rate: successRate })} />
          <Stat label={t('keys.usageTotalTokens')} value={formatTokens(totals.totalTokens)} />
          <Stat label={t('keys.usageInputTokens')} value={formatTokens(totals.inputTokens)} />
          <Stat label={t('keys.usageOutputTokens')} value={formatTokens(totals.outputTokens)} />
        </div>
      )}

      {data && (
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('keys.usageKey')}</TableHead>
                <TableHead className="text-end">{t('keys.usageRequests')}</TableHead>
                <TableHead className="text-end">{t('keys.usageErrors')}</TableHead>
                <TableHead className="text-end">{t('keys.usageInputTokens')}</TableHead>
                <TableHead className="text-end">{t('keys.usageOutputTokens')}</TableHead>
                <TableHead className="min-w-36">{t('keys.usageShare')}</TableHead>
                <TableHead>{t('keys.usageLastUsed')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.keys.map(k => (
                <TableRow key={k.id}>
                  <TableCell>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-medium">{k.kind === 'unified' ? t('keys.usageUnified') : k.name}</span>
                      {k.maskedKey && <code className="font-mono text-[11px] text-muted-foreground">{k.maskedKey}</code>}
                      {k.deleted && <Badge variant="outline">{t('keys.usageDeleted')}</Badge>}
                      {!k.deleted && !k.enabled && <Badge variant="outline">{t('keys.usageDisabled')}</Badge>}
                    </div>
                  </TableCell>
                  <TableCell className="text-end tabular-nums text-xs">{formatCount(k.requests, locale)}</TableCell>
                  <TableCell className="text-end tabular-nums text-xs">{formatCount(k.errorCount, locale)}</TableCell>
                  <TableCell className="text-end tabular-nums text-xs">{formatTokens(k.inputTokens)}</TableCell>
                  <TableCell className="text-end tabular-nums text-xs">{formatTokens(k.outputTokens)}</TableCell>
                  <TableCell>
                    <div className="flex items-center gap-2">
                      <div className="h-1.5 flex-1 rounded-full bg-muted overflow-hidden" aria-hidden>
                        <div className="h-full rounded-full bg-primary" style={{ width: `${Math.round(k.tokenShare * 100)}%` }} />
                      </div>
                      <span className="text-[11px] tabular-nums text-muted-foreground w-9 text-end">
                        {Math.round(k.tokenShare * 100)}%
                      </span>
                    </div>
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground whitespace-nowrap">{formatHour(k.lastUsedHour, locale)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </section>
  )
}
