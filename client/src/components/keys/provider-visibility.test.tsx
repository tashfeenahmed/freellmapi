// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { AddKeyForm } from './add-key-form'
import { AddModelDialog } from './add-model-dialog'
import { LISTED_PLATFORMS, PLATFORMS } from './shared'

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn(async () => []) }))
vi.mock('@/components/model-combobox', () => ({
  ModelCombobox: ({ options, ariaLabel }: { options: { value: string; label: string }[]; ariaLabel: string }) => (
    <select aria-label={ariaLabel}>{options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select>
  ),
}))
vi.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogPopup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  DialogClose: ({ children }: { children: ReactNode }) => <button>{children}</button>,
}))

let root: Root, container: HTMLDivElement, client: QueryClient
beforeEach(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); client.clear(); container.remove() })
async function mount(component: ReactNode) {
  await act(async () => root.render(<MemoryRouter><QueryClientProvider client={client}>
    <I18nProvider initialLocale="en">{component}</I18nProvider>
  </QueryClientProvider></MemoryRouter>))
}

it.each(['aclide', 'waterfall', 'ainative', 'aion', 'sail', 'experiential', 'iteracompute', 'speka', 'inferbase'])('keeps %s metadata for saved keys but excludes it from all shared new-provider choices', platform => {
  expect(PLATFORMS.find(p => p.value === platform)).toMatchObject({ hidden: true, label: expect.any(String), url: expect.any(String) })
  expect(LISTED_PLATFORMS.some(p => p.value === platform)).toBe(false)
  expect(LISTED_PLATFORMS.some(p => p.value === 'clod')).toBe(true)
})

it('shows the free tier card requirement for saved Aion Labs keys (#2702)', () => {
  expect(PLATFORMS.find(p => p.value === 'aion')?.label).toMatch(/card verification/i)
})

it('does not advertise a free tier for AINative (#2019)', () => {
  expect(PLATFORMS.find(p => p.value === 'ainative')?.label).toMatch(/paid/i)
  expect(PLATFORMS.find(p => p.value === 'ainative')?.label).not.toMatch(/free/i)
})

it.each(['iteracompute', 'speka', 'qianfan'])('does not promise free use for %s (#2617, #2619, #2620)', platform => {
  expect(PLATFORMS.find(p => p.value === platform)?.label).not.toMatch(/free (tokens|ernie|models)|monthly/i)
})

it('omits unlisted providers from the add-key provider picker', async () => {
  await mount(<AddKeyForm onSuccess={() => {}} />)
  const options = [...container.querySelectorAll('option')].map(option => option.value)
  expect(options).toContain('groq')
  expect(options).toContain('rime')
  expect(options).toContain('freetts')
  expect(options).toContain('replicavox')
  expect(options).toContain('zro')
  expect(options).toContain('typecast')
  expect(options).toContain('cartesia')
  expect(options).toContain('silvr')
  expect(PLATFORMS.find(p => p.value === 'typecast')?.label).toMatch(/non-commercial, attribution required/i)
  expect(PLATFORMS.find(p => p.value === 'cartesia')?.label).toMatch(/non-commercial/i)
  expect(PLATFORMS.find(p => p.value === 'zro')).toMatchObject({
    label: 'Zro / MoonMath.ai (shared daily free usage)', url: 'https://zro.moonmath.ai/api-keys',
  })
  expect(PLATFORMS.find(p => p.value === 'freetts')?.label).toMatch(/personal use only.*watermarked/i)
  expect(options).not.toContain('waterfall')
  expect(options).not.toContain('aclide')
  expect(options).not.toContain('ainative')
  expect(options).not.toContain('aion')
  expect(options).not.toContain('sail')
  expect(options).not.toContain('experiential')
  expect(options).not.toContain('iteracompute')
  expect(options).not.toContain('speka')
  expect(options).not.toContain('inferbase')
  expect(options).toContain('beatapi')
  expect(PLATFORMS.find(p => p.value === 'beatapi')?.label).toMatch(/free JEV models retired/i)
})

it('offers Varosity without promising a recurring daily credit', async () => {
  await mount(<AddKeyForm onSuccess={() => {}} />)
  const option = container.querySelector('option[value="varosity"]')
  expect(option).not.toBeNull()
  expect(option?.textContent).toContain('Varosity')
  expect(option?.textContent).not.toMatch(/daily/i)
})

it('omits unlisted providers from the add-model provider picker', async () => {
  await mount(<AddModelDialog open onOpenChange={() => {}} />)
  const options = [...container.querySelectorAll('#provider-platform-select option')].map(option => (option as HTMLOptionElement).value)
  expect(options).toContain('groq')
  expect(options).not.toContain('waterfall')
  expect(options).not.toContain('aclide')
  expect(options).not.toContain('ainative')
  expect(options).not.toContain('aion')
  expect(options).not.toContain('sail')
  expect(options).not.toContain('experiential')
  expect(options).not.toContain('iteracompute')
  expect(options).not.toContain('speka')
  expect(options).not.toContain('inferbase')
})
