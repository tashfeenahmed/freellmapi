import { useMemo, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { Check, ChevronDown, Layers, ListFilter, Pencil, Plus, Trash2 } from 'lucide-react'
import { useI18n } from '@/i18n'
import { apiFetch, type ApiError } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { Tooltip } from '@/components/tooltip'
import { matchesKeywords, parseKeywords } from '@/lib/chain-keywords'

// Named fallback chains (#960/#895). The backend /api/profiles CRUD is
// complete and every chain is listed as an `auto:<name>` model in /v1/models;
// this panel is the missing dashboard surface: list chains, create new ones,
// switch the active chain (the fallback table below then edits that chain),
// and delete custom ones.
//
// Deliberately a secondary, collapsed-by-default accordion on the Fallback
// page rather than its own nav entry: most installs use one chain forever, and
// the routing table below is what the page is for.

const COLLAPSED_KEY = 'freellmapi.chainManager.collapsed'

function readCollapsed(): boolean {
  try {
    const stored = localStorage.getItem(COLLAPSED_KEY)
    return stored === null ? true : stored === '1'
  } catch {
    return true
  }
}

export interface Chain {
  id: number
  name: string
  emoji: string
  color: string
  type: 'default' | 'builtin' | 'custom'
  is_favorite: number
  sort_order: number
  auto_sort: string | null
  // Per-chain routing preset (NULL = inherit the global routing_strategy).
  routing_strategy?: string | null
  layout_config: string | null
  // 0 once the chain opts out of the catalog-sync backfill (#895), which is
  // what an empty-created chain does — it stays exactly as hand-built.
  auto_include_new_models: number
  // Keyword rules (#1868): comma-separated words. A catalog model whose id
  // contains an include word (and no exclude word) joins this chain on sync.
  include_keywords?: string | null
  exclude_keywords?: string | null
  created_at: string
}

interface CatalogRow {
  modelId: string
  displayName: string
  retiredUpstream?: boolean
}

export function ChainManager() {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const [newName, setNewName] = useState('')
  const [startEmpty, setStartEmpty] = useState(true)
  const [createError, setCreateError] = useState('')
  const [collapsed, setCollapsed] = useState<boolean>(readCollapsed)
  // Inline rename (#1179): one row is editable at a time, like the Playground
  // conversation list. Renaming is safe mid-flight — routing resolves the name
  // at request time — but in-flight auto:<old-name> requests fail, so the
  // confirm step says so.
  const [renamingId, setRenamingId] = useState<number | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [renameError, setRenameError] = useState('')
  // Keyword rules editor: one chain at a time, like rename.
  const [rulesId, setRulesId] = useState<number | null>(null)
  const [includeDraft, setIncludeDraft] = useState('')
  const [excludeDraft, setExcludeDraft] = useState('')
  const [rulesError, setRulesError] = useState('')

  const { data: chains = [] } = useQuery<Chain[]>({
    queryKey: ['profiles'],
    queryFn: () => apiFetch('/api/profiles'),
  })
  const { data: active } = useQuery<{ activeProfileId: number | null }>({
    queryKey: ['profiles', 'active'],
    queryFn: () => apiFetch('/api/profiles/active'),
  })

  // The catalog, for the live "matches now" preview. Only loaded while the
  // rules editor is open.
  const { data: catalog = [] } = useQuery<CatalogRow[]>({
    queryKey: ['fallback'],
    queryFn: () => apiFetch('/api/fallback'),
    enabled: rulesId !== null,
  })
  const preview = useMemo(() => {
    const include = parseKeywords(includeDraft)
    if (include.length === 0) return []
    const exclude = parseKeywords(excludeDraft)
    const seen = new Set<string>()
    return catalog.filter(row => {
      // Retired models stay out when the rule is saved, so leave them out here.
      if (row.retiredUpstream || seen.has(row.modelId) || !matchesKeywords(row.modelId, include, exclude)) return false
      seen.add(row.modelId)
      return true
    })
  }, [catalog, includeDraft, excludeDraft])

  const invalidate = async () => {
    // Resolve WHICH chain is active before refreshing anything keyed on it
    // (#1047): invalidating ['fallback'] first refetched the chain table under
    // the old profile id — a wasted full-catalog round trip, and the write that
    // poisoned the old chain's cache entry with the new chain's rows.
    await queryClient.refetchQueries({ queryKey: ['profiles', 'active'], exact: true })
    queryClient.invalidateQueries({ queryKey: ['profiles'] })
    // The fallback table renders the active chain; refresh it too. The prefix
    // covers the chain, routing, token-usage and rate-limit queries.
    queryClient.invalidateQueries({ queryKey: ['fallback'] })
  }

  // Per-chain routing preset. PUT is a partial update, so sending only
  // routing_strategy leaves the rest of the chain alone; null clears it back to
  // "inherit the global strategy".
  const setStrategy = useMutation({
    mutationFn: ({ profileId, strategy }: { profileId: number; strategy: string | null }) =>
      apiFetch(`/api/profiles/${profileId}`, {
        method: 'PUT',
        body: JSON.stringify({ routing_strategy: strategy }),
      }),
    onSuccess: () => invalidate(),
  })

  const createChain = useMutation({
    mutationFn: (payload: { name: string; empty: boolean }) =>
      apiFetch('/api/profiles', { method: 'POST', body: JSON.stringify(payload) }),
    onSuccess: () => {
      invalidate()
      setNewName('')
      setCreateError('')
    },
    // Names are validated server-side (max 20 chars, Latin/digits/-/_ only, a
    // list of reserved words, no duplicates). Say which rule was broken rather
    // than swallowing the 400/409.
    onError: (error: ApiError) => setCreateError(error.message || t('chains.createFailed')),
  })
  const setActive = useMutation({
    mutationFn: (profileId: number) =>
      apiFetch('/api/profiles/active', { method: 'POST', body: JSON.stringify({ profileId }) }),
    onSuccess: invalidate,
  })
  const deleteChain = useMutation({
    mutationFn: (profileId: number) =>
      apiFetch(`/api/profiles/${profileId}`, { method: 'DELETE' }),
    onSuccess: invalidate,
  })
  const saveRules = useMutation({
    mutationFn: ({ profileId, include, exclude }: { profileId: number; include: string; exclude: string }) =>
      apiFetch(`/api/profiles/${profileId}`, {
        method: 'PUT',
        body: JSON.stringify({ include_keywords: include || null, exclude_keywords: exclude || null }),
      }),
    onSuccess: () => {
      invalidate()
      setRulesId(null)
      setRulesError('')
    },
    onError: (error: ApiError) => setRulesError(error.message || t('chains.rulesFailed')),
  })
  const renameChain = useMutation({
    mutationFn: ({ profileId, name }: { profileId: number; name: string }) =>
      apiFetch(`/api/profiles/${profileId}`, { method: 'PUT', body: JSON.stringify({ name }) }),
    onSuccess: () => {
      invalidate()
      setRenamingId(null)
      setRenameError('')
    },
    // Same server rules as create (charset, length, reserved, taken); show
    // which one fired instead of leaving the row stuck in edit mode.
    onError: (error: ApiError) => setRenameError(error.message || t('chains.renameFailed')),
  })

  if (chains.length === 0) return null

  const activeId = active?.activeProfileId ?? null

  function toggle() {
    setCollapsed(prev => {
      const next = !prev
      try { localStorage.setItem(COLLAPSED_KEY, next ? '1' : '0') } catch { /* ignore */ }
      return next
    })
  }

  return (
    <section className="rounded-lg border bg-card">
      <button
        type="button"
        onClick={toggle}
        aria-expanded={!collapsed}
        aria-label={collapsed ? t('common.show') : t('common.hide')}
        className={`flex w-full flex-wrap items-center justify-between gap-2 px-4 py-3 text-left ${collapsed ? '' : 'border-b'}`}
      >
        <div className="flex items-center gap-2">
          <Layers className="size-4 text-muted-foreground" />
          <div>
            <h2 className="text-sm font-medium">{t('chains.title')}</h2>
            <p className="text-xs text-muted-foreground">{t('chains.description')}</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground tabular-nums">
            {t('chains.count', { count: chains.length })}
          </span>
          <ChevronDown className={`size-4 text-muted-foreground transition-transform ${collapsed ? '-rotate-90' : ''}`} />
        </div>
      </button>

      {!collapsed && (
        <div className="p-4">
          <div className="space-y-2">
            {chains.map(chain => {
              const isActive = chain.id === activeId
              const isProtected = chain.type === 'default' || chain.type === 'builtin'
              const isRenaming = renamingId === chain.id
              if (isRenaming) {
                return (
                  <form
                    key={chain.id}
                    className="flex items-center gap-2 rounded-xl border border-foreground/25 bg-muted/50 px-3 py-2"
                    onSubmit={e => {
                      e.preventDefault()
                      const name = renameDraft.trim()
                      if (!name || renameChain.isPending) return
                      if (name !== chain.name
                        && !window.confirm(t('chains.renameConfirm', { oldName: chain.name, name }))) return
                      renameChain.mutate({ profileId: chain.id, name })
                    }}
                  >
                    <Input
                      autoFocus
                      value={renameDraft}
                      onChange={e => {
                        setRenameDraft(e.target.value)
                        setRenameError('')
                      }}
                      onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); setRenamingId(null); setRenameError('') } }}
                      aria-label={t('chains.renamePlaceholder')}
                      placeholder={t('chains.renamePlaceholder')}
                      className="h-7 max-w-48 text-sm"
                    />
                    <Button type="submit" size="sm" variant="secondary" className="h-7 px-2 text-xs" disabled={!renameDraft.trim() || renameChain.isPending}>
                      {t('common.save')}
                    </Button>
                    <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => { setRenamingId(null); setRenameError('') }}>
                      {t('common.cancel')}
                    </Button>
                    {renameError && <span className="text-xs text-rose-600 dark:text-rose-400">{renameError}</span>}
                  </form>
                )
              }
              return (
                <div key={chain.id}>
                <div
                  className={`flex flex-wrap items-center gap-2 rounded-xl border px-3 py-2 ${
                    isActive ? 'border-foreground/25 bg-muted/50' : 'border-transparent hover:bg-muted/40'
                  }`}
                >
                  <span className="flex items-center gap-1.5 text-sm font-medium" title={chain.name}>
                    {chain.emoji || <Layers className="size-3.5 text-muted-foreground" />}
                    <span className="truncate">{chain.name}</span>
                  </span>
                  {/* The id a client sends to pick this chain per request. */}
                  <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                    auto:{chain.name.toLowerCase()}
                  </code>
                  {isActive && (
                    <Badge variant="secondary" className="gap-1">
                      <Check className="size-3" />
                      {t('chains.active')}
                    </Badge>
                  )}
                  {isProtected && !isActive && (
                    <span className="text-[11px] text-muted-foreground">{t('chains.default')}</span>
                  )}
                  {chain.auto_include_new_models === 0 && (
                    <Tooltip text={t('chains.curatedHint')}>
                      <span className="cursor-help text-[11px] text-muted-foreground underline decoration-dotted underline-offset-2">
                        {t('chains.curated')}
                      </span>
                    </Tooltip>
                  )}
                  {parseKeywords(chain.include_keywords).length > 0 && (
                    <Tooltip text={t('chains.rulesSavedHint')}>
                      <span className="cursor-help rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                        {t('chains.rulesSaved', { words: parseKeywords(chain.include_keywords).join(', ') })}
                      </span>
                    </Tooltip>
                  )}
                  {/* Rank this chain's own models by its own preset. Rendered
                      for every chain because a NULL value is itself meaningful
                      ("inherit"), and the operator needs to see which it is. */}
                  <select
                    value={chain.routing_strategy ?? ''}
                    onChange={e => setStrategy.mutate({
                      profileId: chain.id,
                      strategy: e.target.value || null,
                    })}
                    disabled={setStrategy.isPending}
                    title={t('chains.strategyHint')}
                    aria-label={t('chains.strategy')}
                    className="h-6 cursor-pointer rounded-md border border-input bg-background px-1 text-[11px] text-muted-foreground disabled:opacity-50"
                  >
                    <option value="">{t('chains.strategyInherit')}</option>
                    <option value="priority">{t('chains.strategyPriority')}</option>
                    <option value="balanced">{t('chains.strategyBalanced')}</option>
                    <option value="smartest">{t('chains.strategySmartest')}</option>
                    <option value="fastest">{t('chains.strategyFastest')}</option>
                    <option value="reliable">{t('chains.strategyReliable')}</option>
                  </select>
                  <span className="flex-1" />
                  {/* Actions wrap as one group, so a narrow row never strands
                      a single icon on its own line. */}
                  <span className="flex items-center">
                  {!isActive && (
                    <Tooltip text={t('chains.activateHint')}>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs"
                        disabled={setActive.isPending}
                        onClick={() => setActive.mutate(chain.id)}
                      >
                        {t('chains.activate')}
                      </Button>
                    </Tooltip>
                  )}
                  {!isProtected && (
                    <Tooltip text={t('chains.rulesHint')}>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs text-muted-foreground"
                        aria-label={t('chains.rules')}
                        aria-expanded={rulesId === chain.id}
                        onClick={() => {
                          if (rulesId === chain.id) { setRulesId(null); return }
                          setRulesId(chain.id)
                          setRulesError('')
                          setIncludeDraft(chain.include_keywords ?? '')
                          setExcludeDraft(chain.exclude_keywords ?? '')
                        }}
                      >
                        <ListFilter className="size-3.5" />
                      </Button>
                    </Tooltip>
                  )}
                  {!isProtected && (
                    <Tooltip text={t('chains.renameHint')}>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs text-muted-foreground"
                        aria-label={t('chains.renameHint')}
                        disabled={renameChain.isPending}
                        onClick={() => {
                          setRenamingId(chain.id)
                          setRenameDraft(chain.name)
                          setRenameError('')
                        }}
                      >
                        <Pencil className="size-3.5" />
                      </Button>
                    </Tooltip>
                  )}
                  {!isProtected && (
                    <Tooltip text={t('chains.deleteHint')}>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs text-muted-foreground hover:text-rose-600"
                        aria-label={t('chains.deleteHint')}
                        disabled={deleteChain.isPending}
                        onClick={() => {
                          if (window.confirm(t('chains.deleteConfirm', { name: chain.name }))) {
                            deleteChain.mutate(chain.id)
                          }
                        }}
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </Tooltip>
                  )}
                  </span>
                </div>
                {rulesId === chain.id && (
                  <form
                    className="mt-1 space-y-2 rounded-xl bg-muted/50 px-3 py-3"
                    onSubmit={e => {
                      e.preventDefault()
                      if (saveRules.isPending) return
                      saveRules.mutate({
                        profileId: chain.id,
                        include: parseKeywords(includeDraft).join(', '),
                        exclude: parseKeywords(excludeDraft).join(', '),
                      })
                    }}
                  >
                    <div className="grid gap-2 sm:grid-cols-2">
                      <label className="space-y-1 text-xs text-muted-foreground">
                        <span>{t('chains.rulesInclude')}</span>
                        <Input
                          autoFocus
                          value={includeDraft}
                          onChange={e => setIncludeDraft(e.target.value)}
                          placeholder={t('chains.rulesIncludePlaceholder')}
                          className="h-8 text-sm text-foreground"
                        />
                      </label>
                      <label className="space-y-1 text-xs text-muted-foreground">
                        <span>{t('chains.rulesExclude')}</span>
                        <Input
                          value={excludeDraft}
                          onChange={e => setExcludeDraft(e.target.value)}
                          placeholder={t('chains.rulesExcludePlaceholder')}
                          className="h-8 text-sm text-foreground"
                        />
                      </label>
                    </div>
                    {parseKeywords(includeDraft).length > 0 && (
                      preview.length === 0
                        ? <p className="text-xs text-muted-foreground">{t('chains.rulesNone')}</p>
                        : (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-xs font-medium">{t('chains.rulesMatches', { count: preview.length })}</span>
                            {preview.slice(0, 8).map(row => (
                              <code key={row.modelId} className="rounded bg-background px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                                {row.modelId}
                              </code>
                            ))}
                            {preview.length > 8 && (
                              <span className="text-[11px] text-muted-foreground">{t('chains.rulesMore', { count: preview.length - 8 })}</span>
                            )}
                          </div>
                        )
                    )}
                    <p className="text-[11px] text-muted-foreground">{t('chains.rulesNote')}</p>
                    {rulesError && <p className="text-xs text-rose-600 dark:text-rose-400">{rulesError}</p>}
                    <div className="flex gap-2">
                      <Button type="submit" size="sm" variant="secondary" className="h-7 px-2 text-xs" disabled={saveRules.isPending}>
                        {t('common.save')}
                      </Button>
                      <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => setRulesId(null)}>
                        {t('common.cancel')}
                      </Button>
                    </div>
                  </form>
                )}
                </div>
              )
            })}
          </div>

          <form
            className="mt-3 flex gap-2"
            onSubmit={e => {
              e.preventDefault()
              const name = newName.trim()
              if (name && !createChain.isPending) createChain.mutate({ name, empty: startEmpty })
            }}
          >
            <Input
              value={newName}
              onChange={e => {
                setNewName(e.target.value)
                setCreateError('')
              }}
              placeholder={t('chains.createPlaceholder')}
              aria-label={t('chains.createPlaceholder')}
              className="h-8"
            />
            <Button type="submit" size="sm" className="h-8" disabled={!newName.trim() || createChain.isPending}>
              <Plus className="size-3.5" />
              {t('chains.create')}
            </Button>
          </form>
          <label className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={startEmpty}
              onChange={e => setStartEmpty(e.target.checked)}
              className="size-3.5 accent-foreground"
            />
            <span>{t('chains.startEmpty')}</span>
            <Tooltip text={t('chains.startEmptyHint')}>
              <span className="cursor-help underline decoration-dotted underline-offset-2">?</span>
            </Tooltip>
          </label>

          {createError
            ? <p className="mt-1.5 text-xs text-rose-600 dark:text-rose-400">{createError}</p>
            : <p className="mt-1.5 text-xs text-muted-foreground">{t('chains.nameRules')}</p>}
        </div>
      )}
    </section>
  )
}
