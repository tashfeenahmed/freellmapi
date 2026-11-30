import type { ModelGroupRow } from '@/lib/routing'
import type { SortValueFn } from '@/lib/table-sort'

// The Models table can be sorted by its "On" column (#2162) so enabled models
// group together without touching the fallback priority: the sort is a view
// over the chain, ranks keep their chain position, and Array.prototype.sort is
// stable, so each half stays in priority order. A group counts as on when any
// member is on, matching the group switch. Enabled sorts as 0 so the first
// click (ascending) brings enabled models to the top.
export type ModelSortColumn = 'on'
export const MODEL_SORT_COLUMNS = ['on'] as const satisfies readonly ModelSortColumn[]
export const modelSortValue: SortValueFn<ModelGroupRow, ModelSortColumn> = (group) =>
  group.members.some(m => m.enabled) ? 0 : 1
