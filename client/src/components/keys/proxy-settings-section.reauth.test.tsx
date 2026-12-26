// @vitest-environment jsdom
//
// A new proxy URL needs the password again (the server answers 403). The form
// then asks for it in a dialog and repeats the same save with the password.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { ProxySettingsSection } from './proxy-settings-section'

const apiFetchMock = vi.fn()
vi.mock('@/lib/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

let root: Root
let container: HTMLDivElement
let puts: { body: unknown; password: string | undefined }[]

const settings = {
  proxyUrl: '',
  storedProxyUrl: '',
  proxySource: 'none',
  proxyMode: 'forward',
  fetchRelayTokenConfigured: false,
  enabled: true,
  bypassPlatforms: [],
  active: false,
}

function reauthError(): Error {
  const err = new Error('Password verification required to change the proxy') as Error & { status: number; code: string }
  err.status = 403
  err.code = 'authentication_error'
  return err
}

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  puts = []
  apiFetchMock.mockReset()
  apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/status') return { authSource: 'local', hasLocalPassword: true }
    if (url === '/api/settings/proxy' && init?.method === 'PUT') {
      const password = (init.headers as Record<string, string> | undefined)?.['x-reauth-password']
      const body = JSON.parse(String(init.body))
      puts.push({ body, password })
      if (password !== 'password123') throw reauthError()
      return { ...settings, proxyUrl: body.proxyUrl, storedProxyUrl: body.proxyUrl, proxySource: 'dashboard' }
    }
    if (url === '/api/settings/proxy') return settings
    return []
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <I18nProvider initialLocale="en"><MemoryRouter><ProxySettingsSection /></MemoryRouter></I18nProvider>
      </QueryClientProvider>,
    )
  })
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  document.body.innerHTML = ''
})

async function flush() {
  for (let i = 0; i < 6; i++) {
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
  }
}

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  act(() => {
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('ProxySettingsSection password re-check', () => {
  it('asks for the password and repeats the save with it', async () => {
    await flush()
    type(container.querySelector<HTMLInputElement>('input.font-mono')!, 'socks5://127.0.0.1:1080')
    const save = [...container.querySelectorAll('button')].find(b => b.textContent === 'Save')!
    await act(async () => { save.click() })
    await flush()

    expect(puts).toHaveLength(1)
    expect(puts[0].password).toBeUndefined()
    expect(document.body.textContent).toContain('Enter your password to change the proxy')
    // The 403 is the dialog's job, not an error line under the form.
    expect(container.textContent).not.toContain('Password verification required')

    type(document.querySelector<HTMLInputElement>('#reauth-password')!, 'password123')
    const confirm = [...document.querySelectorAll('button')].find(b => b.textContent === 'Confirm')!
    await act(async () => { confirm.click() })
    await flush()

    expect(puts).toHaveLength(2)
    expect(puts[1]).toEqual({ body: { proxyUrl: 'socks5://127.0.0.1:1080' }, password: 'password123' })
    expect(document.querySelector('#reauth-password')).toBeNull()
  })

  it('keeps the dialog open on a wrong password', async () => {
    await flush()
    type(container.querySelector<HTMLInputElement>('input.font-mono')!, 'socks5://127.0.0.1:1080')
    const save = [...container.querySelectorAll('button')].find(b => b.textContent === 'Save')!
    await act(async () => { save.click() })
    await flush()

    type(document.querySelector<HTMLInputElement>('#reauth-password')!, 'wrong')
    const confirm = [...document.querySelectorAll('button')].find(b => b.textContent === 'Confirm')!
    await act(async () => { confirm.click() })
    await flush()

    expect(puts).toHaveLength(2)
    expect(document.querySelector('#reauth-password')).not.toBeNull()
    expect(document.body.textContent).toContain('Password verification required')
  })
})
