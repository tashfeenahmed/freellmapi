// @vitest-environment jsdom
// A custom decision endpoint speaks one of two wire formats (#2148): the
// original POST <base URL>/decide, or System One at POST <base URL>/systemone
// (llama.cpp, Ollama, LM Studio). The form offers the choice only for the
// Decision type, defaults to /decide, and always sends what it shows.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { apiFetch } from '@/lib/api'
import { CustomProviderSection } from './custom-provider-section'

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }))
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))
// A native <select> stands in for the Base UI listbox so the test can pick.
vi.mock('@/components/ui/select', () => ({
  Select: ({ value, onValueChange, children }: { value: string; onValueChange: (v: string) => void; children: ReactNode }) => (
    <select data-testid="select" value={value} onChange={e => onValueChange(e.target.value)}>{children}</select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children: ReactNode }) => <option value={value}>{children}</option>,
}))

let root: Root
let container: HTMLDivElement

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})
beforeEach(() => {
  vi.mocked(apiFetch).mockReset().mockImplementation(async (path: string) =>
    (path === '/api/keys' ? [] : {}))
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  act(() => root.render(<QueryClientProvider client={client}><I18nProvider initialLocale="en"><CustomProviderSection /></I18nProvider></QueryClientProvider>))
})
afterEach(() => { act(() => root.unmount()); container.remove() })

function setValue(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  act(() => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
  })
}

function selectWithOption(option: string): HTMLSelectElement | undefined {
  return [...container.querySelectorAll<HTMLSelectElement>('select')]
    .find(s => s.querySelector(`option[value="${option}"]`))
}

async function addDecision(format?: string) {
  setValue(selectWithOption('decision')!, 'decision')
  setValue(container.querySelector<HTMLInputElement>('input[placeholder="http://127.0.0.1:11434/v1"]')!, 'http://localhost:1234/v1')
  setValue(container.querySelector<HTMLTextAreaElement>('textarea')!, 'laya')
  if (format !== undefined) setValue(selectWithOption('systemone')!, format)
  await act(async () => { container.querySelector('form')!.requestSubmit() })
  const posts = vi.mocked(apiFetch).mock.calls.filter(([path]) => path === '/api/media/custom')
  expect(posts.length).toBeGreaterThan(0)
  return JSON.parse(String(posts[posts.length - 1]![1]!.body)) as Record<string, unknown>
}

describe('custom decision format', () => {
  it('shows the format control only for decision endpoints', () => {
    expect(selectWithOption('systemone')).toBeUndefined()
    for (const type of ['embedding', 'image', 'audio', 'transcription', 'search']) {
      setValue(selectWithOption(type)!, type)
      expect(selectWithOption('systemone'), type).toBeUndefined()
    }
    setValue(selectWithOption('decision')!, 'decision')
    const format = selectWithOption('systemone')!
    expect(format.value).toBe('decide')
    expect([...format.options].map(o => o.textContent)).toEqual(['/decide', 'System One'])
    expect(container.textContent).toContain('Format')
  })

  it('defaults to /decide, today\'s behaviour, and says so in the hint', async () => {
    setValue(selectWithOption('decision')!, 'decision')
    expect(container.querySelector('[data-testid="custom-contract-hint"]')!.textContent).toContain('/decide')
    const body = await addDecision()
    expect(body).toMatchObject({ baseUrl: 'http://localhost:1234/v1', model: 'laya', modality: 'decision', decisionFormat: 'decide' })
  })

  it('sends System One when picked, with the matching hint', async () => {
    setValue(selectWithOption('decision')!, 'decision')
    setValue(selectWithOption('systemone')!, 'systemone')
    expect(container.querySelector('[data-testid="custom-contract-hint"]')!.textContent).toContain('/systemone')
    expect((await addDecision('systemone')).decisionFormat).toBe('systemone')
  })

  it('sends no decision format for other media types', async () => {
    setValue(selectWithOption('image')!, 'image')
    setValue(container.querySelector<HTMLInputElement>('input[placeholder="http://127.0.0.1:11434/v1"]')!, 'http://localhost:1234/v1')
    setValue(container.querySelector<HTMLTextAreaElement>('textarea')!, 'gpt-image-1')
    await act(async () => { container.querySelector('form')!.requestSubmit() })
    const post = vi.mocked(apiFetch).mock.calls.find(([path]) => path === '/api/media/custom')!
    expect(JSON.parse(String(post[1]!.body))).not.toHaveProperty('decisionFormat')
  })
})
