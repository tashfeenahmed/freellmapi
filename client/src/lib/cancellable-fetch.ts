type DesktopWindow = Window & { __FREEAPI_CANCEL__?: (id: string) => void }

/**
 * fetch with an abort signal that also works in the Windows desktop app. There
 * the app itself answers the window's requests, and it cannot see an abort that
 * comes before the answer starts, so the request gets an id and the abort is
 * passed on by name. Everywhere else this is plain fetch.
 */
export function cancellableFetch(url: string, init: RequestInit & { signal: AbortSignal }): Promise<Response> {
  const cancel = (window as DesktopWindow).__FREEAPI_CANCEL__
  if (!cancel) return fetch(url, init)
  const id = crypto.randomUUID()
  const headers = new Headers(init.headers)
  headers.set('X-FreeAPI-Request-Id', id)
  const onAbort = () => cancel(id)
  init.signal.addEventListener('abort', onAbort, { once: true })
  return fetch(url, { ...init, headers }).finally(() => init.signal.removeEventListener('abort', onAbort))
}
