import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { apiFetch } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Globe } from 'lucide-react'
import { Link } from 'react-router-dom'
import { useI18n } from '@/i18n'
import { PLATFORMS, CUSTOM_GROUP } from './shared-data'
import type { ApiKey } from '../../../../shared/types'
import type { ProxyMode } from '../../../../shared/types'
import { proxyHost } from '@/lib/model-egress'
import { providerLabel, type FallbackEntry } from '@/lib/routing'
import { ReauthDialog } from './reauth-dialog'
import { needsReauth, reauthHeaders } from '@/lib/reauth'

interface ProxySettings {
  /** The proxy in effect, which may come from the environment or the OS. */
  proxyUrl: string
  /** Only what the dashboard saved. Older servers do not send it. */
  storedProxyUrl?: string
  /** Where `proxyUrl` comes from: 'dashboard', 'PROXY_URL', 'HTTPS_PROXY', 'system(macOS)', 'none'. */
  proxySource?: string
  proxyMode: ProxyMode
  fetchRelayTokenConfigured: boolean
  enabled: boolean
  bypassPlatforms: string[]
  active: boolean
}

/** The value the URL field edits: the saved setting, never an inherited proxy.
 *  An older server sends only the effective URL, which is the best there is. */
type ProxyBody = { proxyUrl?: string; proxyMode?: ProxyMode; fetchRelayToken?: string; enabled?: boolean; bypassPlatforms?: string[] }

function storedUrl(settings: ProxySettings): string {
  return settings.storedProxyUrl ?? settings.proxyUrl
}

/** Host of a probe target, for display. Falls back to the raw value so a
 *  malformed override still shows something rather than vanishing. */
function hostOf(url: string): string {
  try { return new URL(url).host } catch { return url }
}

