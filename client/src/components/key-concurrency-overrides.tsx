import { useI18n } from '@/i18n'
import { PLATFORMS } from '@/components/keys/shared-data'
import { keyCapChoices, type RoutingData } from '@/lib/routing'

const nameOf = (platform: string) => PLATFORMS.find(p => p.value === platform)?.label ?? platform
const byName = (a: string, b: string) => nameOf(a).localeCompare(nameOf(b))

/**
 * Per-provider limits on requests in the air per key (#2401). Only providers that
 * have their own limit take a row; the picker adds one, starting at one at a time.
 */
export function KeyConcurrencyOverrides({
  routing,
  platforms,
  saving,
  disabled,
  onSave,
}: {
  routing: RoutingData | undefined
  platforms: string[]
  /** The change being saved, shown until the server's answer replaces it. */
  saving: Record<string, number | null> | undefined
  disabled: boolean
  onSave: (overrides: Record<string, number | null>) => void
}) {
  const { t } = useI18n()
  const shown = Object.entries({ ...routing?.maxConcurrencyPerKeyOverrides, ...saving })
    .filter((entry): entry is [string, number] => entry[1] !== null)
    .sort(([a], [b]) => byName(a, b))
  const limited = new Set(shown.map(([platform]) => platform))
  const addable = platforms.filter(platform => !limited.has(platform)).sort(byName)

  if (shown.length === 0 && addable.length === 0) return null

  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 ps-4">
      {shown.map(([platform, cap]) => (
        <label key={platform} className="inline-flex items-center gap-2 text-xs text-muted-foreground">
          <span className="max-w-40 truncate">{nameOf(platform)}</span>
          <select
            value={String(cap)}
            disabled={disabled}
            onChange={e => onSave({ [platform]: e.target.value === '' ? null : Number(e.target.value) })}
            className="rounded-lg border bg-background px-2 py-1.5 text-xs text-foreground"
          >
            <option value="">{t('strategies.maxConcurrencyPerKeyDefault')}</option>
            <option value="0">{t('strategies.maxConcurrencyPerKeyUnlimited')}</option>
            {keyCapChoices(cap).map(n => (
              <option key={n} value={String(n)}>{n}</option>
            ))}
          </select>
        </label>
      ))}
      {addable.length > 0 && (
        <select
          value=""
          aria-label={t('strategies.maxConcurrencyPerKeyAdd')}
          disabled={disabled}
          onChange={e => onSave({ [e.target.value]: 1 })}
          className="rounded-lg border bg-background px-2 py-1.5 text-xs text-foreground"
        >
          <option value="" disabled>{t('strategies.maxConcurrencyPerKeyAdd')}</option>
          {addable.map(platform => <option key={platform} value={platform}>{nameOf(platform)}</option>)}
        </select>
      )}
    </div>
  )
}
