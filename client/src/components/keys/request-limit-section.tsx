import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { apiFetch } from '@/lib/api'
import { useI18n } from '@/i18n'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

interface RateLimit {
  /** null = the default */
  rpm: number | null
  defaultRpm: number
}

/** Requests per minute that one IP address may send to the model API (#2575). */
export function RequestLimitSection() {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const [draft, setDraft] = useState<string | null>(null)
  const { data } = useQuery<RateLimit>({
    queryKey: ['rate-limit'],
    queryFn: () => apiFetch('/api/settings/rate-limit'),
  })
  const save = useMutation({
    mutationFn: (rpm: number | null) => apiFetch<RateLimit>('/api/settings/rate-limit', {
      method: 'PUT',
      body: JSON.stringify({ rpm }),
    }),
    onSuccess: saved => {
      queryClient.setQueryData(['rate-limit'], saved)
      setDraft(null)
    },
  })
  const savedText = data?.rpm == null ? '' : String(data.rpm)
  const value = draft ?? savedText

  return (
    <section className="rounded-3xl border bg-card p-5">
      <h2 className="text-sm font-medium">{t('keys.requestLimitTitle')}</h2>
      <p className="mt-0.5 max-w-prose text-xs text-muted-foreground">{t('keys.requestLimitDesc')}</p>
      <form
        className="mt-4 flex gap-2"
        onSubmit={event => {
          event.preventDefault()
          save.mutate(value === '' ? null : Number(value))
        }}
      >
        <Input
          value={value}
          onChange={event => setDraft(event.target.value.replace(/\D/g, '').slice(0, 6))}
          placeholder={data ? String(data.defaultRpm) : ''}
          aria-label={t('keys.requestLimitTitle')}
          inputMode="numeric"
          className="max-w-28"
        />
        <Button type="submit" size="sm" disabled={!data || value === savedText || save.isPending}>{t('common.save')}</Button>
      </form>
    </section>
  )
}
