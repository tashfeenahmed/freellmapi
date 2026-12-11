// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { I18nProvider } from '@/i18n'
import { apiFetch } from '@/lib/api'
import { HandoffButton } from './HandoffButton'

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn(), getToken: () => null }))

let root: Root
let container: HTMLDivElement
let status = { enabled: true, local: true, gitAvailable: true }

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  status = { enabled: true, local: true, gitAvailable: true }
  vi.mocked(apiFetch).mockReset().mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === '/api/agent/status') return status
    if (path === '/api/agent/projects') return []
    if (path === '/api/agent/sessions' && init?.method === 'POST') return { id: 'new-1' }
    throw new Error(`unexpected ${init?.method ?? 'GET'} ${path}`)
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

async function flush() {
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)) })
}

function Where() {
  const location = useLocation()
  return <p data-where>{location.pathname + location.search}</p>
}

const messages = [
  { role: 'user' as const, content: 'How should the limiter be split?' },
  { role: 'assistant' as const, content: 'By provider, then by key.' },
]

async function mount(list = messages) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  act(() => root.render(
    <QueryClientProvider client={client}>
      <I18nProvider initialLocale="en">
        <MemoryRouter initialEntries={['/playground']}>
          <Routes>
            <Route path="/playground" element={<HandoffButton messages={list} title="Limiter split" />} />
            <Route path="/agents/workbench" element={<Where />} />
          </Routes>
        </MemoryRouter>
      </I18nProvider>
    </QueryClientProvider>,
  ))
  await flush()
}

const button = (text: string) => [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === text)

describe('HandoffButton', () => {
  it('hands the conversation to a new session in the chosen repository and opens it', async () => {
    await mount()
    act(() => button('Continue in Workbench')!.click())
    expect(document.body.textContent).toContain('this conversation (2 messages)')
    expect(document.querySelector<HTMLInputElement>('#workbench-session-title')!.value).toBe('Limiter split')

    const repo = document.querySelector<HTMLInputElement>('#workbench-repo-path')!
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(repo, 'D:/code/repo')
      repo.dispatchEvent(new Event('input', { bubbles: true }))
    })
    act(() => { document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    await flush()

    const post = vi.mocked(apiFetch).mock.calls.find(([path, init]) => path === '/api/agent/sessions' && init?.method === 'POST')!
    expect(JSON.parse(post[1]!.body as string)).toEqual({ repoPath: 'D:/code/repo', seed: messages, title: 'Limiter split' })
    expect(container.querySelector('[data-where]')!.textContent).toBe('/agents/workbench?session=new-1')
  })

  it('is hidden when the workbench cannot run here or there is nothing to hand over', async () => {
    status = { enabled: false, local: true, gitAvailable: true }
    await mount()
    expect(button('Continue in Workbench')).toBeUndefined()

    act(() => root.unmount())
    root = createRoot(container)
    status = { enabled: true, local: true, gitAvailable: true }
    await mount([])
    expect(button('Continue in Workbench')).toBeUndefined()
  })
})
