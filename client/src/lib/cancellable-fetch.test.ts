// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cancellableFetch } from './cancellable-fetch'

type Bridge = Window & { __FREEAPI_CANCEL__?: (id: string) => void }

/** A fetch that never answers and rejects when it is aborted, like the real one. */
const hangingFetch = () => vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
  init.signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
}))

afterEach(() => {
  delete (window as Bridge).__FREEAPI_CANCEL__
  vi.unstubAllGlobals()
})

describe('cancellableFetch', () => {
  it('is plain fetch in a browser', async () => {
    const fetchMock = vi.fn(async () => new Response('ok'))
    vi.stubGlobal('fetch', fetchMock)
    const init = { method: 'POST', signal: new AbortController().signal }
    await cancellableFetch('/v1/x', init)
    expect(fetchMock).toHaveBeenCalledWith('/v1/x', init)
  })

  it('tells the desktop app which request to stop, and keeps the other headers', async () => {
    const cancel = vi.fn()
    ;(window as Bridge).__FREEAPI_CANCEL__ = cancel
    const fetchMock = hangingFetch()
    vi.stubGlobal('fetch', fetchMock)
    const controller = new AbortController()
    const answer = cancellableFetch('/v1/x', { headers: { Authorization: 'Bearer k' }, signal: controller.signal })
    const headers = fetchMock.mock.calls[0]![1].headers as Headers
    controller.abort()
    await expect(answer).rejects.toThrow('Aborted')
    expect(headers.get('authorization')).toBe('Bearer k')
    expect(headers.get('x-freeapi-request-id')).toBeTruthy()
    expect(cancel).toHaveBeenCalledExactlyOnceWith(headers.get('x-freeapi-request-id'))
  })

  it('leaves an answered request to the stream itself', async () => {
    const cancel = vi.fn()
    ;(window as Bridge).__FREEAPI_CANCEL__ = cancel
    vi.stubGlobal('fetch', vi.fn(async () => new Response('ok')))
    const controller = new AbortController()
    await cancellableFetch('/v1/x', { signal: controller.signal })
    controller.abort()
    expect(cancel).not.toHaveBeenCalled()
  })
})
