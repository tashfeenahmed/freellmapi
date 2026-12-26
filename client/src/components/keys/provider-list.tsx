import { useEffect, useRef, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { apiFetch } from '@/lib/api'
import { Button, buttonVariants } from '@/components/ui/button'
import { ConfirmButton } from '@/components/confirm-button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Badge } from '@/components/ui/badge'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { EmptyState } from '@/components/empty-state'
import { TableSkeleton } from '@/components/ui/skeleton'
import { Tooltip } from '@/components/tooltip'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
} from '@/components/ui/dropdown-menu'
import { ArrowDown, ArrowUp, Check, ChevronDown, Copy, ExternalLink, FlaskConical, KeyRound, Layers, Link2, ListFilter, ListPlus, MoreHorizontal, Pencil, Plus, RefreshCw, Search, Sparkles, Trash2, Zap } from 'lucide-react'
import type { ApiKey, ApiKeyModel, Platform } from '../../../../shared/types'
import { formatSqliteUtcToLocalTime } from '@/lib/utils'
import { useI18n } from '@/i18n'
import { toast } from '@/lib/toast'
import { keyMatchesQuery } from '@/lib/key-search'
import { copyText } from '@/lib/clipboard'
import {
  PLATFORMS,
  CUSTOM_GROUP,
  CUSTOM_MODEL_KIND_LABEL,
  customModelDeleteKey,
  customModelDeletePath,
  statusDot,
  statusLabelKey,
} from './shared'
import { balanceByKey } from './quota-balance'
import { ApinexCheckinNotice } from './apinex-checkin-notice'
import { KeyCheckNotice } from './key-check-notice'
import { noAutoCheckHintKey } from './key-check-hint'
import type { HealthData } from './shared'
import { DiscoverModelsDialog } from './discover-models-dialog'
import { AddEndpointKeyDialog } from './add-endpoint-key-dialog'
import { CopyKeyDialog } from './copy-key-dialog'
import { EditKeyDialog } from './edit-key-dialog'
import { EditModelsDialog } from './edit-models-dialog'
import { ModelScopeDialog } from './model-scope-dialog'
import { TestModelsDialog } from './test-models-dialog'
import { AddModelDialog } from './add-model-dialog'
import { groupHandle } from '@/lib/endpoint-groups'
import { invalidateSearchQueries, SEARCH_PROVIDERS, isSearchPlatform } from '@/lib/search'
import { formatPauseReturnTime, keyPausedUntil } from '@/lib/paused-keys'

type StatusFilter = 'all' | 'healthy' | 'issues' | 'disabled'

// One collapsible section of the Keys page: a platform, or one named group of
// custom endpoints (#1176), which is why `value` and `platform` can differ.
interface ProviderGroup {
  value: string
  label: string
  url: string
  platform: string
  /** Custom endpoints only: the group label, or null for the default group. */
  customGroup?: string | null
  /** A web search provider (#1174): listed in its own section, never chat. */
  search?: boolean
  keys: ApiKey[]
}

// #787: what the batch bar can do to the selected keys of one group.
type BulkAction = 'enable' | 'disable' | 'delete'

// #1403 phase 3: the balance badge names its unit with the Free tier page's
// already-translated metric words.
const METRIC_LABEL_KEY = {
  requests: 'freeTier.metricRequests',
  tokens: 'freeTier.metricTokens',
  credits: 'freeTier.metricCredits',
  neurons: 'freeTier.metricNeurons',
} as const

