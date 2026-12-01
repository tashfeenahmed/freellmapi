// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/i18n'
import en from '@/i18n/locales/en.json'
import { REASONING_KEY } from '@/lib/playground-reasoning'
import PlaygroundPage from './PlaygroundPage'

// The outgoing /v1/chat/completions body is the contract (#2028): reasoning
// fields only for a model the server says honors them, and nothing at all
// for Auto, Fusion, chains and every other model.

let root: Root
let container: HTMLDivElement
let client: QueryClient

function row(id: number, platform: string, modelId: string, extra: Record<string, unknown> = {}) {
  return {
    modelDbId: id, priority: id, enabled: true, platform, modelId, canonicalId: modelId,
    displayName: modelId, sizeLabel: 'Large', intelligenceRank: id, supportsVision: false, keyCount: 1,
    ...extra,
  }
}

const fallbackRows = [
  row(1, 'google', 'gemini-2.5-flash', {
    reasoning: { efforts: ['none', 'low', 'medium', 'high'], thinkingBudget: { min: 1, max: 24576 } },
  }),
  row(2, 'groq', 'openai/gpt-oss-120b', { canonicalId: 'gpt-oss-120b', reasoning: { efforts: ['low', 'medium', 'high'] } }),
  row(3, 'groq', 'llama-3.3-70b-versatile'),
]

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  HTMLElement.prototype.scrollIntoView ??= () => {}
  window.matchMedia ??= vi.fn().mockReturnValue({ matches: true, addEventListener() {}, removeEventListener() {} })
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} }
})

beforeEach(() => {
  localStorage.clear()
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  client = new QueryClient({ defaultOptions: { queries: { enabled: false } } })
  client.setQueryData(['unified-key'], { apiKey: 'gateway-key' })
  client.setQueryData(['fallback'], fallbackRows)
  vi.stubGlobal('fetch', vi.fn().mockImplementation(async (url: string | URL) => {
    if (String(url).includes('/api/conversations')) {
      return new Response(JSON.stringify({ id: 1, title: 'Test' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })
  }))
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  client.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function renderPlayground(model: string, prefs?: unknown) {
  localStorage.setItem('playground.model', model)
  localStorage.setItem('playground.settingsOpen', 'true')
  if (prefs !== undefined) localStorage.setItem(REASONING_KEY, JSON.stringify(prefs))
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <I18nProvider initialLocale="en"><PlaygroundPage /></I18nProvider>
    </QueryClientProvider>,
  ))
}

async function sendAndCaptureBody(text = 'Hello') {
  const input = container.querySelector<HTMLTextAreaElement>('[data-testid="liquid-composer"] textarea')!
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const send = container.querySelector<HTMLButtonElement>(`button[aria-label="${en.playground.send}"]`)!
  await act(async () => send.click())
  const call = vi.mocked(fetch).mock.calls.find(([url]) => String(url).includes('/v1/chat/completions'))
  expect(call).toBeDefined()
  return JSON.parse(String(call![1]!.body))
}

const REASONING_FIELDS = ['reasoning_effort', 'reasoning', 'thinking_budget']

function effortTrigger() {
  return container.querySelector<HTMLElement>('[aria-labelledby="playground-reasoning-effort-label"]')
}

describe('Playground reasoning controls', () => {
  it('a supported model starts on Medium and sends reasoning_effort: medium', async () => {
    await renderPlayground('gemini-2.5-flash')
    expect(effortTrigger()?.textContent).toContain(en.playground.reasoningMedium)
    const body = await sendAndCaptureBody()
    expect(body.model).toBe('gemini-2.5-flash')
    expect(body.reasoning_effort).toBe('medium')
    expect(body).not.toHaveProperty('reasoning')
    expect(body).not.toHaveProperty('thinking_budget')
  })

  it.each(['none', 'low', 'high'] as const)('a remembered %s is sent as reasoning_effort', async effort => {
    await renderPlayground('gemini-2.5-flash', { 'gemini-2.5-flash': { effort, budgetOn: false, budget: 8192 } })
    const body = await sendAndCaptureBody()
    expect(body.reasoning_effort).toBe(effort)
    expect(body).not.toHaveProperty('reasoning')
  })

  it('switching the thinking budget on sends reasoning.max_tokens and remembers it for that model', async () => {
    await renderPlayground('gemini-2.5-flash')
    const toggle = container.querySelector<HTMLElement>(`[role="switch"][aria-label="${en.playground.thinkingBudget}"]`)!
    await act(async () => toggle.click())
    const body = await sendAndCaptureBody()
    expect(body.reasoning_effort).toBe('medium')
    expect(body.reasoning).toEqual({ max_tokens: 8192 })
    expect(body).not.toHaveProperty('thinking_budget')
    expect(JSON.parse(localStorage.getItem(REASONING_KEY)!)).toEqual({
      'gemini-2.5-flash': { effort: 'medium', budgetOn: true, budget: 8192 },
    })
  })

  it('Off disables the budget switch and sends no budget', async () => {
    await renderPlayground('gemini-2.5-flash', { 'gemini-2.5-flash': { effort: 'none', budgetOn: true, budget: 2048 } })
    const toggle = container.querySelector<HTMLElement>(`[role="switch"][aria-label="${en.playground.thinkingBudget}"]`)!
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(toggle.hasAttribute('data-disabled') || toggle.getAttribute('aria-disabled') === 'true').toBe(true)
    const body = await sendAndCaptureBody()
    expect(body.reasoning_effort).toBe('none')
    expect(body).not.toHaveProperty('reasoning')
  })

  it('a model without a budget shows no budget control and never sends one', async () => {
    await renderPlayground('gpt-oss-120b', { 'gpt-oss-120b': { effort: 'high', budgetOn: true, budget: 2048 } })
    expect(container.querySelector('#playground-thinking-budget')).toBeNull()
    const body = await sendAndCaptureBody()
    expect(body.reasoning_effort).toBe('high')
    expect(body).not.toHaveProperty('reasoning')
  })

  it.each(['llama-3.3-70b-versatile', 'auto', 'fusion'])('%s: no control, and the body carries no reasoning field', async model => {
    await renderPlayground(model, { [model]: { effort: 'high', budgetOn: true, budget: 2048 } })
    expect(effortTrigger()).toBeNull()
    expect(container.textContent).toContain(en.playground.reasoningUnsupported)
    const body = await sendAndCaptureBody()
    for (const field of REASONING_FIELDS) expect(body).not.toHaveProperty(field)
  })

  it('corrupt storage falls back to the default instead of breaking the page', async () => {
    localStorage.setItem(REASONING_KEY, '{not json')
    await renderPlayground('gemini-2.5-flash')
    const body = await sendAndCaptureBody()
    expect(body.reasoning_effort).toBe('medium')
  })
})
