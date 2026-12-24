import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useI18n } from '@/i18n'
import { apiFetch } from '@/lib/api'
import { Tooltip } from '@/components/tooltip'

// Minimum reliability floor (#filter): drop models whose observed success rate
// falls below this decimal from routing. Independent of the routing-strategy
// snapshot — it lives in settings, so it has its own query + mutation.
async function fetchFloor(): Promise<number | null> {
  const data = await apiFetch<{ floor: number | null }>('/api/settings/min-reliability-floor')
  return data.floor
}

/** A floor the server accepts: empty (off) or a decimal from 0 to 1. */
function isFloorText(text: string): boolean {
  return /^0?\.\d+$|^1(\.0+)?$|^0$/.test(text) && Number(text) <= 1
}

export function ReliabilityFloorControl() {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const { data } = useQuery({ queryKey: ['settings', 'min-reliability-floor'], queryFn: fetchFloor })
  const floor = data ?? null

  const [text, setText] = useState(floor == null ? '' : String(floor))
  // The person is typing: a poll or another tab must not overwrite the draft.
  const [editing, setEditing] = useState(false)
  // Re-sync when the server value changes under us (poll, or another tab).
  // Adjusted during render, not from an effect, so the new value lands in
  // this same render.
  const [seenFloorKey, setSeenFloorKey] = useState(`${floor}:${editing}`)
  const floorKey = `${floor}:${editing}`
  if (floorKey !== seenFloorKey) {
    setSeenFloorKey(floorKey)
    if (!editing) setText(floor == null ? '' : String(floor))
  }

  const mutation = useMutation({
    mutationFn: (value: number | null) =>
      apiFetch('/api/settings/min-reliability-floor', {
        method: 'PUT',
        body: JSON.stringify({ floor: value }),
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['settings', 'min-reliability-floor'] }),
  })

  const invalid = text !== '' && !isFloorText(text)

  // Saved on Enter or when the field loses focus, never per keystroke: a
  // partial value such as "0." must not reach the live router (#2384).
  function commit() {
    setEditing(false)
    if (invalid) return
    const next = text === '' ? null : Number(text)
    if (next === floor) return
    mutation.mutate(next)
  }

  return (
    <label className="inline-flex items-center gap-2 text-xs text-muted-foreground">
      <span>{t('strategies.minReliabilityFloor')}</span>
      <input
        type="number"
        min={0}
        max={1}
        step={0.05}
        value={text}
        placeholder={t('strategies.minReliabilityFloorOff')}
        aria-invalid={invalid || undefined}
        onChange={e => { setEditing(true); setText(e.target.value) }}
        onBlur={commit}
        onKeyDown={e => {
          if (e.key === 'Enter') { e.preventDefault(); commit() }
          if (e.key === 'Escape') { setEditing(false); setText(floor == null ? '' : String(floor)) }
        }}
        className="w-16 rounded-lg border bg-background px-2 py-1.5 text-xs text-foreground tabular-nums outline-none focus:border-foreground/30"
      />
      <Tooltip text={t('strategies.minReliabilityFloorHint')}>
        <span className="cursor-help underline decoration-dotted underline-offset-2">?</span>
      </Tooltip>
      {invalid && <span className="text-destructive">0–1</span>}
    </label>
  )
}
