import { useMemo, useRef, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { ArrowDown, ArrowUp, ChevronDown, ListOrdered, Plus, Trash2, X } from 'lucide-react'
import { useI18n } from '@/i18n'
import { apiFetch, type ApiError } from '@/lib/api'
import { memberProviderLabel, type FallbackEntry } from '@/lib/routing'
import {
  buildTiersPayload,
  tierToDraft,
  type RoutingTier,
  type RoutingTierSavePayload,
  type TierDraft,
} from '@/lib/routing-tiers'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ModelCombobox } from '@/components/model-combobox'
import { Tooltip } from '@/components/tooltip'

// Priority tiers inside a profile chain (#2557). The server has two endpoints:
//   GET  /api/profiles/:id/routing-tiers -> RoutingTier[]
//   PUT  /api/profiles/:id/routing-tiers <- [{ name, rank, modelDbIds }]
// The PUT replaces the whole tier list and every membership for the profile,
// so the editor always sends the complete draft. A chain with no tiers routes
// exactly as before; untiered chain rows are the implicit catch-all tier.

export function RoutingTiersEditor() {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  // Both are tagged with the chain they belong to so switching chains discards
  // them without an effect.
  const [expandedState, setExpandedState] = useState<{ profileId: number; value: boolean } | null>(null)
  const [draft, setDraft] = useState<{
    profileId: number
    tiers: TierDraft[]
    dirty: boolean
  } | null>(null)
  const [errorState, setErrorState] = useState<{ profileId: number; message: string } | null>(null)
  const [lastProfileId, setLastProfileId] = useState<number | null>(null)
  const nextKey = useRef(0)

  const { data: active, isPending: activePending } = useQuery<{ activeProfileId: number | null }>({
    queryKey: ['profiles', 'active'],
    queryFn: () => apiFetch('/api/profiles/active'),
  })
  const activeProfileId = active?.activeProfileId ?? null

  // Switching the active chain discards staged edits, collapse state and
  // errors: a later switch back must not resurrect the previous draft.
  if (activeProfileId !== lastProfileId) {
    setLastProfileId(activeProfileId)
    setDraft(null)
    setExpandedState(null)
    setErrorState(null)
  }

  // Keyed by profile id, so switching chains fetches the newly active chain's
  // tiers instead of showing the previous chain's.
  const tiersQuery = useQuery<RoutingTier[]>({
    queryKey: ['routing-tiers', activeProfileId],
    queryFn: () => apiFetch(`/api/profiles/${activeProfileId}/routing-tiers`),
    enabled: !activePending && activeProfileId != null,
  })

  // Same key as FallbackPage's chain query: every model, with its switch in this
  // chain and its number of keys.
  const { data: entries = [] } = useQuery<FallbackEntry[]>({
    queryKey: ['fallback', 'chain', activeProfileId],
    queryFn: () => apiFetch(`/api/fallback?profile=${activeProfileId}`),
    enabled: !activePending && activeProfileId != null,
  })

  const loadedTiers = useMemo(
    () => (Array.isArray(tiersQuery.data) ? tiersQuery.data : [])
      .map(tier => tierToDraft(tier, `tier-${tier.id}`)),
    [tiersQuery.data],
  )
  // Unsaved edits live alongside the loaded list until saved or discarded; a
  // refetch never clobbers them, and a chain switch ignores them.
  const tiers = draft && draft.profileId === activeProfileId ? draft.tiers : loadedTiers
  const dirty = draft && draft.profileId === activeProfileId ? draft.dirty : false
  const expanded = expandedState && expandedState.profileId === activeProfileId ? expandedState.value : null
  const saveError = errorState && errorState.profileId === activeProfileId ? errorState.message : ''

  const models = useMemo(
    () => (Array.isArray(entries) ? entries : [])
      .slice()
      .sort((a, b) => a.priority - b.priority || a.modelDbId - b.modelDbId),
    [entries],
  )
  const modelById = useMemo(() => new Map(models.map(model => [model.modelDbId, model])), [models])
  // What routing can use now, as in the table below. Only these are offered; a
  // model that is already in a tier stays visible when it loses its key.
  const usable = useMemo(() => models.filter(model => model.enabled && model.keyCount > 0), [models])
  const tierNameOf = new Map(tiers.flatMap(tier => tier.modelDbIds.map(id => [id, tier.name] as const)))
  const untieredCount = usable.filter(model => !tierNameOf.has(model.modelDbId)).length

  const save = useMutation({
    mutationFn: ({ profileId, payload }: { profileId: number; payload: RoutingTierSavePayload[]; tiers: TierDraft[] }) =>
      apiFetch<RoutingTier[]>(`/api/profiles/${profileId}/routing-tiers`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      }),
    onSuccess: (saved, { profileId, tiers: sent }) => {
      queryClient.setQueryData(['routing-tiers', profileId], saved)
      // Keep edits made while the save was running.
      setDraft(prev => (prev?.tiers === sent ? null : prev))
      setErrorState(null)
    },
    onError: (error: ApiError) => {
      if (activeProfileId != null) {
        setErrorState({ profileId: activeProfileId, message: error.message || t('tiers.saveFailed') })
      }
    },
  })

  function setExpanded(value: boolean) {
    if (activeProfileId == null) return
    setExpandedState({ profileId: activeProfileId, value })
  }

  function updateTiers(updater: (current: TierDraft[]) => TierDraft[]) {
    if (activeProfileId == null) return
    setDraft(prev => {
      const base = prev && prev.profileId === activeProfileId
        ? prev
        : { profileId: activeProfileId, tiers: loadedTiers, dirty: false }
      return { profileId: activeProfileId, tiers: updater(base.tiers), dirty: true }
    })
    setErrorState(null)
  }

  function addTier() {
    updateTiers(current => [
      ...current,
      {
        key: `new-${++nextKey.current}`,
        name: t('tiers.defaultName', { n: current.length + 1 }),
        modelDbIds: [],
      },
    ])
    setExpanded(true)
  }

  function patchTier(key: string, patch: Partial<Omit<TierDraft, 'key'>>) {
    updateTiers(current => current.map(tier => (tier.key === key ? { ...tier, ...patch } : tier)))
  }

  function moveTier(index: number, delta: number) {
    updateTiers(current => {
      const target = index + delta
      if (target < 0 || target >= current.length) return current
      const next = [...current]
      const [item] = next.splice(index, 1)
      next.splice(target, 0, item)
      return next
    })
  }

  function removeTier(key: string) {
    updateTiers(current => current.filter(tier => tier.key !== key))
  }

  // A model belongs to at most one tier: adding it here takes it out elsewhere.
  function addModel(tierKey: string, modelDbId: number) {
    updateTiers(current => current.map(tier => {
      const rest = tier.modelDbIds.filter(id => id !== modelDbId)
      return { ...tier, modelDbIds: tier.key === tierKey ? [...rest, modelDbId] : rest }
    }))
  }

  function removeModel(modelDbId: number) {
    updateTiers(current => current.map(tier => ({ ...tier, modelDbIds: tier.modelDbIds.filter(id => id !== modelDbId) })))
  }

  function handleDiscard() {
    if (activeProfileId == null) return
    setDraft(null)
    setErrorState(null)
  }

  function handleSave() {
    if (activeProfileId == null || save.isPending) return
    if (tiers.some(tier => !tier.name.trim())) {
      setErrorState({ profileId: activeProfileId, message: t('tiers.nameRequired') })
      return
    }
    const payload = buildTiersPayload(tiers, models.map(model => model.modelDbId))
    save.mutate({ profileId: activeProfileId, payload, tiers })
  }

  if (activePending || activeProfileId == null) return null

  const open = expanded ?? tiers.length > 0

  return (
    <section className="rounded-lg border bg-card">
      <button
        type="button"
        onClick={() => setExpanded(!open)}
        aria-expanded={open}
        aria-label={open ? t('common.hide') : t('common.show')}
        className={`flex w-full items-center justify-between gap-3 px-4 py-3 text-left ${open ? 'border-b' : ''}`}
      >
        <div className="flex items-center gap-2">
          <ListOrdered className="size-4 shrink-0 text-muted-foreground" />
          <div>
            <h2 className="text-sm font-medium">{t('tiers.title')}</h2>
            <p className="text-xs text-muted-foreground">{t('tiers.description')}</p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span className="rounded-md bg-muted px-2 py-0.5 text-[11px] text-muted-foreground tabular-nums">
            {t('tiers.count', { count: tiers.length })}
          </span>
          <ChevronDown className={`size-4 text-muted-foreground transition-transform ${open ? '' : '-rotate-90'}`} />
        </div>
      </button>

      {/* No tiers configured: say so and offer the one action that changes it,
          without touching anything for existing users. */}
      {!open && tiers.length === 0 && (
        <div className="flex flex-wrap items-center gap-2 px-4 pb-3">
          {tiersQuery.isPending
            ? <p className="text-xs text-muted-foreground">{t('common.loading')}</p>
            : (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2 text-xs"
                disabled={tiersQuery.isError}
                onClick={addTier}
              >
                <Plus className="size-3.5" />
                {t('tiers.add')}
              </Button>
            )}
        </div>
      )}

      {open && (
        <div className="space-y-5 p-4">
          {tiersQuery.isError && (
            <p role="alert" className="text-xs text-rose-600 dark:text-rose-400">
              {t('tiers.loadFailed')} {(tiersQuery.error as Error).message}
            </p>
          )}
          {tiersQuery.isPending && (
            <p className="text-xs text-muted-foreground">{t('common.loading')}</p>
          )}

          {tiers.map((tier, index) => (
            <div key={tier.key} className="space-y-2">
              <div className="flex items-center gap-2">
                <span className="w-4 shrink-0 text-center text-sm text-muted-foreground tabular-nums">{index + 1}</span>
                <Input
                  value={tier.name}
                  onChange={e => patchTier(tier.key, { name: e.target.value })}
                  aria-label={t('tiers.namePlaceholder')}
                  placeholder={t('tiers.namePlaceholder')}
                  className="h-7 min-w-0 max-w-56 text-sm"
                />
                <span className="flex-1" />
                <Tooltip text={t('embeddings.moveUp')}>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs text-muted-foreground"
                    aria-label={t('embeddings.moveUp')}
                    disabled={index === 0}
                    onClick={() => moveTier(index, -1)}
                  >
                    <ArrowUp className="size-3.5" />
                  </Button>
                </Tooltip>
                <Tooltip text={t('embeddings.moveDown')}>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs text-muted-foreground"
                    aria-label={t('embeddings.moveDown')}
                    disabled={index === tiers.length - 1}
                    onClick={() => moveTier(index, 1)}
                  >
                    <ArrowDown className="size-3.5" />
                  </Button>
                </Tooltip>
                <Tooltip text={t('tiers.delete')}>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs text-muted-foreground hover:text-rose-600"
                    aria-label={t('tiers.delete')}
                    onClick={() => removeTier(tier.key)}
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </Tooltip>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 sm:pl-6">
                {tier.modelDbIds.map(id => {
                  const model = modelById.get(id)
                  if (!model) return null
                  const inactive = !model.enabled ? t('keys.filterDisabled') : model.keyCount === 0 ? t('models.noKey') : ''
                  return (
                    <span
                      key={id}
                      title={model.modelId}
                      className="inline-flex h-7 max-w-full items-center gap-1.5 rounded-lg bg-muted pl-2.5 text-xs"
                    >
                      <span className={`truncate ${inactive ? 'opacity-50' : ''}`}>{model.displayName}</span>
                      <span className="shrink-0 text-muted-foreground">
                        {memberProviderLabel(model, models)}{inactive && `, ${inactive}`}
                      </span>
                      <button
                        type="button"
                        aria-label={`${t('common.remove')} ${model.displayName}`}
                        onClick={() => removeModel(id)}
                        className="flex size-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:text-foreground"
                      >
                        <X className="size-3" />
                      </button>
                    </span>
                  )
                })}
                <ModelCombobox
                  value=""
                  options={usable
                    .filter(model => !tier.modelDbIds.includes(model.modelDbId))
                    .map(model => ({
                      value: String(model.modelDbId),
                      label: model.displayName,
                      sub: [memberProviderLabel(model, models), tierNameOf.get(model.modelDbId)].filter(Boolean).join(', '),
                    }))}
                  onSelect={value => addModel(tier.key, Number(value))}
                  keepOpen
                  align="start"
                  ariaLabel={`${t('keys.addModel')}: ${tier.name}`}
                  triggerPlaceholder={t('keys.addModel')}
                  placeholder={t('models.searchPlaceholder')}
                  emptyText={t('fusion.noMatch')}
                  triggerClassName="flex h-7 items-center gap-1 rounded-lg px-2 text-xs outline-none transition-colors hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50"
                />
              </div>
            </div>
          ))}

          {tiers.length > 0 && untieredCount > 0 && (
            <p className="text-xs text-muted-foreground">{t('tiers.untieredHint', { count: untieredCount })}</p>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 px-2 text-xs"
              disabled={tiersQuery.isError}
              onClick={addTier}
            >
              <Plus className="size-3.5" />
              {t('tiers.add')}
            </Button>
            <span className="flex-1" />
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-xs"
              disabled={!dirty || save.isPending}
              onClick={handleDiscard}
            >
              {t('common.discard')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="h-7 px-2 text-xs"
              disabled={!dirty || save.isPending}
              onClick={handleSave}
            >
              {save.isPending ? t('common.saving') : t('common.save')}
            </Button>
          </div>
          {saveError && (
            <p role="alert" className="text-xs text-rose-600 dark:text-rose-400">{saveError}</p>
          )}
        </div>
      )}
    </section>
  )
}
