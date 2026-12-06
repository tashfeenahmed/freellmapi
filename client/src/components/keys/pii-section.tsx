import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { apiFetch } from '@/lib/api'
import { toast } from '@/lib/toast'
import { Switch } from '@/components/ui/switch'
import { ShieldCheck } from 'lucide-react'
import { useI18n } from '@/i18n'

interface PiiRedactionState {
  enabled: boolean
  /** Where the current value comes from: the dashboard, the environment, or nowhere. */
  source: 'setting' | 'env' | 'default'
}

/**
 * The switch for outbound PII redaction.
 *
 * Not collapsible on purpose: it is one switch, and hiding it would add a click
 * to the one screen where an operator looks for it. The stored setting wins
 * over PII_REDACTION, so a deployment can ship a default and still let the
 * operator turn redaction off (or on) without a restart.
 */
export function PiiRedactionSection() {
  const { t } = useI18n()
  const queryClient = useQueryClient()

  const { data, isLoading } = useQuery<PiiRedactionState>({
    queryKey: ['pii-redaction'],
    queryFn: () => apiFetch('/api/settings/pii-redaction'),
  })

  const save = useMutation({
    mutationFn: (enabled: boolean) =>
      apiFetch<PiiRedactionState>('/api/settings/pii-redaction', {
        method: 'PUT',
        body: JSON.stringify({ enabled }),
      }),
    onSuccess: result => queryClient.setQueryData(['pii-redaction'], result),
    onError: error => toast.error(error.message),
  })

  return (
    <section className="rounded-3xl border bg-card p-5">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-sm font-medium flex items-center gap-2">
            <ShieldCheck className="size-3.5 text-muted-foreground" />
            {t('pii.title')}
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">{t('pii.description')}</p>
          {data?.source === 'env' && (
            <p className="mt-1 text-[11px] text-muted-foreground">{t('pii.envDefault')}</p>
          )}
        </div>
        <Switch
          aria-label={t('pii.toggleLabel')}
          checked={data?.enabled ?? false}
          disabled={isLoading || save.isPending}
          onCheckedChange={next => save.mutate(next)}
        />
      </div>
    </section>
  )
}
