import { useEffect, useMemo, useState } from 'react'
import { useI18n } from '@/i18n'
import { providerLabel, type RoutingData } from '@/lib/routing'
import { Tooltip } from '@/components/tooltip'

/**
 * Cap choices both concurrency choosers offer (#2401). '' means "Default" — nothing
 * stored, so the next level (the global cap, then the environment) decides; 0 is an
 * explicit unlimited. The numbers themselves are not localized: they're numbers.
 */
export const KEY_CAP_CHOICES = [1, 2, 5, 10, 20, 50, 100]

/**
 * Per-provider overrides of the max-in-flight-requests-per-key cap (#2401).
 *
 * One compact chooser per provider that actually has keys, so a relay that allows one
 * request per account can be capped without holding every other provider to the same
 * number. 'Unlimited' for one provider is that provider opting out of a global cap,
 * which is why the option is offered even when the global cap is unset.
 */
export function KeyConcurrencyOverrides({
  routing,
  platforms,
  saving,
  onSave,
}: {
  routing: RoutingData | undefined
  platforms: string[]
  saving: boolean
  onSave: (overrides: Record<string, number | null>) => void
}) {
  const { t } = useI18n()
  const stored = routing?.maxConcurrencyPerKeyOverrides ?? {}
  // The routing query re-reads the stored map on every poll, which would snap a select
  // back to the previous value while its own save is still in flight. Hold the
  // just-chosen value until the server's map agrees.
  const storedSnapshot = JSON.stringify(stored)
  const [pending, setPending] = useState<Record<string, string>>({})
  useEffect(() => { setPending({}) }, [storedSnapshot])

  const rows = useMemo(() => [...platforms].sort(), [platforms])
  if (rows.length === 0) return null

  function choose(platform: string, value: string) {
    setPending(prev => ({ ...prev, [platform]: value }))
    onSave({ [platform]: value === '' ? null : Number(value) })
  }

  return (
    <div className="flex flex-col gap-1.5">
      <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
        {t('keys.provider')}
        <Tooltip text={t('strategies.maxConcurrencyPerKeyHint')}>
          <span className="cursor-help underline decoration-dotted underline-offset-2">?</span>
        </Tooltip>
      </span>
      <div className="flex max-h-44 flex-wrap items-center gap-x-3 gap-y-1.5 overflow-y-auto">
        {rows.map(platform => {
          const value = pending[platform] ?? (stored[platform] === undefined ? '' : String(stored[platform]))
          return (
            <label key={platform} className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <span className="max-w-32 truncate">{providerLabel({ platform })}</span>
              <select
                value={value}
                disabled={saving || routing === undefined}
                onChange={e => choose(platform, e.target.value)}
                className="rounded-lg border bg-background px-2 py-1 text-xs text-foreground"
              >
                <option value="">{t('strategies.maxConcurrencyPerKeyDefault')}</option>
                <option value="0">{t('strategies.maxConcurrencyPerKeyUnlimited')}</option>
                {KEY_CAP_CHOICES.map(cap => (
                  <option key={cap} value={String(cap)}>{String(cap)}</option>
                ))}
              </select>
            </label>
          )
        })}
      </div>
    </div>
  )
}
