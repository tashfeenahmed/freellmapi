import { useQuery } from '@tanstack/react-query'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { useI18n } from '@/i18n'
import { apiFetch } from '@/lib/api'
import { buildModelOptions } from '@/lib/model-groups'
import type { FallbackEntry } from '@/lib/routing'

interface ChainSummary {
  id: string
  name: string
  type: 'default' | 'custom'
  emoji?: string
}

/**
 * Compact model/chain selector backed by the server's configured router chains
 * and enabled models. Always preserves plain `auto` so tests and fresh setups
 * render a valid selection before routes load.
 */
export function ModelSelector({
  id,
  value,
  onChange,
  disabled,
  ariaLabel,
  className,
}: {
  id?: string
  value: string
  onChange: (model: string) => void
  disabled?: boolean
  ariaLabel?: string
  className?: string
}) {
  const { t } = useI18n()

  const { data: fallbackEntries = [] } = useQuery<FallbackEntry[]>({
    queryKey: ['fallback'],
    queryFn: () => apiFetch<FallbackEntry[]>('/api/fallback'),
    retry: false,
  })
  const { data: chains = [] } = useQuery<ChainSummary[]>({
    queryKey: ['profiles'],
    queryFn: () => apiFetch<ChainSummary[]>('/api/profiles'),
    retry: false,
  })

  const available = Array.isArray(fallbackEntries)
    ? fallbackEntries.filter(e => e.keyCount > 0 && e.enabled)
    : []
  const modelOptions = buildModelOptions(available, true)
    .slice()
    .sort((a, b) => a.sizeTier - b.sizeTier || a.intelligenceRank - b.intelligenceRank || a.label.localeCompare(b.label))

  const chainOptions = Array.isArray(chains)
    ? chains
        .filter(c => c.type === 'custom')
        .map(c => ({
          value: `auto:${c.name.toLowerCase()}`,
          label: c.emoji ? `${c.emoji} ${c.name}` : c.name,
        }))
    : []

  const selectedLabel =
    value === 'auto'
      ? t('workbench.modelAuto')
      : chainOptions.find(c => c.value === value)?.label ??
        modelOptions.find(m => m.value === value)?.label ??
        value

  const hasCurrent =
    value === 'auto' ||
    chainOptions.some(c => c.value === value) ||
    modelOptions.some(m => m.value === value)

  return (
    <Select
      value={value}
      onValueChange={next => {
        if (next) onChange(next)
      }}
      disabled={disabled}
    >
      <SelectTrigger
        id={id}
        size="sm"
        aria-label={ariaLabel ?? t('workbench.model')}
        className={className ?? 'h-7 max-w-[220px] font-mono text-xs'}
      >
        <SelectValue>{selectedLabel}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        <SelectGroup>
          <SelectLabel>{t('workbench.modelRouterGroup')}</SelectLabel>
          <SelectItem value="auto">{t('workbench.modelAuto')}</SelectItem>
          {chainOptions.map(c => (
            <SelectItem key={c.value} value={c.value}>
              {c.label}
            </SelectItem>
          ))}
        </SelectGroup>
        {modelOptions.length > 0 && (
          <SelectGroup>
            <SelectLabel>{t('workbench.modelDirectGroup')}</SelectLabel>
            {modelOptions.map(m => (
              <SelectItem key={m.value} value={m.value}>
                {m.label}
              </SelectItem>
            ))}
          </SelectGroup>
        )}
        {!hasCurrent && (
          <SelectGroup>
            <SelectItem value={value}>{value}</SelectItem>
          </SelectGroup>
        )}
      </SelectContent>
    </Select>
  )
}
