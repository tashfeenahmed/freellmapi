// @vitest-environment jsdom
//
// Sort the Models table by its On column (#2162): enabled groups move to the
// top as a view-only sort, each half keeps its fallback-priority order, and the
// header exposes the state through aria-sort. The plain header (model detail
// page) stays non-interactive.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'

// The i18n provider reads storage at mount; this jsdom build has none.
if (!globalThis.localStorage) {
  const store = new Map<string, string>()
  // @ts-expect-error minimal shim
  globalThis.localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  }
}

import { I18nProvider } from '@/i18n'
import { ModelTableHead } from './model-table'
import { heldSortValue, modelSortValue, snapshotOnValues } from '@/lib/model-sort'
import { nextSort, sortRows } from '@/lib/table-sort'
import type { ModelGroupRow } from '@/lib/routing'

type GroupMember = ModelGroupRow['members'][number]

function group(key: string, enabled: boolean[]): ModelGroupRow {
  const members = enabled.map((on, i) => ({ modelDbId: i, enabled: on }) as unknown as GroupMember)
  return { key, label: key, members }
}

describe('sorting models by the On column (#2162)', () => {
  // Chain order a..e; b and d are off, c is a group with one member on.
  const chain = [
    group('a', [true]),
    group('b', [false]),
    group('c', [false, true]),
    group('d', [false, false]),
    group('e', [true]),
  ]

  it('a group counts as on when any member is on', () => {
    expect(chain.map(g => modelSortValue(g, 'on'))).toEqual([0, 1, 0, 1, 0])
  })

  it('first click lists enabled models first and keeps priority order inside each half', () => {
    const sort = nextSort(null, 'on')
    expect(sort).toEqual({ column: 'on', direction: 'asc' })
    expect(sortRows(chain, sort, modelSortValue).map(g => g.key)).toEqual(['a', 'c', 'e', 'b', 'd'])
  })

  it('second click lists disabled models first, third click restores chain order', () => {
    const desc = nextSort(nextSort(null, 'on'), 'on')
    expect(sortRows(chain, desc, modelSortValue).map(g => g.key)).toEqual(['b', 'd', 'a', 'c', 'e'])
    expect(nextSort(desc, 'on')).toBeNull()
    expect(sortRows(chain, null, modelSortValue).map(g => g.key)).toEqual(['a', 'b', 'c', 'd', 'e'])
  })

  it('does not mutate the chain it sorts', () => {
    const copy = chain.slice()
    sortRows(chain, { column: 'on', direction: 'asc' }, modelSortValue)
    expect(chain).toEqual(copy)
  })
})

describe('held order while sorted (#2162)', () => {
  it('keeps a row in place when it is switched off, until the header is clicked again', () => {
    const chain = [group('a', [true]), group('b', [false]), group('c', [true])]
    const held = snapshotOnValues(chain)
    // The user switches "a" off while "enabled first" is showing.
    const after = [group('a', [false]), chain[1], chain[2]]
    const sort = { column: 'on', direction: 'asc' } as const
    expect(sortRows(after, sort, heldSortValue(held)).map(g => g.key)).toEqual(['a', 'c', 'b'])
    // The next header click takes a new snapshot.
    expect(sortRows(after, sort, heldSortValue(snapshotOnValues(after))).map(g => g.key)).toEqual(['c', 'a', 'b'])
  })

  it('uses the live state for a row the snapshot has not seen', () => {
    const held = snapshotOnValues([group('a', [false])])
    const rows = [group('a', [false]), group('new', [true])]
    expect(sortRows(rows, { column: 'on', direction: 'asc' }, heldSortValue(held)).map(g => g.key)).toEqual(['new', 'a'])
  })
})

describe('ModelTableHead On header', () => {
  let root: Root
  let container: HTMLDivElement
  beforeEach(() => { container = document.createElement('div'); document.body.appendChild(container) })
  afterEach(() => { act(() => root.unmount()); container.remove() })

  function render(head: ReactElement) {
    root = createRoot(container)
    act(() => { root.render(<I18nProvider><table>{head}</table></I18nProvider>) })
  }
  const onHeader = () => container.querySelector('th:last-child') as HTMLTableCellElement

  it('is a plain, non-sortable header when no sort handler is passed', () => {
    render(<ModelTableHead />)
    expect(onHeader().querySelector('button')).toBeNull()
    expect(onHeader().getAttribute('aria-sort')).toBeNull()
  })

  it('is a sort button that reports its state and calls the handler', () => {
    const onToggle = vi.fn()
    render(<ModelTableHead sort={null} onToggleSort={onToggle} />)
    expect(onHeader().getAttribute('aria-sort')).toBe('none')
    act(() => { onHeader().querySelector('button')!.click() })
    expect(onToggle).toHaveBeenCalledWith('on')
  })

  it('marks the header ascending while enabled models are listed first', () => {
    render(<ModelTableHead sort={{ column: 'on', direction: 'asc' }} onToggleSort={() => {}} />)
    expect(onHeader().getAttribute('aria-sort')).toBe('ascending')
  })
})
