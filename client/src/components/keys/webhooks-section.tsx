import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { apiFetch } from '@/lib/api'
import { toast } from '@/lib/toast'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { ConfirmButton } from '@/components/confirm-button'
import { ChevronDown, Trash2, Webhook } from 'lucide-react'
import { useI18n } from '@/i18n'

interface WebhookEndpoint {
  id: string
  url: string
  enabled: boolean
  /** Empty means every event type. */
  events: string[]
  createdAtMs: number
}

interface WebhooksResponse {
  endpoints: WebhookEndpoint[]
  eventTypes: string[]
  stats: { delivered: number; failed: number; queued: number }
}

/**
 * Outbound webhooks, as a collapsed section next to the proxy and backup
 * settings. Configured through `/api/webhooks`, so an install can be wired to
 * a receiver without touching environment variables and restarting.
 *
 * Collapsed by default and mounted lazily: the list costs a request, and the
 * Keys page belongs to the unified key. Adding an endpoint with no events
 * checked subscribes to every event type, which is the server's own semantics.
 */
export function WebhooksSection() {
  const { t } = useI18n()
  const [expanded, setExpanded] = useState(false)

  return (
    <section className="rounded-3xl border bg-card p-5">
      <button
        type="button"
        onClick={() => setExpanded(value => !value)}
        aria-expanded={expanded}
        className="flex w-full items-start justify-between gap-4 text-left"
      >
        <div>
          <h2 className="text-sm font-medium flex items-center gap-2">
            <Webhook className="size-3.5 text-muted-foreground" />
            {t('webhooks.title')}
          </h2>
          <p className="text-xs text-muted-foreground mt-0.5">{t('webhooks.description')}</p>
        </div>
        <ChevronDown className={`mt-1 size-4 shrink-0 text-muted-foreground transition-transform ${expanded ? '' : '-rotate-90'}`} />
      </button>

      {expanded && <WebhooksPanel />}
    </section>
  )
}

function WebhooksPanel() {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const [url, setUrl] = useState('')
  const [selected, setSelected] = useState<string[]>([])

  const { data, isLoading, isError } = useQuery<WebhooksResponse>({
    queryKey: ['webhooks'],
    queryFn: () => apiFetch('/api/webhooks'),
  })

  const refresh = () => queryClient.invalidateQueries({ queryKey: ['webhooks'] })

  const add = useMutation({
    mutationFn: (body: { url: string; events: string[] }) =>
      apiFetch<WebhookEndpoint>('/api/webhooks', { method: 'POST', body: JSON.stringify(body) }),
    onSuccess: () => {
      setUrl('')
      setSelected([])
      void refresh()
    },
    onError: error => toast.error(error.message),
  })

  const remove = useMutation({
    mutationFn: (id: string) => apiFetch<{ deleted: boolean }>(`/api/webhooks/${id}`, { method: 'DELETE' }),
    onSuccess: () => void refresh(),
    onError: error => toast.error(error.message),
  })

  const trimmed = url.trim()
  // The server checks this too; disabling the button here just keeps an obvious
  // typo from turning into a red toast.
  const validUrl = /^https?:\/\/\S+$/i.test(trimmed)
  const showUrlError = trimmed.length > 0 && !validUrl

  const toggleEvent = (event: string) => {
    setSelected(prev => prev.includes(event) ? prev.filter(e => e !== event) : [...prev, event])
  }

  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    if (!validUrl || add.isPending) return
    add.mutate({ url: trimmed, events: selected })
  }

  const endpoints = data?.endpoints ?? []
  const eventTypes = data?.eventTypes ?? []
  const stats = data?.stats

  return (
    <div className="mt-4 space-y-4">
      {stats && (
        <p className="text-xs text-muted-foreground">
          {t('webhooks.stats', { delivered: stats.delivered, failed: stats.failed, queued: stats.queued })}
        </p>
      )}

      {isError ? (
        <p role="alert" className="text-xs text-destructive">{t('webhooks.loadFailed')}</p>
      ) : isLoading ? (
        <p className="text-xs text-muted-foreground">{t('common.loading')}</p>
      ) : endpoints.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t('webhooks.empty')}</p>
      ) : (
        <ul className="space-y-2">
          {endpoints.map(endpoint => (
            <li key={endpoint.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2">
              <div className="min-w-0">
                <p className="truncate text-xs font-medium">{endpoint.url}</p>
                <div className="mt-1 flex flex-wrap gap-1">
                  {(endpoint.events.length > 0 ? endpoint.events : [t('webhooks.allEvents')]).map(event => (
                    <Badge key={event} variant="secondary" className="text-[10px]">{event}</Badge>
                  ))}
                </div>
              </div>
              <ConfirmButton
                size="icon-sm"
                armedSize="xs"
                onConfirm={() => remove.mutate(endpoint.id)}
                disabled={remove.isPending}
                title={t('common.delete')}
                aria-label={t('common.delete')}
              >
                <Trash2 className="size-3.5" />
              </ConfirmButton>
            </li>
          ))}
        </ul>
      )}

      <form className="space-y-3 rounded-xl border p-3" onSubmit={submit}>
        <div className="space-y-1">
          <Label htmlFor="webhook-url" className="text-xs">{t('webhooks.urlLabel')}</Label>
          <Input
            id="webhook-url"
            value={url}
            onChange={e => setUrl(e.target.value)}
            placeholder={t('webhooks.urlPlaceholder')}
            aria-invalid={showUrlError}
            autoComplete="off"
          />
          {showUrlError && <p className="text-xs text-destructive">{t('webhooks.invalidUrl')}</p>}
        </div>

        <fieldset className="space-y-1">
          <legend className="text-xs font-medium">{t('webhooks.eventsLabel')}</legend>
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            {eventTypes.map(event => (
              <label key={event} className="flex items-center gap-1.5 text-xs">
                <input
                  type="checkbox"
                  className="size-3.5 accent-primary"
                  checked={selected.includes(event)}
                  onChange={() => toggleEvent(event)}
                />
                {event}
              </label>
            ))}
          </div>
          <p className="text-[11px] text-muted-foreground">{t('webhooks.eventsHint')}</p>
        </fieldset>

        <Button type="submit" size="sm" disabled={!validUrl || add.isPending}>
          {add.isPending ? t('webhooks.adding') : t('webhooks.add')}
        </Button>
      </form>
    </div>
  )
}
