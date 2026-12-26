import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { apiFetch } from '@/lib/api'
import { useI18n } from '@/i18n'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

/** The origin of a full http(s) address, or null. */
function originOf(value: string): string | null {
  try {
    const url = new URL(value.trim())
    // URL accepts * and , in a host name (Chrome as %2A); as an origin they never match a site.
    return /^https?:$/.test(url.protocol) && !/[*,%]/.test(url.hostname) ? url.origin : null
  } catch {
    return null
  }
}

/** Websites that may call this server's /v1 API from a browser (#2502). */
export function AllowedWebsitesSection() {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const [address, setAddress] = useState('')
  const { data } = useQuery<{ origins: string[] }>({
    queryKey: ['allowed-origins'],
    queryFn: () => apiFetch('/api/settings/allowed-origins'),
  })
  const save = useMutation({
    // From the list as it is now: another tab may have removed a website.
    mutationFn: async (change: (origins: string[]) => string[]) => {
      const now = await apiFetch<{ origins: string[] }>('/api/settings/allowed-origins')
      return apiFetch<{ origins: string[] }>('/api/settings/allowed-origins', {
        method: 'PUT',
        body: JSON.stringify({ origins: change(now.origins) }),
      })
    },
    onSuccess: saved => queryClient.setQueryData(['allowed-origins'], saved),
  })
  const origins = data?.origins ?? []
  const origin = originOf(address)

  return (
    <section className="rounded-3xl border bg-card p-5">
      <h2 className="text-sm font-medium">{t('keys.allowedWebsitesTitle')}</h2>
      <p className="mt-0.5 max-w-prose text-xs text-muted-foreground">{t('keys.allowedWebsitesDesc')}</p>
      <form
        className="mt-4 flex gap-2"
        onSubmit={event => {
          event.preventDefault()
          if (origin) save.mutate(now => [...now, origin], { onSuccess: () => setAddress('') })
        }}
      >
        <Input
          value={address}
          onChange={event => setAddress(event.target.value)}
          placeholder="https://app.example.com"
          aria-label={t('keys.allowedWebsitesTitle')}
          inputMode="url"
          className="max-w-xs"
        />
        <Button type="submit" size="sm" disabled={!data || !origin || save.isPending}>{t('common.add')}</Button>
      </form>
      {origins.length > 0 && (
        <div className="mt-4 space-y-2">
          {origins.map(item => (
            <div key={item} className="flex items-center justify-between gap-3 rounded-xl bg-muted/40 px-3 py-2">
              <span className="min-w-0 break-all font-mono text-xs">{item}</span>
              <Button
                variant="outline"
                size="sm"
                aria-label={`${t('common.remove')} ${item}`}
                disabled={save.isPending}
                onClick={() => save.mutate(now => now.filter(other => other !== item))}
              >
                {t('common.remove')}
              </Button>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
