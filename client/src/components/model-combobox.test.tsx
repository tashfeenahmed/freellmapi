// @vitest-environment jsdom
// #2388: the model picker follows the combobox pattern. Focus stays in the
// search box (role combobox), the list is a listbox of options, and the arrow
// keys move aria-activedescendant instead of focus.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nProvider } from '@/i18n'
import { ModelCombobox } from './model-combobox'

let root: Root
let container: HTMLDivElement

beforeAll(() => { (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true })
beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  document.body.innerHTML = ''
})

async function flush() {
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)) })
}

describe('ModelCombobox', () => {
  it('exposes a combobox that drives a listbox of options', async () => {
    const onSelect = vi.fn()
    act(() => root.render(
      <I18nProvider initialLocale="en">
        <ModelCombobox
          value="b"
          options={[{ value: 'a', label: 'Llama 3.3 70B' }, { value: 'b', label: 'GPT OSS 120B' }, { value: 'c', label: 'Qwen 3 32B' }]}
          onSelect={onSelect}
          ariaLabel="Model"
          placeholder="Search models"
          emptyText="No models"
        />
      </I18nProvider>,
    ))
    act(() => document.querySelector<HTMLButtonElement>('button[aria-label="Model"]')!.click())
    await flush()

    const input = document.querySelector<HTMLInputElement>('input[role="combobox"]')!
    expect(input).not.toBeNull()
    const list = document.getElementById(input.getAttribute('aria-controls')!)!
    expect(list.getAttribute('role')).toBe('listbox')
    const options = [...list.querySelectorAll('[role="option"]')]
    expect(options).toHaveLength(3)
    expect(options.map(o => o.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false'])
    options.forEach(o => expect(o.getAttribute('tabindex')).toBe('-1'))
    expect(input.getAttribute('aria-activedescendant')).toBe(options[0].id)

    act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })) })
    expect(input.getAttribute('aria-activedescendant')).toBe(options[1].id)
    act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })) })
    act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    expect(onSelect).toHaveBeenCalledWith('c')
  })
})
