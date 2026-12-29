// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/i18n'
import { ThemeContext } from '@/theme-context'
import { apiFetch } from '@/lib/api'
import { SettingsDialog } from './settings-dialog'

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn(), getToken: () => null }))

const here = path.dirname(fileURLToPath(import.meta.url))
const source = readFileSync(path.join(here, 'settings-dialog.tsx'), 'utf8')
const en = JSON.parse(readFileSync(path.join(here, '../i18n/locales/en.json'), 'utf8')) as unknown

function lookup(key: string): unknown {
  return key.split('.').reduce<unknown>(
    (value, part) => (value && typeof value === 'object' ? (value as Record<string, unknown>)[part] : undefined),
    en,
  )
}

describe('settings dialog i18n', () => {
  it('resolves every literal t() key against en.json', () => {
    const keys = [...source.matchAll(/\bt\('([^']+)'\)/g)].map(match => match[1])
    expect(keys.length).toBeGreaterThan(20)
    for (const key of keys) {
      expect(typeof lookup(key), `missing translation for ${key}`).toBe('string')
    }
  })

  it('has a label and a tooltip for every compression engine listed in the dialog', () => {
    // Engine ids must stay in sync with server/src/services/compression/engines.
    const ids = [...source.matchAll(/\{ id: '([^']+)', tKey: '([^']+)', lossless:/g)]
    expect(ids.map(match => match[1])).toEqual([
      'dedup',
      'lite',
      'read-lifecycle',
      'toolfilter',
      'jsoncompact',
      'relevance',
      'aging',
      'hard-budget',
    ])
    for (const [, , tKey] of ids) {
      expect(typeof lookup(`settings.${tKey}`), `missing settings.${tKey}`).toBe('string')
      expect(typeof lookup(`settings.${tKey}Help`), `missing settings.${tKey}Help`).toBe('string')
    }
  })

  it('wires the keep-partial-answers switch to its server setting (#2370)', () => {
    expect(source).toContain("t('settings.keepPartialAnswers')")
    expect(source).toContain("t('settings.keepPartialAnswersHelp')")
    expect(source.match(/'\/api\/settings\/graceful-midstream-close'/g)).toHaveLength(2)
    expect(String(lookup('settings.keepPartialAnswersHelp'))).not.toMatch(/\u2014/)
  })

  it('has a label for every sidebar section', () => {
    const sections = [...source.matchAll(/\{ id: '([^']+)', tKey: '(section[^']+)'/g)]
    expect(sections.map(match => match[1])).toEqual(['general', 'compression', 'advanced', 'preview'])
    for (const [, , tKey] of sections) {
      expect(typeof lookup(`settings.${tKey}`), `missing settings.${tKey}`).toBe('string')
    }
  })
})

describe('agent workbench switch', () => {
  beforeAll(() => {
    ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  })
  afterEach(() => { document.body.innerHTML = '' })

  it('PUTs {enabled:true} and refreshes the workbench status', async () => {
    let enabled = false
    vi.mocked(apiFetch).mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/settings/enable-agent') {
        if (init?.method === 'PUT') enabled = JSON.parse(init.body as string).enabled
        return { enabled }
      }
      return {}
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const theme = { theme: 'system' as const, setTheme: () => {}, resolvedDark: false }
    const flush = async () => { for (let i = 0; i < 5; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)) }) }
    act(() => root.render(
      createElement(QueryClientProvider, { client },
        createElement(ThemeContext.Provider, { value: theme },
          createElement(I18nProvider, {
            initialLocale: 'en',
            children: createElement(SettingsDialog, { open: true, onOpenChange: () => {} }),
          }))),
    ))
    await flush()
    const toggle = document.body.querySelector<HTMLElement>('[role="switch"][aria-label="Agent workbench"]')
    expect(toggle).not.toBeNull()
    expect(toggle!.getAttribute('aria-checked')).toBe('false')
    expect(document.body.querySelector('button[aria-label$="Only works from this computer."]')).not.toBeNull()
    act(() => { toggle!.click() })
    await flush()
    const puts = vi.mocked(apiFetch).mock.calls.filter(([, init]) => init?.method === 'PUT')
    expect(puts).toHaveLength(1)
    expect(puts[0][0]).toBe('/api/settings/enable-agent')
    expect(JSON.parse(puts[0][1]!.body as string)).toEqual({ enabled: true })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['agent', 'status'] })
    expect(document.body.querySelector('[role="switch"][aria-label="Agent workbench"]')!.getAttribute('aria-checked')).toBe('true')
    act(() => root.unmount())
  })
})