// The Providers tab body: a filter toolbar over a list of collapsible provider
// groups. Owns the keys/health/proxy queries and every per-key mutation so
// KeysPage stays a thin shell. `onAddKey` opens the shared Add key dialog.
export function ProviderList({ onAddKey }: { onAddKey: (platform?: Platform) => void }) {
  const { t, locale } = useI18n()
  const queryClient = useQueryClient()

  const [editingKeyId, setEditingKeyId] = useState<number | null>(null)
  const [expandedKeyIds, setExpandedKeyIds] = useState<Set<number>>(new Set())
  // Explicit user open/closed overrides per provider group; absent = default.
  const [groupOverrides, setGroupOverrides] = useState<Map<string, boolean>>(new Map())
  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  // Custom endpoint whose model list is being fetched (#488) — relays change
  // what they serve constantly, so this is a repeat action, not a one-off.
  // `builtin`: a built-in provider key the catalog has no models for (#1348),
  // whose picks register as discovered rows instead of custom-endpoint models.
  const [discoverTarget, setDiscoverTarget] = useState<{ keyId: number; builtin: boolean } | null>(null)
  // Custom endpoint taking another credential (#702). Keyed by base URL, since
  // a key joins the pool of an endpoint rather than of the row it was opened
  // from, and every key of that endpoint offers the same action.
  const [addKeyBaseUrl, setAddKeyBaseUrl] = useState<string | null>(null)
  // Key whose plaintext the operator asked to copy; re-authentication happens
  // in the dialog, not here (#705).
  const [copyKey, setCopyKey] = useState<{ id: number; maskedKey: string } | null>(null)
  // Key whose API request URL was just copied — shows brief check feedback (#2020).
  const [copiedUrlKeyId, setCopiedUrlKeyId] = useState<number | null>(null)
  const copiedUrlTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => {
    if (copiedUrlTimer.current) clearTimeout(copiedUrlTimer.current)
  }, [])
  // Key whose model scope is being edited (#657).
  const [scopeKeyId, setScopeKeyId] = useState<number | null>(null)
  // Re-open the post-add model picker against the current catalog (#657).
  const [modelEditorKeyId, setModelEditorKeyId] = useState<number | null>(null)
  // #787: keys selected for bulk enable/disable/delete within a group.
  const [selectedKeyIds, setSelectedKeyIds] = useState<Set<number>>(new Set())
  // #1504: custom models selected for bulk delete, keyed by kind:id so ids
  // from the chat/embedding/media tables can never collide.
  const [selectedModelKeys, setSelectedModelKeys] = useState<Set<string>>(new Set())
  // Provider (or, for a custom endpoint, key) whose models are being test-fired,
  // and the target a hand-typed model is being added to. Both came over from
  // the retired Providers page; everything else that page did already lived here.
  const [testTarget, setTestTarget] = useState<{ platform: string; keyId?: number; label: string } | null>(null)
  const [addModelTarget, setAddModelTarget] = useState<{ platform: string; keyId?: number } | null>(null)
  const { data: keys = [], isLoading } = useQuery<ApiKey[]>({
    queryKey: ['keys'],
    queryFn: () => apiFetch('/api/keys'),
  })

  const { data: healthData } = useQuery<HealthData>({
    queryKey: ['health'],
    queryFn: () => apiFetch('/api/health'),
    refetchInterval: 30000,
  })

  const { data: proxyData } = useQuery<{ proxyUrl: string; enabled: boolean; bypassPlatforms: string[]; active: boolean }>({
    queryKey: ['proxy-url'],
    queryFn: () => apiFetch('/api/settings/proxy'),
  })
  const bypassPlatforms = proxyData?.bypassPlatforms ?? []
  const proxyEnabled = proxyData?.enabled ?? true

  const deleteKey = useMutation({
    mutationFn: (id: number) => apiFetch(`/api/keys/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['keys'] })
      invalidateSearchQueries(queryClient)
      queryClient.invalidateQueries({ queryKey: ['health'] })
      queryClient.invalidateQueries({ queryKey: ['fallback'] })
      // Deleting the last key of a platform flips it back to unconfigured in
      // the checklist strip.
      queryClient.invalidateQueries({ queryKey: ['keys-providers'] })
    },
  })

  // Explicit per-provider credential ordering (#2632).
  const reorderKeys = useMutation({
    mutationFn: (payload: { platform: string; keyIds: number[] }) =>
      apiFetch('/api/keys/reorder', {
        method: 'PUT',
        body: JSON.stringify(payload),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['keys'] })
      queryClient.invalidateQueries({ queryKey: ['health'] })
    },
  })

  function moveKeyInPool(pool: ApiKey[], index: number, delta: -1 | 1) {
    const nextIndex = index + delta
    if (nextIndex < 0 || nextIndex >= pool.length) return
    const next = [...pool]
    const [moved] = next.splice(index, 1)
    next.splice(nextIndex, 0, moved)
    reorderKeys.mutate({ platform: moved.platform, keyIds: next.map(item => item.id) })
  }

  const deleteCustomModel = useMutation({
    mutationFn: (model: ApiKeyModel) => apiFetch(customModelDeletePath(model), { method: 'DELETE' }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['keys'] })
      invalidateSearchQueries(queryClient)
      queryClient.invalidateQueries({ queryKey: ['health'] })
      queryClient.invalidateQueries({ queryKey: ['fallback'] })
      queryClient.invalidateQueries({ queryKey: ['models'] })
      queryClient.invalidateQueries({ queryKey: ['embeddings'] })
      queryClient.invalidateQueries({ queryKey: ['media'] })
    },
  })

  // Operator-controlled recovery after APINex daily website visit.
  // Only APINex check-in cooldowns are cleared; actual quotas remain enforced.
  const resumeCheckinKey = useMutation({
    mutationFn: (keyId: number) => apiFetch<{ cleared: number }>(`/api/keys/${keyId}/cooldowns/checkin`, { method: 'DELETE' }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['keys'] })
      invalidateSearchQueries(queryClient)
      queryClient.invalidateQueries({ queryKey: ['health'] })
    },
  })

  const checkKey = useMutation({
    mutationFn: (keyId: number) => apiFetch(`/api/health/check/${keyId}`, { method: 'POST' }),
    onSuccess: (_data, keyId) => {
      // #1459: the server sends no probe for these keys, so say why instead
      // of letting the button look broken.
      const checked = keys.find(k => k.id === keyId)
      if (checked?.autoHealthCheck === false) toast.info(t(noAutoCheckHintKey(checked.keyCheckUnavailable)))
      queryClient.invalidateQueries({ queryKey: ['health'] })
      queryClient.invalidateQueries({ queryKey: ['keys'] })
      invalidateSearchQueries(queryClient)
    },
  })

  // #685 follow-up: fire one real chat request at a custom endpoint so an
  // unmeasured model gains a reliability/speed sample immediately instead of
  // waiting for natural traffic. Only a successful probe records a sample.
  const probeKey = useMutation({
    // The global MutationCache toast would show the bare server message;
    // silence it and toast a translated line that carries the reason instead.
    meta: { silenceToast: true },
    mutationFn: (keyId: number) =>
      // reasoning/toolCalls are optional (#874): the server omits a capability
      // whose probe errored or timed out, and "absent" means UNKNOWN — which is
      // not the same claim as "the model cannot do it", so it renders as such.
      apiFetch<{ modelId: string; latencyMs: number; reasoning?: boolean; toolCalls?: boolean }>(`/api/keys/custom/probe`, {
        method: 'POST',
        body: JSON.stringify({ keyId }),
      }),
    onSuccess: (data) => {
      for (const key of ['keys', 'health', 'fallback', 'search-engines', 'search-status']) {
        queryClient.invalidateQueries({ queryKey: [key] })
      }
      queryClient.invalidateQueries({ queryKey: ['fallback', 'routing'] })
      const capability = (value: boolean | undefined) =>
        value === undefined ? t('keys.probeCapUnknown') : value ? t('keys.probeCapYes') : t('keys.probeCapNo')
      const capabilities = t('keys.probeCapabilities', {
        reasoning: capability(data.reasoning),
        tools: capability(data.toolCalls),
      })
      toast.success(
        `${t('keys.probeSuccess', { model: data.modelId, latency: data.latencyMs })} — ${capabilities}`,
      )
    },
    onError: (error) => {
      toast.error(t('keys.probeFailed', { reason: error instanceof Error ? error.message : String(error) }))
    },
  })

  const togglePlatform = useMutation({
    // `group` narrows a custom sweep to one endpoint group (#1176).
    mutationFn: ({ platform, enabled, group }: { platform: string; enabled: boolean; group?: string | null }) =>
      apiFetch(`/api/keys/platform/${platform}`, {
        method: 'PATCH',
        body: JSON.stringify(group === undefined ? { enabled } : { enabled, group }),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['keys'] })
      invalidateSearchQueries(queryClient)
      queryClient.invalidateQueries({ queryKey: ['health'] })
      queryClient.invalidateQueries({ queryKey: ['fallback'] })
    },
  })

  // One key on or off, as opposed to togglePlatform's whole-platform sweep (#705).
  const setKeyEnabled = useMutation({
    mutationFn: ({ id, enabled }: { id: number; enabled: boolean }) =>
      apiFetch(`/api/keys/${id}`, { method: 'PATCH', body: JSON.stringify({ enabled }) }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['keys'] })
      invalidateSearchQueries(queryClient)
      queryClient.invalidateQueries({ queryKey: ['health'] })
      queryClient.invalidateQueries({ queryKey: ['fallback'] })
    },
  })

  // #787: the batch bar's one mutation. There is no bulk endpoint, so this is
  // still one request per key against the per-key routes — but the outcome is
  // reported once. Per-key mutations would each raise the global error toast,
  // so a batch where key 3 of 8 failed left the user with a pile of unrelated
  // messages and no count. Here the global toast is silenced, the requests are
  // settled together, and a single summary carries how many landed and how many
  // did not.
  const bulkKeys = useMutation({
    meta: { silenceToast: true },
    mutationFn: async ({ ids, action }: { ids: number[]; action: BulkAction }) => {
      const results = await Promise.allSettled(ids.map(id =>
        action === 'delete'
          ? apiFetch(`/api/keys/${id}`, { method: 'DELETE' })
          : apiFetch(`/api/keys/${id}`, {
            method: 'PATCH',
            body: JSON.stringify({ enabled: action === 'enable' }),
          }),
      ))
      return {
        action,
        done: results.filter(r => r.status === 'fulfilled').length,
        failed: results.filter(r => r.status === 'rejected').length,
      }
    },
    onSuccess: ({ action, done, failed }) => {
      invalidateSearchQueries(queryClient)
      for (const key of ['keys', 'health', 'fallback']) {
        queryClient.invalidateQueries({ queryKey: [key] })
      }
      // Deleting the last key of a platform flips it back to unconfigured in
      // the checklist strip, same as the single-key delete above.
      if (action === 'delete') queryClient.invalidateQueries({ queryKey: ['keys-providers'] })
      const summary = action === 'delete'
        ? t('keys.bulkDeleteResult', { done, failed })
        : t('keys.bulkResult', { done, failed })
      if (failed > 0) toast.error(summary)
      else toast.success(summary)
    },
  })

  // #1504: bulk delete for custom models — mirrors bulkKeys: no bulk endpoint,
  // one DELETE per model against the existing per-model routes, the global
  // MutationCache toast silenced, and one summary line for the whole batch.
  const bulkModels = useMutation({
    meta: { silenceToast: true },
    mutationFn: async (models: ApiKeyModel[]) => {
      const results = await Promise.allSettled(models.map(model =>
        apiFetch(customModelDeletePath(model), { method: 'DELETE' }),
      ))
      return {
        done: results.filter(r => r.status === 'fulfilled').length,
        failed: results.filter(r => r.status === 'rejected').length,
      }
    },
    onSuccess: ({ done, failed }) => {
      invalidateSearchQueries(queryClient)
      for (const key of ['keys', 'health', 'fallback', 'models', 'embeddings', 'media']) {
        queryClient.invalidateQueries({ queryKey: [key] })
      }
      const summary = t('keys.bulkDeleteResult', { done, failed })
      if (failed > 0) toast.error(summary)
      else toast.success(summary)
    },
  })

  const toggleBypass = useMutation({
    mutationFn: (platform: string) => {
      const next = bypassPlatforms.includes(platform)
        ? bypassPlatforms.filter(p => p !== platform)
        : [...bypassPlatforms, platform]
      return apiFetch('/api/settings/proxy', { method: 'PUT', body: JSON.stringify({ bypassPlatforms: next }) })
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['proxy-url'] }),
  })

  function copyGroupHandle(label: string) {
    const handle = `#${groupHandle(label)}`
    void copyText(handle).then(ok => {
      if (ok) toast.success(t('keys.groupHandleCopied', { handle }))
      else toast.error(t('keys.groupHandleCopyFailed'))
    })
  }

  function copyApiUrl(keyId: number, url: string) {
    void copyText(url).then(ok => {
      if (!ok) {
        toast.error(t('common.copyFailed'))
        return
      }
      toast.success(t('setup.copiedUrl'))
      setCopiedUrlKeyId(keyId)
      if (copiedUrlTimer.current) clearTimeout(copiedUrlTimer.current)
      copiedUrlTimer.current = setTimeout(() => setCopiedUrlKeyId(null), 1500)
    })
  }

  function startEditing(key: ApiKey) {
    setEditingKeyId(key.id)
  }

  function toggleExpandedKey(id: number) {
    setExpandedKeyIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const healthKeyMap = new Map<number, { status: string; lastCheckedAt: string | null; lastHealthyAt?: string | null; lastHealthError: string | null }>()
  for (const k of healthData?.keys ?? []) healthKeyMap.set(k.id, k)
  const statusOf = (k: ApiKey) => healthKeyMap.get(k.id)?.status ?? k.status
  // "unchecked" is not a problem (#1459): a new key sits there until its
  // first check, and an LLMTR key until its first served request.
  const isIssue = (status: string) => status !== 'healthy' && status !== 'unknown'

  // #1403 phase 3: the provider-reported balance for a key, from the same
  // health poll the row's status already rides on. One badge per key: the
  // lowest remaining fraction among that key's pools, since that pool is the
  // one that runs dry first and starts routing around the key.
  const balanceOf = balanceByKey(healthData?.quotaStates ?? [])

  // #1176: custom endpoints split into one group per operator-set groupLabel;
  // endpoints without one stay in the default "Custom" group, listed first,
  // then the named groups A→Z. `value` only keys the expand/collapse state, so
  // a named group's is prefixed and can never collide with a platform value;
  // `platform` and `customGroup` are what the group's actions send to the API
  // (null = the ungrouped endpoints).
  const customGroups = new Map<string, ProviderGroup>()
  for (const k of keys) {
    if (k.platform !== 'custom') continue
    const named = k.groupLabel?.trim() || null
    const value = named === null ? CUSTOM_GROUP.value : `custom|${named}`
    let group = customGroups.get(value)
    if (!group) {
      group = { value, label: named ?? CUSTOM_GROUP.label, url: CUSTOM_GROUP.url, platform: 'custom', customGroup: named, keys: [] }
      customGroups.set(value, group)
    }
    group.keys.push(k)
  }
  // Search providers (#1174) come first, in their own section: their keys
  // serve /v1/search and agent web search, never a chat completion.
  const grouped: ProviderGroup[] = [
    ...SEARCH_PROVIDERS.map(p => ({ ...p, platform: p.value, search: true, keys: keys.filter(k => k.platform === p.value) })),
    ...PLATFORMS.map(p => ({ ...p, platform: p.value, keys: keys.filter(k => k.platform === p.value) })),
    ...[...customGroups.values()].sort((a, b) =>
      a.customGroup === null ? -1 : b.customGroup === null ? 1 : a.label.localeCompare(b.label)),
  ].filter(p => p.keys.length > 0)

  const totalProviders = grouped.length
  const totalKeys = grouped.reduce((n, g) => n + g.keys.length, 0)

  const q = search.trim().toLowerCase()

  // Same idea as the search below: narrow the keys inside a group, rather
  // than keeping every key once the group matches (#1907). "all" is a no-op.
  function keyMatchesStatus(key: ApiKey): boolean {
    switch (statusFilter) {
      case 'healthy': return key.enabled && !isIssue(statusOf(key))
      case 'issues': return isIssue(statusOf(key))
      case 'disabled': return !key.enabled
      default: return true
    }
  }

  // Search narrows either whole groups (label match) or the keys within them
  // (label / masked-key / endpoint-URL match); the status filter then narrows
  // those keys the same way. The baseUrl term is #1056's lesson applied here:
  // a custom row renders "api.unorouter.com" on screen, so searching that host
  // must find the row the same way the fallback table's search does.
  const visibleGroups = grouped
    .map(group => {
      let keys = group.keys
      if (q && !group.label.toLowerCase().includes(q)) {
        keys = keys.filter(k => keyMatchesQuery(k, q))
      }
      if (statusFilter !== 'all') keys = keys.filter(keyMatchesStatus)
      return keys === group.keys ? group : { ...group, keys }
    })
    .filter(group => group.keys.length > 0)

  function isGroupExpanded(group: (typeof grouped)[number]): boolean {
    if (q) return true // an active search auto-expands every matching group
    const override = groupOverrides.get(group.value)
    if (override !== undefined) return override
    const hasIssue = group.keys.some(k => isIssue(statusOf(k)))
    return hasIssue || grouped.length <= 3
  }

  function toggleGroup(value: string, expanded: boolean) {
    setGroupOverrides(prev => {
      const next = new Map(prev)
      next.set(value, !expanded)
      return next
    })
  }

  if (isLoading) return <TableSkeleton rows={4} />

  if (keys.length === 0) {
    return (
      <EmptyState
        icon={KeyRound}
        title={t('keys.noProviderKeys')}
        action={
          <Button size="sm" onClick={() => onAddKey()}>
            <Plus className="size-3.5" />
            {t('keys.addKey')}
          </Button>
        }
      />
    )
  }

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <div className="relative w-full sm:w-64">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder={t('keys.filterPlaceholder')}
            className="h-8 pl-8"
          />
        </div>
        <SegmentedControl
          value={statusFilter}
          onValueChange={setStatusFilter}
          options={[
            { value: 'all', label: t('keys.filterAll') },
            { value: 'healthy', label: t('keys.filterHealthy') },
            { value: 'issues', label: t('keys.filterIssues') },
            { value: 'disabled', label: t('keys.filterDisabled') },
          ]}
          ariaLabel={t('keys.filterAll')}
        />
        <span className="flex-1" />
        <span className="text-xs text-muted-foreground tabular-nums">
          {t('keys.providerCountSummary', { providers: totalProviders, keys: totalKeys })}
        </span>
      </div>

      {visibleGroups.length === 0 ? (
        <EmptyState title={t('keys.noFilterMatch')} />
      ) : (
        <div className="space-y-4">
          {visibleGroups.map((group, i) => {
            const expanded = isGroupExpanded(group)
            // Section headings appear only when search keys are on screen;
            // a Keys page without any reads exactly as it always has.
            const showSections = visibleGroups.some(g => g.search)
            const sectionStart = showSections && (i === 0 || !!visibleGroups[i - 1].search !== !!group.search)
            const pausedCount = group.keys.filter(k => keyPausedUntil(k) !== null).length
            const healthyCount = group.keys.filter(k => statusOf(k) === 'healthy' && keyPausedUntil(k) === null).length
            const issueCount = group.keys.filter(k => isIssue(statusOf(k))).length
            // #787: once a selection exists in this group the checkboxes stay
            // visible, so the rest of the selection can be built without hunting.
            const groupHasSelection = group.keys.some(k => selectedKeyIds.has(k.id))
            return (
              <div key={group.value}>
                {sectionStart && (
                  <div className={`pb-2 ${i === 0 ? '' : 'pt-4'}`}>
                    <h2 className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                      {group.search ? t('search.keysSection') : t('search.keysModelsSection')}
                    </h2>
                    {group.search && <p className="text-xs text-muted-foreground">{t('search.keysSectionHint')}</p>}
                  </div>
                )}
                <div className="flex items-center gap-2 pb-2">
                  <Switch
                    checked={group.keys.some(k => k.enabled)}
                    onCheckedChange={(checked) =>
                      togglePlatform.mutate({ platform: group.platform, enabled: checked, group: group.customGroup })
                    }
                    disabled={togglePlatform.isPending}
                    aria-label={group.label}
                  />
                  <button
                    type="button"
                    onClick={() => toggleGroup(group.value, expanded)}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                    aria-expanded={expanded}
                  >
                    <h3 className="text-sm font-medium">{group.label}</h3>
                    {group.search && (
                      <Badge variant="outline" className="border-sky-600/30 text-[10px] text-sky-700 dark:text-sky-300">
                        {t('search.badge')}
                      </Badge>
                    )}
                    <Badge variant="secondary" className="tabular-nums">{group.keys.length}</Badge>
                    {group.customGroup && (
                      <Tooltip text={t('keys.groupHandleHint', { handle: groupHandle(group.customGroup) })}>
                        <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                          #{groupHandle(group.customGroup)}
                        </code>
                      </Tooltip>
                    )}
                    <span className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                      {healthyCount > 0 && (
                        <span className="inline-flex items-center gap-1">
                          <span className="size-1.5 rounded-full bg-emerald-500" />
                          {t('keys.summaryHealthy', { count: healthyCount })}
                        </span>
                      )}
                      {pausedCount > 0 && (
                        <span className="inline-flex items-center gap-1 text-amber-700 dark:text-amber-300">
                          <span className="size-1.5 rounded-full bg-amber-500" />
                          {t('pausedKeys.groupPaused', { count: pausedCount })}
                        </span>
                      )}
                      {issueCount > 0 && (
                        <span className="inline-flex items-center gap-1">
                          <span className="size-1.5 rounded-full bg-rose-500" />
                          {t(issueCount === 1 ? 'keys.summaryIssueOne' : 'keys.summaryIssueOther', { count: issueCount })}
                        </span>
                      )}
                    </span>
                  </button>
                  <DropdownMenu>
                      <DropdownMenuTrigger
                        className={buttonVariants({ variant: 'ghost', size: 'icon-xs' })}
                        aria-label={t('keys.providerActions')}
                      >
                        <MoreHorizontal />
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="w-52">
                        <DropdownMenuItem
                          onClick={() => {
                            if (group.platform === 'custom') {
                              const baseUrls = [...new Set(group.keys.map(k => k.baseUrl).filter((u): u is string => Boolean(u)))]
                              if (baseUrls.length === 1) {
                                setAddKeyBaseUrl(baseUrls[0])
                                return
                              }
                              onAddKey()
                              return
                            }
                            onAddKey(group.platform as Platform)
                          }}
                        >
                          {t('keys.addAnotherKey')}
                          <KeyRound className="ml-auto size-3.5" />
                        </DropdownMenuItem>
                        {/* Test every model this provider serves, one real ping each
                            (custom endpoints test per key from the row instead). */}
                        {group.platform !== 'custom' && !group.search && (
                          <DropdownMenuItem onClick={() => setTestTarget({ platform: group.platform, label: group.label })}>
                            {t('keys.testModels')}
                            <FlaskConical className="ml-auto size-3.5" />
                          </DropdownMenuItem>
                        )}
                        {group.customGroup && (
                          <DropdownMenuItem onClick={() => copyGroupHandle(group.customGroup!)}>
                            {t('keys.copyGroupHandle')}
                            <Copy className="ml-auto size-3.5" />
                          </DropdownMenuItem>
                        )}
                        {!group.search && (
                          <DropdownMenuItem onClick={() => setAddModelTarget({ platform: group.platform })}>
                            {t('keys.addCustomModel')}
                            <Sparkles className="ml-auto size-3.5" />
                          </DropdownMenuItem>
                        )}
                        {group.url && (
                          <DropdownMenuItem onClick={() => window.open(group.url, '_blank', 'noopener,noreferrer')}>
                            {t('keys.getApiKey')}
                            <ExternalLink className="ml-auto size-3.5" />
                          </DropdownMenuItem>
                        )}
                        {proxyEnabled && (
                          <DropdownMenuCheckboxItem
                            checked={!bypassPlatforms.includes(group.platform)}
                            onCheckedChange={() => toggleBypass.mutate(group.platform)}
                            closeOnClick={false}
                          >
                            {t('keys.routeViaProxy')}
                          </DropdownMenuCheckboxItem>
                        )}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  <button
                    type="button"
                    onClick={() => toggleGroup(group.value, expanded)}
                    aria-label={expanded ? t('common.hide') : t('common.show')}
                    className={buttonVariants({ variant: 'ghost', size: 'icon-xs' })}
                  >
                    <ChevronDown className={`size-4 text-muted-foreground transition-transform ${expanded ? '' : '-rotate-90'}`} />
                  </button>
                </div>

                {/* #787: batch bar — appears only while keys of THIS group are
                    selected. One mutation per key (the per-key endpoint), which
                    keeps the router and health caches consistent. */}
                {(() => {
                  const groupSelected = group.keys.filter(k => selectedKeyIds.has(k.id))
                  if (groupSelected.length === 0) return null
                  const clearGroup = () => setSelectedKeyIds(prev => {
                    const next = new Set(prev)
                    groupSelected.forEach(k => next.delete(k.id))
                    return next
                  })
                  const bulk = (action: BulkAction) => {
                    bulkKeys.mutate({ ids: groupSelected.map(k => k.id), action })
                    clearGroup()
                  }
                  return (
                    <div className="mb-2 flex items-center gap-2 rounded-lg border bg-muted/40 px-3 py-1.5 text-xs">
                      <span className="text-muted-foreground">{t('keys.bulkSelected', { count: groupSelected.length })}</span>
                      <Button size="xs" variant="outline" disabled={bulkKeys.isPending} onClick={() => bulk('enable')}>
                        {t('keys.bulkEnable')}
                      </Button>
                      <Button size="xs" variant="outline" disabled={bulkKeys.isPending} onClick={() => bulk('disable')}>
                        {t('keys.bulkDisable')}
                      </Button>
                      {/* Delete takes the dashboard's arm-then-fire idiom, same as the
                          per-key Remove below; the armed label names the count, since
                          one misclick here would take out the whole selection. */}
                      <ConfirmButton
                        variant="outline"
                        size="xs"
                        className="text-muted-foreground hover:text-destructive"
                        confirmLabel={t('keys.bulkDeleteConfirm', { count: groupSelected.length })}
                        onConfirm={() => bulk('delete')}
                        disabled={bulkKeys.isPending}
                      >
                        {t('keys.bulkDelete')}
                      </ConfirmButton>
                      <Button size="xs" variant="ghost" onClick={clearGroup}>
                        {t('common.dismiss')}
                      </Button>
                    </div>
                  )
                })()}

                {expanded && (
                  <div className="rounded-2xl border divide-y bg-card overflow-hidden">
                    {group.keys.map(k => {
                      const status = statusOf(k)
                      const health = healthKeyMap.get(k.id)
                      const lastChecked = health?.lastCheckedAt ?? k.lastCheckedAt
                      // #1493: "last worked" is separate from "last checked" —
                      // a transport error refreshes the check time without
                      // proving the key works, so a stale worked-time under a
                      // fresh check-time is the signal an operator needs.
                      const lastWorked = health?.lastHealthyAt ?? k.lastHealthyAt ?? null
                      const lastHealthError = health?.lastHealthError ?? k.lastHealthError
                      const balance = balanceOf.get(k.id)
                      const customModels = k.models ?? []
                      const hasCustomModels = customModels.length > 0
                      const isExpanded = expandedKeyIds.has(k.id)
                      const isChecking = checkKey.isPending && checkKey.variables === k.id
                      const checkinRequired = k.platform === 'apinex' && k.cooldowns?.some(c => c.source === 'checkin')
                      const pausedUntilMs = keyPausedUntil(k)
                      const pausedUntilLabel = pausedUntilMs !== null ? formatPauseReturnTime(pausedUntilMs) : ''
                      const apiUrl = k.apiUrl ?? k.baseUrl ?? null
                      const reorderPool = k.platform === 'custom'
                        ? group.keys.filter(x => (x.baseUrl ?? '').trim().replace(/\/+$/, '') === (k.baseUrl ?? '').trim().replace(/\/+$/, ''))
                        : group.keys
                      const poolIndex = reorderPool.findIndex(x => x.id === k.id)
                      const canReorder = reorderPool.length > 1 && q === '' && statusFilter === 'all'
                      return (
                        <div key={k.id} className="bg-card">
                          <div className="group/krow flex flex-wrap sm:flex-nowrap items-center gap-x-3 gap-y-1 px-4 py-3 hover:bg-muted/40 transition-colors">
                            {/* #787: bulk-select checkbox — enabling the row-level
                                batch bar below. Deliberately secondary: the switch
                                stays the primary per-key control, and a checkbox on
                                every row at rest is chrome nobody asked for. It fades
                                in on row hover, on keyboard focus, and for as long as
                                the group holds a selection. Opacity, not display: the
                                box keeps its width either way, so nothing in the row
                                shifts when it appears. */}
                            <input
                              type="checkbox"
                              checked={selectedKeyIds.has(k.id)}
                              onChange={(e) => {
                                setSelectedKeyIds(prev => {
                                  const next = new Set(prev)
                                  if (e.target.checked) next.add(k.id)
                                  else next.delete(k.id)
                                  return next
                                })
                              }}
                              aria-label={t('keys.selectKey')}
                              className={`size-3.5 flex-shrink-0 accent-foreground cursor-pointer transition-opacity focus-visible:opacity-100 ${groupHasSelection ? 'opacity-100' : 'opacity-0 group-hover/krow:opacity-100'}`}
                            />
                            {/* Per-key switch (#705). The group switch writes every key of the
                                platform at once, which for the Custom group meant every endpoint
                                you run. The API has taken a per-key `enabled` all along and the
                                router honours it; only the dashboard could not say it. Leading,
                                like the group's own switch, so the hierarchy reads at a glance
                                and a disabled key is visible without hovering the row. */}
                            <Switch
                              size="sm"
                              checked={k.enabled}
                              onCheckedChange={(checked) => setKeyEnabled.mutate({ id: k.id, enabled: checked })}
                              disabled={setKeyEnabled.isPending && setKeyEnabled.variables?.id === k.id}
                              aria-label={t('keys.enable')}
                            />
                            <span className={`size-1.5 rounded-full flex-shrink-0 ${pausedUntilMs !== null ? 'bg-amber-500' : (statusDot[status] ?? statusDot.unknown)}`} />
                            {hasCustomModels && (
                              <Button
                                type="button"
                                variant="ghost"
                                size="xs"
                                className="size-6 p-0 text-muted-foreground"
                                onClick={() => toggleExpandedKey(k.id)}
                                title={isExpanded ? t('common.hide') : t('common.show')}
                              >
                                <ChevronDown className={`size-3 transition-transform ${isExpanded ? 'rotate-180' : ''}`} />
                              </Button>
                            )}
                            <code className={`text-xs font-mono flex-shrink-0 ${k.enabled ? '' : 'opacity-50'}`}>{k.maskedKey}</code>
                            {k.priority != null && k.priority > 0 && (
                              <Badge variant="outline" className={`px-1.5 py-0 text-[10px] font-mono tabular-nums ${k.enabled ? '' : 'opacity-50'}`}>
                                #{k.priority}
                              </Badge>
                            )}
                            {/* Clicking the label is still the edit affordance (#705),
                                but the dialog also lets a credential be replaced in place. */}
                            <button
                              type="button"
                              onClick={() => startEditing(k)}
                              title={t('keys.editKey')}
                              className={`max-w-[220px] truncate rounded text-xs hover:text-foreground hover:underline underline-offset-2 ${k.label ? 'text-muted-foreground' : 'text-muted-foreground/50'} ${k.enabled ? '' : 'opacity-50'}`}
                            >
                              {k.label || t('keys.editKey')}
                            </button>
                            {k.baseUrl && (
                              <code className={`text-[11px] text-muted-foreground font-mono truncate max-w-[260px] ${k.enabled ? '' : 'opacity-50'}`} title={k.baseUrl}>
                                {k.baseUrl}
                              </code>
                            )}
                            {pausedUntilMs !== null ? (
                              <span
                                className={`inline-flex items-center rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium tabular-nums text-amber-800 dark:bg-amber-400/15 dark:text-amber-300 ${k.enabled ? '' : 'opacity-50'}`}
                                data-testid="key-paused-badge"
                              >
                                {pausedUntilLabel
                                  ? t('pausedKeys.keyPausedUntil', { time: pausedUntilLabel })
                                  : t('pausedKeys.keyPaused')}
                              </span>
                            ) : (
                              <span className={`text-xs text-muted-foreground ${k.enabled ? '' : 'opacity-50'}`}>{statusLabelKey[status] ? t(statusLabelKey[status]) : status}</span>
                            )}
                            {/* Only a SCOPED key shows anything (#657); an unscoped one stays as it always was. */}
                            {(k.modelScope?.length ?? 0) > 0 && (
                              <Badge
                                variant="secondary"
                                className={`text-[10px] text-muted-foreground ${k.enabled ? '' : 'opacity-50'}`}
                                title={k.modelScope!.join(', ')}
                              >
                                {t(k.modelScope!.length === 1 ? 'keys.modelScopeBadgeOne' : 'keys.modelScopeBadgeOther', { count: k.modelScope!.length })}
                              </Badge>
                            )}
                            {/* #1403 phase 3: the provider-reported balance (#1403).
                                Amber at ≤20% left — the same low-balance signal the
                                Quota outlook panel gives, but visible where the operator
                                actually scans keys instead of on a second tab. */}
                            {balance && (
                              <Tooltip
                                text={balance.limit != null
                                  ? t('keys.quotaBalanceHint', { remaining: new Intl.NumberFormat(locale).format(balance.remaining), limit: new Intl.NumberFormat(locale).format(balance.limit), metric: t(METRIC_LABEL_KEY[balance.metric]) })
                                  : t('keys.quotaBalanceLeft', { remaining: new Intl.NumberFormat(locale).format(balance.remaining) })}
                              >
                                <Badge
                                  variant="outline"
                                  aria-label={t('keys.quotaBalanceLeft', { remaining: new Intl.NumberFormat(locale).format(balance.remaining) })}
                                  className={`text-[10px] tabular-nums ${balance.fraction != null && balance.fraction <= 0.2
                                    ? 'border-amber-600/30 text-amber-700 dark:text-amber-300'
                                    : 'text-muted-foreground'} ${k.enabled ? '' : 'opacity-50'}`}
                                >
                                  {balance.limit != null && balance.fraction != null
                                    ? `${Math.round(balance.fraction * 100)}% ${t(METRIC_LABEL_KEY[balance.metric])}`
                                    : `${new Intl.NumberFormat(locale).format(balance.remaining)} ${t(METRIC_LABEL_KEY[balance.metric])}`}
                                </Badge>
                              </Tooltip>
                            )}
                            <div className="flex-1" />
                            {lastChecked && (
                              <Tooltip
                                text={lastWorked
                                  ? t('keys.lastWorkedHint', { when: formatSqliteUtcToLocalTime(lastWorked, { hour: '2-digit', minute: '2-digit' }) })
                                  : t('keys.lastWorkedNever')}
                              >
                                <span className="text-[11px] text-muted-foreground tabular-nums">
                                  {formatSqliteUtcToLocalTime(lastChecked, { hour: '2-digit', minute: '2-digit' })}
                                </span>
                              </Tooltip>
                            )}
                            <div className="flex w-full flex-wrap justify-end sm:w-auto sm:flex-nowrap items-center gap-0.5 opacity-0 transition-opacity group-hover/krow:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100">
                              {canReorder && (
                                <>
                                  <Button
                                    variant="ghost"
                                    size="icon-xs"
                                    onClick={() => moveKeyInPool(reorderPool, poolIndex, -1)}
                                    disabled={poolIndex <= 0 || reorderKeys.isPending}
                                    aria-label={t('embeddings.moveUp')}
                                    title={t('embeddings.moveUp')}
                                  >
                                    <ArrowUp className="size-3" />
                                  </Button>
                                  <Button
                                    variant="ghost"
                                    size="icon-xs"
                                    onClick={() => moveKeyInPool(reorderPool, poolIndex, 1)}
                                    disabled={poolIndex >= reorderPool.length - 1 || reorderKeys.isPending}
                                    aria-label={t('embeddings.moveDown')}
                                    title={t('embeddings.moveDown')}
                                  >
                                    <ArrowDown className="size-3" />
                                  </Button>
                                </>
                              )}
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                onClick={() => startEditing(k)}
                                aria-label={t('keys.editKey')}
                                title={t('keys.editKey')}
                              >
                                <Pencil className="size-3" />
                              </Button>
                              {!k.keyless && !isSearchPlatform(k.platform) && (
                                <Tooltip text={t('keys.editModels')}>
                                  <Button
                                    variant="ghost"
                                    size="icon-xs"
                                    onClick={() => setModelEditorKeyId(k.id)}
                                    aria-label={t('keys.editModels')}
                                    title={t('keys.editModels')}
                                  >
                                    <Layers className="size-3" />
                                  </Button>
                                </Tooltip>
                              )}
                              {!k.keyless && (
                                <Tooltip text={t('keys.copyFullKey')}>
                                  <Button
                                    variant="ghost"
                                    size="icon-xs"
                                    onClick={() => setCopyKey({ id: k.id, maskedKey: k.maskedKey })}
                                    aria-label={t('keys.copyFullKey')}
                                  >
                                    <Copy className="size-3" />
                                  </Button>
                                </Tooltip>
                              )}
                              {apiUrl && (
                                <Tooltip text={copiedUrlKeyId === k.id ? t('setup.copiedUrl') : `${t('setup.copyUrl')}\n${apiUrl}`}>
                                  <Button
                                    variant="ghost"
                                    size="icon-xs"
                                    onClick={() => copyApiUrl(k.id, apiUrl)}
                                    aria-label={copiedUrlKeyId === k.id ? t('setup.copiedUrl') : t('setup.copyUrl')}
                                  >
                                    {copiedUrlKeyId === k.id
                                      ? <Check className="size-3 text-emerald-600 dark:text-emerald-400" />
                                      : <Link2 className="size-3" />}
                                  </Button>
                                </Tooltip>
                              )}
                              {k.platform !== 'custom' && k.modelDiscovery && (
                                <Tooltip text={t('keys.discoverModels')}>
                                  <Button
                                    variant="ghost"
                                    size="icon-xs"
                                    onClick={() => setDiscoverTarget({ keyId: k.id, builtin: true })}
                                    aria-label={t('keys.discoverModels')}
                                  >
                                    <ListPlus className="size-3" />
                                  </Button>
                                </Tooltip>
                              )}
                              {k.platform === 'custom' && k.baseUrl && (
                                <>
                                  <Tooltip text={t('keys.addKey')}>
                                    <Button
                                      variant="ghost"
                                      size="icon-xs"
                                      onClick={() => setAddKeyBaseUrl(k.baseUrl!)}
                                      aria-label={t('keys.addKey')}
                                    >
                                      <KeyRound className="size-3" />
                                    </Button>
                                  </Tooltip>
                                  <Tooltip text={t('keys.discoverModels')}>
                                    <Button
                                      variant="ghost"
                                      size="icon-xs"
                                      onClick={() => setDiscoverTarget({ keyId: k.id, builtin: false })}
                                      aria-label={t('keys.discoverModels')}
                                    >
                                      <ListPlus className="size-3" />
                                    </Button>
                                  </Tooltip>
                                  <Tooltip text={t('keys.addCustomModel')}>
                                    <Button
                                      variant="ghost"
                                      size="icon-xs"
                                      onClick={() => setAddModelTarget({ platform: 'custom', keyId: k.id })}
                                      aria-label={t('keys.addCustomModel')}
                                    >
                                      <Sparkles className="size-3" />
                                    </Button>
                                  </Tooltip>
                                  <Tooltip text={t('keys.testModels')}>
                                    <Button
                                      variant="ghost"
                                      size="icon-xs"
                                      onClick={() => setTestTarget({ platform: 'custom', keyId: k.id, label: k.label || k.baseUrl! })}
                                      aria-label={t('keys.testModels')}
                                    >
                                      <FlaskConical className="size-3" />
                                    </Button>
                                  </Tooltip>
                                  <Tooltip text={t('keys.probeNow')}>
                                    <ConfirmButton
                                      variant="ghost"
                                      size="icon-xs"
                                      armedSize="xs"
                                      confirmLabel={t('keys.probeConfirm')}
                                      onConfirm={() => probeKey.mutate(k.id)}
                                      disabled={probeKey.isPending}
                                      title={t('keys.probeNow')}
                                      aria-label={t('keys.probeNow')}
                                    >
                                      <Zap className={`size-3 ${probeKey.isPending ? 'animate-pulse' : ''}`} />
                                    </ConfirmButton>
                                  </Tooltip>
                                </>
                              )}
                              {/* Deliberately secondary (#657): a small hover-cluster affordance,
                                  not a first-fold control. */}
                              {!k.keyless && (
                                <Tooltip text={t('keys.modelScope')}>
                                  <Button
                                    variant="ghost"
                                    size="icon-xs"
                                    onClick={() => setScopeKeyId(k.id)}
                                    aria-label={t('keys.modelScope')}
                                  >
                                    <ListFilter className="size-3" />
                                  </Button>
                                </Tooltip>
                              )}
                              <Tooltip text={t('keys.checkNow')}>
                                <Button
                                  variant="ghost"
                                  size="icon-xs"
                                  onClick={() => checkKey.mutate(k.id)}
                                  disabled={checkKey.isPending}
                                  aria-label={t('keys.checkNow')}
                                >
                                  <RefreshCw className={`size-3 ${isChecking ? 'animate-spin' : ''}`} />
                                </Button>
                              </Tooltip>
                              <ConfirmButton
                                variant="ghost"
                                size="icon-xs"
                                armedSize="xs"
                                className="text-muted-foreground hover:text-destructive"
                                confirmLabel={t('keys.confirmRemove')}
                                onConfirm={() => deleteKey.mutate(k.id)}
                                disabled={deleteKey.isPending}
                                title={t('common.remove')}
                                aria-label={t('common.remove')}
                              >
                                <Trash2 className="size-3" />
                              </ConfirmButton>
                            </div>
                          </div>
                          {checkinRequired && (
                            <ApinexCheckinNotice
                              disabled={resumeCheckinKey.isPending}
                              resuming={resumeCheckinKey.isPending && resumeCheckinKey.variables === k.id}
                              onResume={() => resumeCheckinKey.mutate(k.id)}
                            />
                          )}
                          {/* #1545: unknown validity on a never-probed provider is grey
                              information; only a real probe failure is red. */}
                          <KeyCheckNotice
                            autoHealthCheck={k.autoHealthCheck}
                            keyCheckUnavailable={k.keyCheckUnavailable}
                            status={status}
                            lastHealthError={lastHealthError}
                            modelsAvailable={k.modelsAvailable}
                          />
                          {hasCustomModels && isExpanded && (
                            <div className="border-t bg-muted/20 px-4 py-3 pl-12">
                              {/* #1504: batch bar for the model chips of THIS key —
                                  same arm-then-fire idiom as the #787 key bar above.
                                  One DELETE per model against the existing per-model
                                  routes, outcome reported once. */}
                              {(() => {
                                const keySelected = customModels.filter(m => selectedModelKeys.has(customModelDeleteKey(m)))
                                if (keySelected.length === 0) return null
                                const clearModels = () => setSelectedModelKeys(prev => {
                                  const next = new Set(prev)
                                  keySelected.forEach(m => next.delete(customModelDeleteKey(m)))
                                  return next
                                })
                                return (
                                  <div className="mb-2 flex items-center gap-2 text-xs">
                                    <span className="text-muted-foreground">{t('keys.bulkSelected', { count: keySelected.length })}</span>
                                    <ConfirmButton
                                      variant="outline"
                                      size="xs"
                                      className="text-muted-foreground hover:text-destructive"
                                      confirmLabel={t('keys.bulkDeleteConfirm', { count: keySelected.length })}
                                      onConfirm={() => {
                                        bulkModels.mutate(keySelected)
                                        clearModels()
                                      }}
                                      disabled={bulkModels.isPending}
                                    >
                                      {t('keys.bulkDelete')}
                                    </ConfirmButton>
                                  </div>
                                )
                              })()}
                              <div className="flex flex-wrap gap-2">
                                {customModels.map(model => {
                                  const modelKey = customModelDeleteKey(model)
                                  return (
                                    <div key={modelKey} className="inline-flex min-w-0 items-center gap-2 rounded-md border bg-background px-2 py-1 text-[11px]">
                                      <input
                                        type="checkbox"
                                        checked={selectedModelKeys.has(modelKey)}
                                        onChange={(e) => {
                                          setSelectedModelKeys(prev => {
                                            const next = new Set(prev)
                                            if (e.target.checked) next.add(modelKey)
                                            else next.delete(modelKey)
                                            return next
                                          })
                                        }}
                                        aria-label={t('keys.selectModel')}
                                        className="size-3 flex-shrink-0 accent-foreground cursor-pointer"
                                      />
                                      <span className="rounded border px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-muted-foreground">
                                        {t(CUSTOM_MODEL_KIND_LABEL[model.kind])}
                                      </span>
                                      <span className="max-w-[180px] truncate font-medium" title={model.modelId}>
                                        {model.displayName}
                                      </span>
                                      {model.family && (
                                        <code className="max-w-[160px] truncate text-muted-foreground" title={model.family}>
                                          {model.family}
                                        </code>
                                      )}
                                      <ConfirmButton
                                        className="h-5 px-1 text-muted-foreground hover:text-destructive"
                                        disabled={deleteCustomModel.isPending}
                                        onConfirm={() => deleteCustomModel.mutate(model)}
                                        title={t('common.remove')}
                                        aria-label={t('common.remove')}
                                      >
                                        <Trash2 className="size-3" />
                                      </ConfirmButton>
                                    </div>
                                  )
                                })}
                              </div>
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}

      {discoverTarget !== null && (
        <DiscoverModelsDialog
          open
          onOpenChange={(open) => { if (!open) setDiscoverTarget(null) }}
          endpoint={{ keyId: discoverTarget.keyId }}
          builtin={discoverTarget.builtin}
        />
      )}

      {addKeyBaseUrl !== null && (
        <AddEndpointKeyDialog
          open
          onOpenChange={(open) => { if (!open) setAddKeyBaseUrl(null) }}
          baseUrl={addKeyBaseUrl}
        />
      )}

      {testTarget !== null && (
        <TestModelsDialog
          platform={testTarget.platform}
          keyId={testTarget.keyId}
          label={testTarget.label}
          onAddProvider={(platform) => {
            setTestTarget(null)
            onAddKey(platform)
          }}
          onOpenChange={(open) => { if (!open) setTestTarget(null) }}
        />
      )}

      {addModelTarget !== null && (
        <AddModelDialog
          open
          initialPlatform={addModelTarget.platform}
          initialKeyId={addModelTarget.keyId}
          onOpenChange={(open) => { if (!open) setAddModelTarget(null) }}
        />
      )}

      {copyKey !== null && (
        <CopyKeyDialog
          keyId={copyKey.id}
          maskedKey={copyKey.maskedKey}
          onOpenChange={(open) => { if (!open) setCopyKey(null) }}
        />
      )}

      {(() => {
        // Resolved from the live query so a save re-seeds the next open (#657).
        const scopeKey = scopeKeyId !== null ? keys.find(k => k.id === scopeKeyId) : undefined
        return scopeKey ? (
          <ModelScopeDialog
            apiKey={scopeKey}
            onOpenChange={(open) => { if (!open) setScopeKeyId(null) }}
          />
        ) : null
      })()}
      {(() => {
        const modelKey = modelEditorKeyId !== null ? keys.find(k => k.id === modelEditorKeyId) : undefined
        return modelKey ? (
          <EditModelsDialog
            apiKey={modelKey}
            onOpenChange={(open) => { if (!open) setModelEditorKeyId(null) }}
          />
        ) : null
      })()}
      {(() => {
        // Resolved from the live query so a successful save closes on fresh data.
        const editKey = editingKeyId !== null ? keys.find(k => k.id === editingKeyId) : undefined
        return editKey ? (
          <EditKeyDialog
            apiKey={editKey}
            onOpenChange={(open) => { if (!open) setEditingKeyId(null) }}
          />
        ) : null
      })()}
    </div>
  )
}
