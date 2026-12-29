// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nProvider } from '@/i18n'
import type { RoutingData } from '@/lib/routing'
import { KeyConcurrencyOverrides } from './key-concurrency-overrides'

let root: Root
let container: HTMLDivElement

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})
beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function show(overrides: Record<string, number>, saving?: Record<string, number | null>) {
  const onSave = vi.fn()
  act(() => root.render(
    <I18nProvider initialLocale="en">
      <KeyConcurrencyOverrides
        routing={{ maxConcurrencyPerKeyOverrides: overrides } as unknown as RoutingData}
        platforms={['groq', 'cerebras', 'nvidia']}
        saving={saving}
        disabled={false}
        onSave={onSave}
      />
    </I18nProvider>,
  ))
  return onSave
}
const selects = () => [...container.querySelectorAll('select')]
const values = (select: HTMLSelectElement) => [...select.options].map(o => o.value)
function choose(select: HTMLSelectElement, value: string) {
  act(() => {
    select.value = value
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

describe('KeyConcurrencyOverrides (#2401)', () => {
  it('shows only the picker until a provider has its own limit', () => {
    show({})
    expect(selects()).toHaveLength(1)
    expect(values(selects()[0])).toEqual(['', 'cerebras', 'groq', 'nvidia'])
  })

  it('adds a provider at one request at a time', () => {
    const onSave = show({})
    choose(selects()[0], 'groq')
    expect(onSave).toHaveBeenCalledWith({ groq: 1 })
  })

  it('keeps a value saved elsewhere, and Default removes the limit', () => {
    const onSave = show({ groq: 7 })
    expect(selects()[0].value).toBe('7')
    expect(values(selects()[1])).not.toContain('groq')
    choose(selects()[0], '')
    expect(onSave).toHaveBeenCalledWith({ groq: null })
  })

  it('shows a change while it is being saved', () => {
    show({ groq: 1 }, { groq: null, nvidia: 1 })
    expect(selects()).toHaveLength(2)
    expect(values(selects()[1])).toEqual(['', 'cerebras', 'groq'])
  })
})
