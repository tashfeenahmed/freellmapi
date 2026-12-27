// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/i18n'
import en from '@/i18n/locales/en.json'
import { resetAttachmentCaches } from '@/lib/playground-attachments'
import { writeActiveConversationId } from '@/lib/playground-conversations'
import PlaygroundPage from './PlaygroundPage'

// The server deletes an image with the last chat that uses it. A page that
// still shows the image must send it again, to the model and in the save.

const REF = `attachment:${'a'.repeat(64)}`
const DATA_URI = 'data:image/png;base64,iVBORw=='
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

let root: Root
let container: HTMLDivElement
let client: QueryClient
let stored: boolean
let asked: { headers: Record<string, string>; body: string }[]
let saves: string[]

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  HTMLElement.prototype.scrollIntoView ??= () => {}
  window.matchMedia ??= vi.fn().mockReturnValue({ matches: true, addEventListener() {}, removeEventListener() {} })
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} }
  URL.createObjectURL ??= () => 'blob:x'
  // jsdom's Blob has no arrayBuffer; every browser does.
  Blob.prototype.arrayBuffer ??= async function () { return new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer }
})

beforeEach(() => {
  localStorage.clear()
  resetAttachmentCaches()
  stored = true
  asked = []
  saves = []
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  client = new QueryClient({ defaultOptions: { queries: { enabled: false } } })
  client.setQueryData(['unified-key'], { apiKey: 'gateway-key' })
  client.setQueryData(['fallback'], [])
  const chat = { id: 7, title: 'Test', model: 'auto', systemPrompt: null, createdAt: 1, updatedAt: 1 }
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/attachments/')) {
      return stored ? new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { headers: { 'Content-Type': 'image/png' } }) : json({}, 404)
    }
    if (url.includes('/api/conversations/7')) {
      if (init?.method !== 'PUT') return json({ ...chat, messages: [{ role: 'user', content: 'Look', images: [REF] }] })
      const body = String(init.body)
      saves.push(body)
      if (body.includes(DATA_URI)) stored = true
      const messages = JSON.parse(body.replaceAll(DATA_URI, REF)).messages
      return json({ ...chat, messages, missingImages: stored ? [] : [REF] })
    }
    if (url.includes('/api/conversations')) return json([])
    asked.push({ headers: init!.headers as Record<string, string>, body: String(init!.body) })
    if (!stored && asked.at(-1)!.headers['X-Stored-Images'] && asked.at(-1)!.body.includes(REF)) {
      return json({ error: { message: 'gone', code: 'stored_images_missing', missing: [REF] } }, 409)
    }
    return json({ choices: [{ message: { role: 'assistant', content: 'A cat' } }] })
  }))
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  client.clear()
  vi.unstubAllGlobals()
})

async function openChat() {
  writeActiveConversationId(7)
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <I18nProvider initialLocale="en"><PlaygroundPage /></I18nProvider>
    </QueryClientProvider>,
  ))
  await vi.waitFor(() => expect(container.textContent).toContain('Look'))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
}

async function send(text: string) {
  const input = container.querySelector<HTMLTextAreaElement>('[data-testid="liquid-composer"] textarea')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => container.querySelector<HTMLButtonElement>(`button[aria-label="${en.playground.send}"]`)!.click())
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)) })
}

it('asks once, by reference, while the server has the image', async () => {
  await openChat()
  await send('What is it?')
  expect(asked).toHaveLength(1)
  expect(asked[0].body).toContain(REF)
  expect(saves.join()).not.toContain('data:')
})

it('sends and saves an image again after the server lost it', async () => {
  await openChat()
  stored = false
  await send('What is it?')
  expect(asked.at(-1)!.body).toContain(DATA_URI)
  expect(asked.at(-1)!.headers).not.toHaveProperty('X-Stored-Images')
  expect(container.textContent).toContain('A cat')
  expect(saves.some(body => body.includes(DATA_URI))).toBe(true)
  expect(stored).toBe(true)
  expect(saves.at(-1)).toContain('A cat')
})
