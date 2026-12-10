// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { STALL_MS, useAgentEvents } from './use-agent-events'
import type { AgentEvent } from '@/lib/agent-api'

const enc = new TextEncoder()

function streamOf(chunks: string[], opts: { hold?: boolean } = {}): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(ch))
      if (!opts.hold) c.close()
    },
  })
}

const sse = (body: ReadableStream<Uint8Array>, status = 200) => new Response(body, { status })
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })

let root: Root
let container: HTMLElement

function Probe(props: { id: string | null; onEvent: (e: AgentEvent) => void }) {
  const { connected } = useAgentEvents(props.id, props.onEvent)
  return <span data-connected={String(connected)} />
}

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  localStorage.setItem('freellmapi_dashboard_token', 'tok-123')
  container = document.createElement('div')
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  vi.useRealTimers()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('useAgentEvents', () => {
  it('parses frames split across chunks and calls onEvent for each', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      sse(streamOf([
        'data: {"type":"status","status":"idle"}\n',
        '\n: keepalive\n\ndata: {"type":"changes",',
        '"count":2}\n\n',
      ])),
    )
    vi.stubGlobal('fetch', fetchMock)
    const onEvent = vi.fn()
    act(() => root.render(<Probe id="s1" onEvent={onEvent} />))
    await flush()
    await flush()
    expect(onEvent).toHaveBeenCalledTimes(2)
    expect(onEvent).toHaveBeenNthCalledWith(1, { type: 'status', status: 'idle' })
    expect(onEvent).toHaveBeenNthCalledWith(2, { type: 'changes', count: 2 })
  })

  it('reports connected while the stream is open and not for a null session', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sse(streamOf([], { hold: true }))))
    const state = () => container.querySelector('span')?.getAttribute('data-connected')
    act(() => root.render(<Probe id={null} onEvent={() => {}} />))
    await flush()
    expect(state()).toBe('false')
    act(() => root.render(<Probe id="s1" onEvent={() => {}} />))
    await flush()
    expect(state()).toBe('true')
  })

  it('authorizes with a header and never puts the token in the URL', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sse(streamOf([], { hold: true })))
    vi.stubGlobal('fetch', fetchMock)
    act(() => root.render(<Probe id="a/b" onEvent={() => {}} />))
    await flush()
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(String(url)).toContain('/api/agent/sessions/a%2Fb/events')
    expect(String(url)).not.toContain('token')
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer tok-123')
  })

  it('aborts the request on unmount', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sse(streamOf([], { hold: true })))
    vi.stubGlobal('fetch', fetchMock)
    act(() => root.render(<Probe id="s1" onEvent={() => {}} />))
    await flush()
    const signal = (fetchMock.mock.calls[0][1] as RequestInit).signal as AbortSignal
    expect(signal.aborted).toBe(false)
    act(() => root.unmount())
    expect(signal.aborted).toBe(true)
    root = createRoot(container) // so afterEach can unmount again
  })

  it('uses the latest onEvent without reconnecting', async () => {
    let ctrl!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({ start(c) { ctrl = c } })
    const fetchMock = vi.fn().mockResolvedValue(sse(body))
    vi.stubGlobal('fetch', fetchMock)
    const first = vi.fn()
    const second = vi.fn()
    act(() => root.render(<Probe id="s1" onEvent={first} />))
    await flush()
    act(() => root.render(<Probe id="s1" onEvent={second} />))
    ctrl.enqueue(enc.encode('data: {"type":"changes","count":1}\n\n'))
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledWith({ type: 'changes', count: 1 })
  })

  it('reconnects after 2 s when the stream drops', async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn().mockImplementation(async () => sse(streamOf(['data: {"type":"changes","count":1}\n\n'])))
    vi.stubGlobal('fetch', fetchMock)
    act(() => root.render(<Probe id="s1" onEvent={() => {}} />))
    await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(1900) })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('drops a stream that has gone silent and opens a new one', async () => {
    vi.useFakeTimers()
    const signals: AbortSignal[] = []
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
      signals.push(init.signal!)
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          init.signal!.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')))
        },
      })
      return sse(body)
    })
    vi.stubGlobal('fetch', fetchMock)
    act(() => root.render(<Probe id="s1" onEvent={() => {}} />))
    await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(STALL_MS - 100) })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(2200) })
    expect(signals[0].aborted).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('does not reconnect on 401 or 403', async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn().mockImplementation(async () => new Response('no', { status: 403 }))
    vi.stubGlobal('fetch', fetchMock)
    act(() => root.render(<Probe id="s1" onEvent={() => {}} />))
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not reconnect after unmount, and reconnects fresh on a session change', async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn().mockImplementation(async () => sse(streamOf([])))
    vi.stubGlobal('fetch', fetchMock)
    act(() => root.render(<Probe id="s1" onEvent={() => {}} />))
    await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    act(() => root.render(<Probe id="s2" onEvent={() => {}} />))
    await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    expect(String(fetchMock.mock.calls[1][0])).toContain('/sessions/s2/events')
    const before = fetchMock.mock.calls.length
    act(() => root.unmount())
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    expect(fetchMock).toHaveBeenCalledTimes(before)
    root = createRoot(container)
  })
})
