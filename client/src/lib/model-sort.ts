import type { ModelGroupRow } from '@/lib/routing'
import { useMemo, useState } from 'react'
import { nextSort, sortRows, type SortState, type SortValueFn } from '@/lib/table-sort'

// The Models table can be sorted by its "On" column (#2162) so enabled models
// group together without touching the fallback priority: the sort is a view
// over the chain, ranks keep their chain position, and Array.prototype.sort is
// stable, so each half stays in priority order. A group counts as on when any
// member is on, matching the group switch. Enabled sorts as 0 so the first
// click (ascending) brings enabled models to the top.
export type ModelSortColumn = 'on'
export const modelSortValue: SortValueFn<ModelGroupRow, ModelSortColumn> = (group) =>
  group.members.some(m => m.enabled) ? 0 : 1

// The order is taken when the header is clicked and then held: switching a
// model on or off while sorted must not make its row jump away from under the
// pointer. Rows the snapshot has not seen (added later) use their live state.
export type OnSnapshot = ReadonlyMap<string, number>
export const snapshotOnValues = (groups: readonly ModelGroupRow[]): OnSnapshot =>
  new Map(groups.map(g => [g.key, modelSortValue(g, 'on') as number]))
export const heldSortValue = (snapshot: OnSnapshot): SortValueFn<ModelGroupRow, ModelSortColumn> =>
  (group, col) => snapshot.get(group.key) ?? modelSortValue(group, col)

// Sort state for the Models table. Not remembered across reloads: a sorted
// table has drag-to-reorder off, and coming back to that with no visible
// reason is confusing.
export function useModelOnSort(allGroups: readonly ModelGroupRow[], visibleGroups: ModelGroupRow[]) {
  const [state, setState] = useState<{ sort: SortState<ModelSortColumn>; held: OnSnapshot }>({ sort: null, held: new Map() })
  const toggle = (col: ModelSortColumn) =>
    setState(current => ({ sort: nextSort(current.sort, col), held: snapshotOnValues(allGroups) }))
  const sorted = useMemo(
    () => sortRows(visibleGroups, state.sort, heldSortValue(state.held)),
    [visibleGroups, state],
  )
  return { sort: state.sort, toggle, sorted }
}
