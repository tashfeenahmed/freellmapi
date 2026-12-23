import { useMemo, useRef, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { ArrowDown, ArrowUp, ChevronDown, ListOrdered, Plus, Trash2 } from 'lucide-react'
import { useI18n } from '@/i18n'
import { apiFetch, type ApiError } from '@/lib/api'
import type { FallbackEntry } from '@/lib/routing'
import {
  buildTiersPayload,
  tierToDraft,
  type RoutingTier,
  type RoutingTierSavePayload,
  type TierDraft,
} from '@/lib/routing-tiers'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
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

  // Same key as FallbackPage's chain query: the enabled rows are the chain
  // models that can be assigned to a tier.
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

  const chainModels = useMemo(
    () => (Array.isArray(entries) ? entries : [])
      .filter(entry => entry.enabled)
      .slice()
      .sort((a, b) => a.priority - b.priority || a.modelDbId - b.modelDbId),
    [entries],
  )

  const untiered = useMemo(() => {
    const assigned = new Set(tiers.flatMap(tier => tier.modelDbIds))
    return chainModels.filter(model => !assigned.has(model.modelDbId))
  }, [tiers, chainModels])

  const save = useMutation({
    mutationFn: ({ profileId, payload }: { profileId: number; payload: RoutingTierSavePayload[] }) =>
      apiFetch<RoutingTier[]>(`/api/profiles/${profileId}/routing-tiers`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      }),
    onSuccess: (saved, variables) => {
      const idsByRank = new Map(variables.payload.map(item => [item.rank, item.modelDbIds]))
      setDraft({
        profileId: variables.profileId,
        dirty: false,
        tiers: (Array.isArray(saved) ? saved : []).map(tier => tierToDraft(
          { ...tier, modelDbIds: idsByRank.get(tier.rank) ?? [] },
          `tier-${tier.id}`,
        )),
      })
      setErrorState(null)
      queryClient.invalidateQueries({ queryKey: ['routing-tiers', variables.profileId] })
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

  // A model belongs to at most one tier: checking it here unchecks it elsewhere.
  function toggleModel(tierKey: string, modelDbId: number, checked: boolean) {
    updateTiers(current => current.map(tier => {
      if (tier.key === tierKey) {
        return {
          ...tier,
          modelDbIds: checked
            ? [...tier.modelDbIds.filter(id => id !== modelDbId), modelDbId]
            : tier.modelDbIds.filter(id => id !== modelDbId),
        }
      }
      if (checked) {
        return { ...tier, modelDbIds: tier.modelDbIds.filter(id => id !== modelDbId) }
      }
      return tier
    }))
  }

  function handleDiscard() {
    if (activeProfileId == null) return
    setDraft({ profileId: activeProfileId, tiers: loadedTiers, dirty: false })
    setErrorState(null)
  }

  function handleSave() {
    if (activeProfileId == null || save.isPending) return
    if (tiers.some(tier => !tier.name.trim())) {
      setErrorState({ profileId: activeProfileId, message: t('tiers.nameRequired') })
      return
    }
    const payload = buildTiersPayload(tiers, chainModels.map(model => model.modelDbId))
    save.mutate({ profileId: activeProfileId, payload })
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
        className={`flex w-full flex-wrap items-center justify-between gap-2 px-4 py-3 text-left ${open ? 'border-b' : ''}`}
      >
        <div className="flex items-center gap-2">
          <ListOrdered className="size-4 text-muted-foreground" />
          <div>
            <h2 className="text-sm font-medium">{t('tiers.title')}</h2>
            <p className="text-xs text-muted-foreground">{t('tiers.description')}</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground tabular-nums">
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
              <>
                <p className="text-xs text-muted-foreground">{t('tiers.none')}</p>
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
              </>
            )}
        </div>
      )}

      {open && (
        <div className="space-y-3 p-4">
          {tiersQuery.isError && (
            <p role="alert" className="text-xs text-rose-600 dark:text-rose-400">
              {t('tiers.loadFailed')} {(tiersQuery.error as Error).message}
            </p>
          )}
          {tiersQuery.isPending && (
            <p className="text-xs text-muted-foreground">{t('common.loading')}</p>
          )}
          {!tiersQuery.isPending && tiers.length === 0 && (
            <p className="text-xs text-muted-foreground">{t('tiers.none')}</p>
          )}

          {tiers.map((tier, index) => (
            <div key={tier.key} className="space-y-2 rounded-xl border p-3">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="secondary" className="tabular-nums">{index + 1}</Badge>
                <Input
                  value={tier.name}
                  onChange={e => patchTier(tier.key, { name: e.target.value })}
                  aria-label={t('tiers.namePlaceholder')}
                  placeholder={t('tiers.namePlaceholder')}
                  className="h-7 max-w-56 text-sm"
                />
                <span className="flex-1" />
                <Tooltip text={t('tiers.moveUp')}>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs text-muted-foreground"
                    aria-label={t('tiers.moveUp')}
                    disabled={index === 0}
                    onClick={() => moveTier(index, -1)}
                  >
                    <ArrowUp className="size-3.5" />
                  </Button>
                </Tooltip>
                <Tooltip text={t('tiers.moveDown')}>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs text-muted-foreground"
                    aria-label={t('tiers.moveDown')}
                    disabled={index === tiers.length - 1}
                    onClick={() => moveTier(index, 1)}
                  >
                    <ArrowDown className="size-3.5" />
                  </Button>
                </Tooltip>
                <Tooltip text={t('tiers.deleteHint')}>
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

              <div className="space-y-1">
                <span className="text-xs text-muted-foreground">
                  {t('tiers.modelsLabel', { count: tier.modelDbIds.length })}
                </span>
                {chainModels.length === 0 ? (
                  <p className="text-xs text-muted-foreground">{t('tiers.noModels')}</p>
                ) : (
                  <div className="grid max-h-40 gap-1 overflow-y-auto rounded-md border p-2 sm:grid-cols-2">
                    {chainModels.map(model => (
                      <label key={model.modelDbId} className="flex items-center gap-1.5 text-xs">
                        <input
                          type="checkbox"
                          checked={tier.modelDbIds.includes(model.modelDbId)}
                          onChange={e => toggleModel(tier.key, model.modelDbId, e.target.checked)}
                          className="size-3.5 accent-foreground"
                        />
                        <span className="truncate" title={`${model.platform}:${model.modelId}`}>
                          {model.displayName}
                        </span>
                      </label>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ))}

          <div className="space-y-1 rounded-xl border border-dashed px-3 py-2">
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium">{t('tiers.untieredTitle')}</span>
              <Badge variant="outline" className="tabular-nums">{untiered.length}</Badge>
            </div>
            <p className="text-[11px] text-muted-foreground">{t('tiers.untieredHint')}</p>
            {untiered.length === 0 ? (
              <p className="text-xs text-muted-foreground">{t('tiers.untieredNone')}</p>
            ) : (
              <div className="flex flex-wrap gap-1.5 pt-1">
                {untiered.map(model => (
                  <Badge key={model.modelDbId} variant="secondary" className="font-normal">
                    {model.displayName}
                  </Badge>
                ))}
              </div>
            )}
          </div>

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