export function ProxySettingsSection() {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const [proxyUrl, setProxyUrl] = useState('')
  const [proxyMode, setProxyMode] = useState<ProxyMode>('forward')
  const [fetchRelayToken, setFetchRelayToken] = useState('')
  const [fetchRelayTokenChanged, setFetchRelayTokenChanged] = useState(false)

  const { data, isError } = useQuery<ProxySettings>({
    queryKey: ['proxy-url'],
    queryFn: () => apiFetch('/api/settings/proxy'),
  })

  // #825: the per-platform route-via-proxy switch used to live only inside the
  // group dropdown on the Providers tab (two clicks per platform, no bulk, and
  // no way to see which platforms route through the proxy at a glance). Render
  // the same bypass list here as visible switches, one per platform that has
  // keys — custom endpoints included, so they get a per-endpoint-style toggle
  // instead of being lumped into a group.
  const { data: keys = [] } = useQuery<ApiKey[]>({
    queryKey: ['keys'],
    queryFn: () => apiFetch('/api/keys'),
  })

  // Models with their own network route (#1947), so every per-model override
  // can be seen and reset in one place next to the proxy it bypasses or uses.
  const { data: catalog = [] } = useQuery<FallbackEntry[]>({
    queryKey: ['fallback'],
    queryFn: () => apiFetch('/api/fallback'),
  })
  const routedModels = catalog.filter(row => row.egress)
  const resetRoutes = useMutation({
    mutationFn: (modelDbIds: number[]) => Promise.all(modelDbIds.map(id =>
      apiFetch(`/api/models/${id}`, { method: 'PATCH', body: JSON.stringify({ egress: null }) }))),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['fallback'] }),
  })

  // Sync from server when the query refetches; keep the user's typed value
  // in between (controlled input). Adjusted during render, not from an
  // effect, so a refetch reaches the inputs in this same render.
  const proxyDataKey = data ? `${data.proxyUrl}\u0000${data.storedProxyUrl}\u0000${data.proxyMode}` : undefined
  const [seenProxyDataKey, setSeenProxyDataKey] = useState(proxyDataKey)
  if (proxyDataKey !== seenProxyDataKey) {
    setSeenProxyDataKey(proxyDataKey)
    if (data) {
      setProxyUrl(storedUrl(data))
      setProxyMode(data.proxyMode)
    }
  }

  // A new proxy URL or mode needs the password again (the server answers 403):
  // the change is held here while the password dialog is open.
  const [reauthBody, setReauthBody] = useState<ProxyBody | null>(null)

  const saveProxy = useMutation({
    meta: { silenceToast: true },
    mutationFn: ({ body, password }: { body: ProxyBody; password?: string }) =>
      apiFetch<ProxySettings>('/api/settings/proxy', { method: 'PUT', body: JSON.stringify(body), headers: reauthHeaders(password) }),
    onError: (err, { body, password }) => {
      if (needsReauth(err) && password === undefined) setReauthBody(body)
    },
    onSuccess: (result: ProxySettings) => {
      queryClient.invalidateQueries({ queryKey: ['proxy-url'] })
      setProxyUrl(storedUrl(result))
      setProxyMode(result.proxyMode)
      setFetchRelayToken('')
      setFetchRelayTokenChanged(false)
    },
  })

  // #863: test the DRAFT proxy URL (or the saved one when the input is empty)
  // without saving anything. Result shown inline; failures carry the reason.
  const testProxy = useMutation({
    meta: { silenceToast: true },
    mutationFn: (body: { proxyUrl?: string; proxyMode?: ProxyMode; fetchRelayToken?: string }) =>
      apiFetch<{ ok: boolean; latencyMs: number; status?: number; error?: string; target?: string }>('/api/settings/proxy/test', { method: 'POST', body: JSON.stringify(body) }),
  })

  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    if (!data) return
    // Send only what the person changed. Sending the field back unchanged
    // would turn an inherited HTTPS_PROXY, ALL_PROXY or OS proxy into the
    // saved dashboard setting, which then outranks the environment (#2384).
    saveProxy.mutate({ body: {
      ...(proxyUrl.trim() !== storedUrl(data) ? { proxyUrl } : {}),
      ...(proxyMode !== data.proxyMode ? { proxyMode } : {}),
      ...(fetchRelayTokenChanged ? { fetchRelayToken } : {}),
    } })
  }

  // A proxy in use that the dashboard did not save: show it as a hint, not as
  // a value in the field. PROXY_URL wins over the field, so say that instead.
  const inheritedSource = data?.proxySource && data.proxySource !== 'dashboard' && data.proxySource !== 'none' && data.proxyUrl
    ? data.proxySource
    : null

  const enabled = data?.enabled ?? true
  const active = data?.active ?? false
  // Bulk actions cover the complete provider catalog, not just keys already added.
  // This also prevents newly added keys from silently inheriting a proxy route.
  const allProxyPlatforms = [...PLATFORMS, CUSTOM_GROUP]
  const configuredProxyPlatforms = allProxyPlatforms.filter(p => keys.some(k => k.platform === p.value))
  const bypassed = new Set(data?.bypassPlatforms ?? [])
  const everyPlatformBypassed = allProxyPlatforms.every(p => bypassed.has(p.value))
  const everyPlatformRouted = allProxyPlatforms.every(p => !bypassed.has(p.value))

  const setAllProxyRoutes = (routed: boolean) => {
    const next = new Set(data?.bypassPlatforms ?? [])
    for (const platform of allProxyPlatforms) {
      if (routed) next.delete(platform.value)
      else next.add(platform.value)
    }
    saveProxy.mutate({ body: { bypassPlatforms: [...next] } })
  }

  return (
    <section className="rounded-3xl border bg-card p-5">
      <div className="flex items-start justify-between gap-4 mb-3">
        <div>
          <h2 className="text-sm font-medium flex items-center gap-2">
            <Globe className="size-3.5 text-muted-foreground" />
            {t('keys.outboundProxy')}
          </h2>
          <p className="text-xs text-muted-foreground mt-0.5">
            {t('keys.outboundProxyDescription')}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Switch
            checked={enabled}
            onCheckedChange={(checked) => saveProxy.mutate({ body: { enabled: checked } })}
            disabled={saveProxy.isPending || !data}
            aria-label={t('keys.outboundProxy')}
          />
          {active && enabled && (
            <span className="text-[11px] px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 font-medium">
              {t('common.active')}
            </span>
          )}
        </div>
      </div>

      {isError ? (
        <p className="text-xs text-muted-foreground">{t('keys.proxyLoadFailed')}</p>
      ) : (
        <form onSubmit={submit} className="flex flex-wrap items-end gap-3">
          <div className="space-y-1.5">
            <Label className="text-xs">{t('keys.proxyMode')}</Label>
            <Select value={proxyMode} onValueChange={value => setProxyMode(value as ProxyMode)}>
              <SelectTrigger className="w-[160px]"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="forward" label={t('keys.proxyModeForward')}>{t('keys.proxyModeForward')}</SelectItem>
                <SelectItem value="fetch-relay" label={t('keys.proxyModeFetchRelay')}>{t('keys.proxyModeFetchRelay')}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5 flex-1">
            <Label className="text-xs">{t('keys.proxyUrl')}</Label>
            <Input
              value={proxyUrl}
              onChange={e => setProxyUrl(e.target.value)}
              placeholder={inheritedSource ? data?.proxyUrl : proxyMode === 'fetch-relay' ? 'https://relay.example.workers.dev' : 'socks5://127.0.0.1:1080'}
              className="font-mono text-xs"
              aria-describedby={inheritedSource ? 'proxy-inherited' : undefined}
            />
          </div>
          {proxyMode === 'fetch-relay' && (
            <div className="space-y-1.5 flex-1">
              <Label className="text-xs">{t('keys.relayToken')}</Label>
              <Input
                type="password"
                autoComplete="new-password"
                value={fetchRelayToken}
                onChange={e => {
                  setFetchRelayToken(e.target.value)
                  setFetchRelayTokenChanged(true)
                }}
                placeholder={data?.fetchRelayTokenConfigured ? t('keys.relayTokenConfigured') : t('keys.relayTokenPlaceholder')}
                className="font-mono text-xs"
              />
            </div>
          )}
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={testProxy.isPending}
            onClick={() => testProxy.mutate({
              proxyUrl,
              proxyMode,
              ...(fetchRelayToken ? { fetchRelayToken } : {}),
            })}
          >
            {testProxy.isPending ? t('keys.testingProxy') : t('keys.testProxy')}
          </Button>
          <Button type="submit" size="sm" disabled={saveProxy.isPending || !data}>
            {saveProxy.isPending ? t('keys.savingProxy') : t('keys.saveProxy')}
          </Button>
        </form>
      )}

      {!isError && inheritedSource && (
        <p id="proxy-inherited" className="mt-2 rounded-lg bg-muted/60 px-3 py-2 text-xs text-muted-foreground">
          {inheritedSource === 'PROXY_URL'
            ? t('keys.proxyFromEnvLocked', { source: inheritedSource })
            : t('keys.proxyInherited', { source: inheritedSource })}
        </p>
      )}

      {testProxy.isSuccess && (
        <p className={`text-xs mt-2 ${testProxy.data.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-destructive'}`}>
          {testProxy.data.ok
            ? t('keys.proxyTestOk', { ms: String(testProxy.data.latencyMs) })
            : t('keys.proxyTestFail', { reason: testProxy.data.error ?? '' })}
          {/* Which endpoint was probed. A pass or a fail is only actionable if
              you know what was reached — and the target varies with the keys
              you hold. A bare host name needs no translation. */}
          {testProxy.data.target && (
            <span className="text-muted-foreground ml-1.5 font-mono">
              {hostOf(testProxy.data.target)}
            </span>
          )}
        </p>
      )}
      {testProxy.isError && (
        <p className="text-destructive text-xs mt-2">{(testProxy.error as Error).message}</p>
      )}

      {saveProxy.isError && !needsReauth(saveProxy.error) && (
        <p className="text-destructive text-xs mt-2">{(saveProxy.error as Error).message}</p>
      )}

      {reauthBody && (
        <ReauthDialog
          title={t('auth.reauthProxyTitle')}
          onConfirm={async password => { await saveProxy.mutateAsync({ body: reauthBody, password: password ?? '' }) }}
          onOpenChange={open => { if (!open) setReauthBody(null) }}
        />
      )}

      {/* #825: visible per-platform route-via-proxy switches, one per platform
          that has keys. checked = routed through the proxy (not in the bypass
          list), matching the semantic of the old Providers-tab dropdown item. */}
      {!isError && enabled && keys.length > 0 && (
        <div className="mt-4 border-t pt-3">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-medium">{t('keys.routeViaProxy')}</p>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={saveProxy.isPending || !data || everyPlatformBypassed}
                onClick={() => setAllProxyRoutes(false)}
              >
                {t('keys.bulkDisable')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={saveProxy.isPending || !data || everyPlatformRouted}
                onClick={() => setAllProxyRoutes(true)}
              >
                {t('keys.bulkEnable')}
              </Button>
            </div>
          </div>
          <div className="grid gap-x-6 gap-y-1 sm:grid-cols-2">
            {configuredProxyPlatforms.map(p => {
              const routed = !bypassed.has(p.value)
              return (
                <label key={p.value} className="flex min-w-0 items-center gap-2.5 rounded-md px-2 py-1.5 text-xs hover:bg-muted/50">
                  <Switch
                    size="sm"
                    className="shrink-0"
                    checked={routed}
                    disabled={saveProxy.isPending || !data}
                    onCheckedChange={(checked) => {
                      const next = checked
                        ? (data?.bypassPlatforms ?? []).filter(x => x !== p.value)
                        : [...(data?.bypassPlatforms ?? []), p.value]
                      saveProxy.mutate({ body: { bypassPlatforms: next } })
                    }}
                  />
                  <span className="min-w-0 truncate">{p.label}</span>
                </label>
              )
            })}
          </div>
        </div>
      )}

      {!isError && routedModels.length > 0 && (
        <div className="mt-4 border-t pt-3">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-xs font-medium">{t('keys.modelRoutes')}</p>
              <p className="text-[11px] text-muted-foreground">{t('keys.modelRoutesHint')}</p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={resetRoutes.isPending}
              onClick={() => resetRoutes.mutate(routedModels.map(row => row.modelDbId))}
            >
              {t('keys.modelRoutesResetAll')}
            </Button>
          </div>
          <div className="space-y-1">
            {routedModels.map(row => (
              <div key={row.modelDbId} className="flex items-center gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-muted/50">
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
                <Link to={`/models/chat/${encodeURIComponent(row.canonicalId ?? row.modelId)}`} className="min-w-0 truncate font-medium hover:underline">
                  {row.displayName}
                </Link>
                <span className="text-muted-foreground">{providerLabel(row)}</span>
                {row.egress?.mode === 'proxy'
                  ? (
                    <span className="rounded-full px-1.5 py-0.5 text-[10px] bg-sky-100 text-sky-700 dark:bg-sky-400/15 dark:text-sky-300">
                      {t('models.egressViaProxy', { host: proxyHost(row.egress.proxyUrl) || t('models.egressGlobalProxy') })}
                    </span>
                  )
                  : <span className="text-muted-foreground">{t('models.egressDirect')}</span>}
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="shrink-0 text-muted-foreground"
                  disabled={resetRoutes.isPending}
                  onClick={() => resetRoutes.mutate([row.modelDbId])}
                >
                  {t('keys.modelRoutesReset')}
                </Button>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="mt-3 text-[11px] text-muted-foreground">
        <p>
          {t('keys.proxyEnvHintBefore')}<code className="font-mono">PROXY_URL</code>{t('keys.proxyEnvHintAfter')}
        </p>
        {proxyMode === 'fetch-relay' ? (
          <p className="mt-1">
            {t('keys.relayHeadersHint')}{' '}
            <code className="font-mono">Fetch-Relay-Target</code>
            {' + '}
            <code className="font-mono">Fetch-Relay-Authorization</code>
          </p>
        ) : (
          <ul className="list-disc list-inside mt-1 space-y-0.5">
            <li><code className="font-mono">socks5://127.0.0.1:1080</code></li>
            <li><code className="font-mono">socks5h://127.0.0.1:1080</code></li>
            <li><code className="font-mono">http://proxy.corp.com:8080</code></li>
            <li><code className="font-mono">socks5://user:pass@proxy:1080</code></li>
          </ul>
        )}
      </div>
    </section>
  )
}
