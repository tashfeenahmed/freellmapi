import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { apiFetch } from '@/lib/api'
import { toast } from '@/lib/toast'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { ShieldCheck } from 'lucide-react'
import { useI18n } from '@/i18n'

interface PiiRedactionState {
  enabled: boolean
  /** Where the current value comes from: the dashboard, the environment, or nowhere. */
  source: 'setting' | 'env' | 'default'
}

interface PiiPreview {
  redacted: string
  count: number
}

/**
 * The switch for outbound PII redaction, plus a dry run.
 *
 * Not collapsible on purpose: hiding it would add a click to the one screen
 * where an operator looks for it. The stored setting wins over PII_REDACTION,
 * so a deployment can ship a default and still let the operator turn redaction
 * off (or on) without a restart.
 *
 * The dry run exists because redaction is lossy: the honest way to explain that
 * is to show the text the upstream would actually receive, with the check-digit
 * rules applied. It works whether or not the switch is on, since it is a
 * question about what redaction would do, not about what it is doing.
 */
export function PiiRedactionSection() {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const [sample, setSample] = useState('')
  const [preview, setPreview] = useState<PiiPreview | null>(null)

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

  const dryRun = useMutation({
    mutationFn: (text: string) =>
      apiFetch<PiiPreview>('/api/settings/pii-redaction/preview', {
        method: 'POST',
        body: JSON.stringify({ text }),
      }),
    onSuccess: result => setPreview(result),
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

      <div className="mt-4 space-y-2 rounded-xl border p-3">
        <Label htmlFor="pii-sample" className="text-xs">{t('pii.previewLabel')}</Label>
        <Textarea
          id="pii-sample"
          rows={2}
          value={sample}
          placeholder={t('pii.previewPlaceholder')}
          onChange={event => {
            setSample(event.target.value)
            // The shown answer belongs to the previous text; keeping it visible
            // next to a different sample would read as a result that is not one.
            setPreview(null)
          }}
        />
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={sample.trim().length === 0 || dryRun.isPending}
            onClick={() => dryRun.mutate(sample)}
          >
            {t('pii.previewAction')}
          </Button>
          {preview && (
            <span className="text-[11px] text-muted-foreground">
              {preview.count > 0
                ? t('pii.previewCount', { count: preview.count })
                : t('pii.previewNone')}
            </span>
          )}
        </div>
        {preview && (
          <pre className="whitespace-pre-wrap break-words rounded-lg bg-muted/50 p-2 text-xs">{preview.redacted}</pre>
        )}
      </div>
    </section>
  )
}
