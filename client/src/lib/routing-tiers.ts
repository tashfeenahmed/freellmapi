// Types and pure helpers for the priority tiers editor (#2557).
// Kept out of the component file so fast-refresh sees only components there.

export interface RoutingTier {
  id: number
  profileId: number
  name: string
  rank: number
  modelDbIds?: number[]
}

export interface RoutingTierSavePayload {
  name: string
  rank: number
  modelDbIds: number[]
}

export interface TierDraft {
  key: string
  name: string
  modelDbIds: number[]
}

export function tierToDraft(tier: RoutingTier, key: string): TierDraft {
  return {
    key,
    name: tier.name,
    modelDbIds: Array.isArray(tier.modelDbIds) ? [...tier.modelDbIds] : [],
  }
}

// The PUT body: ranks are the displayed order (1..N) and each tier's model ids
// follow the chain's own order. The server rejects duplicate ranks.
export function buildTiersPayload(
  tiers: Array<Pick<TierDraft, 'name' | 'modelDbIds'>>,
  chainModelIds: number[],
): RoutingTierSavePayload[] {
  const order = new Map(chainModelIds.map((id, index) => [id, index]))
  const rankOf = (id: number) => order.get(id) ?? Number.MAX_SAFE_INTEGER
  return tiers.map((tier, index) => ({
    name: tier.name.trim(),
    rank: index + 1,
    modelDbIds: [...new Set(tier.modelDbIds)].sort((a, b) => rankOf(a) - rankOf(b) || a - b),
  }))
}
