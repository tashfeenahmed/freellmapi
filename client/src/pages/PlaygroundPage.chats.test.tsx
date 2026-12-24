// @vitest-environment jsdom
// Chats must survive a switch, a rename, a slow server and leaving the page.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/i18n'
import en from '@/i18n/locales/en.json'
import { resetAttachmentCaches } from '@/lib/playground-attachments'
import { writeActiveConversationId } from '@/lib/playground-conversations'
import PlaygroundPage from './PlaygroundPage'

const REF = `attachment:${'a'.repeat(64)}`
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json' } })
const wait = (ms: number) => new Promise(r => setTimeout(r, ms))
let slowId = 0
let root: Root, container: HTMLDivElement, client: QueryClient
let rows: Record<number, any>, stored: boolean, delay: { post: number; get: number; put: number; model: number }, next: number

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  HTMLElement.prototype.scrollIntoView ??= () => {}
  window.matchMedia ??= vi.fn().mockReturnValue({ matches: true, addEventListener() {}, removeEventListener() {} })
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} }
  URL.createObjectURL ??= () => 'blob:x'
  Blob.prototype.arrayBuffer ??= async function () { return new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer }
})
beforeEach(() => {
  localStorage.clear(); resetAttachmentCaches()
  slowId = 0; stored = true; delay = { post: 0, get: 0, put: 0, model: 0 }; next = 100
  const mk = (id: number, title: string, messages: any[]) => ({ id, title, messages, model: 'auto', systemPrompt: null, createdAt: 1, updatedAt: 1 })
  rows = {
    7: mk(7, 'Alpha renamed', [{ role: 'user', content: 'Alpha question', images: [REF] }, { role: 'assistant', content: 'Alpha answer' }]),
    8: mk(8, 'Beta', [{ role: 'user', content: 'Beta question' }, { role: 'assistant', content: 'Beta answer' }]),
  }
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(['unified-key'], { apiKey: 'k' })
  vi.stubGlobal('fetch', vi.fn(async (input: any, init?: RequestInit) => {
    const url = String(input), method = init?.method ?? 'GET'
    if (url.includes('/attachments/')) return stored ? new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { headers: { 'Content-Type': 'image/png' } }) : json({}, 404)
    const m = /\/api\/conversations(?:\/(\d+))?$/.exec(url)
    if (m) {
      if (!m[1]) {
        if (method === 'GET') return json(Object.values(rows).map((r: any) => ({ ...r, messages: undefined, messageCount: r.messages.length })))
        const body = JSON.parse(String(init!.body)); await wait(delay.post)
        const id = next++; rows[id] = { ...mk(id, '', []), ...body }; return json(rows[id], 201)
      }
      const id = Number(m[1])
      if (method === 'GET') { const snap = JSON.stringify(rows[id]); await wait(id === slowId ? 200 : delay.get); return new Response(snap) }
      const body = JSON.parse(String(init!.body)); await wait(delay.put)
      if (body.messages) {
        if (JSON.stringify(body.messages).includes('data:')) stored = true
        body.messages = JSON.parse(JSON.stringify(body.messages).replace(/data:[^"]+/g, REF))
      }
      rows[id] = { ...rows[id], ...body }
      return json({ ...rows[id], missingImages: !stored && JSON.stringify(rows[id].messages).includes(REF) ? [REF] : [] })
    }
    if (url.includes('/v1/chat/completions')) { await new Promise<void>((ok, no) => { const t = setTimeout(ok, delay.model); init?.signal?.addEventListener('abort', () => { clearTimeout(t); no(new DOMException('aborted', 'AbortError')) }) }); return json({ choices: [{ message: { content: 'Model reply' } }] }) }
    if (url.includes('/api/media')) return json({ models: [] })
    return json([])
  }))
})
afterEach(() => { act(() => root.unmount()); container.remove(); client.clear(); vi.unstubAllGlobals() })
const settle = (ms = 40) => act(async () => { await wait(ms) })
async function mount(id: number | null) {
  writeActiveConversationId(id)
  await act(async () => root.render(<QueryClientProvider client={client}><I18nProvider initialLocale="en"><PlaygroundPage /></I18nProvider></QueryClientProvider>))
}
async function send(text: string, ms = 60) {
  const input = container.querySelector<HTMLTextAreaElement>('[data-testid="liquid-composer"] textarea')!
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text); input.dispatchEvent(new Event('input', { bubbles: true })) })
  await act(async () => container.querySelector<HTMLButtonElement>(`button[aria-label="${en.playground.send}"]`)!.click())
  await settle(ms)
}
const click = (text: string) => act(async () => {
  const b = [...container.querySelectorAll('button')].find(x => x.textContent?.includes(text) || x.getAttribute('aria-label') === text)
  if (!b) throw new Error('no button ' + text + ' in ' + [...container.querySelectorAll('button')].map(x => x.textContent + '|' + x.getAttribute('aria-label')).join(' ; '))
  b.click()
})

it('keeps the title of a chat whose image is restored after a switch', async () => {
  await mount(7); await settle(60)
  stored = false; delay.put = 15
  await click('Beta'); await settle(80)
  expect(rows[7].title).toBe('Alpha renamed')
})
it('keeps a renamed title when an image is restored after New chat', async () => {
  await mount(7); await settle(60)
  stored = false
  await click('New chat'); await settle(80)
  expect(rows[7].title).toBe('Alpha renamed')
})
it('keeps the titles when another chat opens during a slow create', async () => {
  await mount(null); await settle()
  delay.post = 120
  await send('Gamma question', 10)
  await click('Beta'); await settle(250)
  expect(rows[100].title).toBe('Gamma question')
})
it('does not overwrite a chat that was still opening when the user sent a message', async () => {
  delay.get = 150; delay.model = 250
  await mount(7); await settle(10)
  await send('Gamma question', 5)
  await settle(400)
  delay.get = 0; delay.model = 0
  await send('Second question', 100)
  expect(rows[7].messages[0].content).toBe('Alpha question')
})


it('keeps a renamed title after New chat', async () => {
  await mount(7); await settle(60)
  await click('New chat'); await settle(60)
  expect(rows[7].title).toBe('Alpha renamed')
})
it('saves the question when the user leaves the page during the answer', async () => {
  await mount(8); await settle(60)
  delay.model = 200
  await send('Follow-up question', 30)
  await act(async () => root.render(<div />)); await settle(300)
  expect(JSON.stringify(rows[8].messages)).toContain('Follow-up question')
})
it('shows the chat that was clicked last', async () => {
  rows[9] = { ...rows[8], id: 9, title: 'Third', messages: [{ role: 'user', content: 'Third question' }] }
  await mount(null); await settle(60)
  slowId = 8
  await click('Beta'); await click('Third'); await settle(300)
  expect(container.textContent).toContain('Third question')
})
