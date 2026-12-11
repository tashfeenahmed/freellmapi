import { useEffect, useRef, useState } from 'react'
import { getToken } from '@/lib/api'
import type { AgentEvent } from '@/lib/agent-api'
import { frameData } from '@/lib/playground-stream'

const BASE = import.meta.env.BASE_URL.replace(/\/$/, '')
const RECONNECT_MS = 2000
/**
 * The server sends a keepalive every 15 s. A stream silent for this long is
 * dead even if it looks open (a dev proxy that lost the server keeps the
 * browser's side open), so it is dropped and reopened.
 */
export const STALL_MS = 45_000

/**
 * Live event stream of one agent session. Authorizes with a Bearer header (the
 * server never accepts the token in the URL), reconnects 2 s after a dropped
 * or stalled stream, and stops on unmount, a session change, or a 401/403.
 */
export function useAgentEvents(
  sessionId: string | null,
  onEvent: (e: AgentEvent) => void,
): { connected: boolean } {
  const [connected, setConnected] = useState(false)
  // The newest callback is read at dispatch time so a new identity never reconnects.
  const onEventRef = useRef(onEvent)
  useEffect(() => {
    onEventRef.current = onEvent
  })

  useEffect(() => {
    if (!sessionId) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined

    const dispatch = (frame: string) => {
      const data = frameData(frame)
      if (data === null) return
      try {
        onEventRef.current(JSON.parse(data) as AgentEvent)
      } catch {
        // A malformed frame is skipped; the stream carries on.
      }
    }

    const run = async (): Promise<void> => {
      let retry = true
      // One attempt's own abort, so a stall ends this fetch without ending the hook.
      const attempt = new AbortController()
      const onAbort = () => attempt.abort()
      controller.signal.addEventListener('abort', onAbort)
      let stall: ReturnType<typeof setTimeout> | undefined
      const armStall = () => {
        if (stall) clearTimeout(stall)
        stall = setTimeout(() => attempt.abort(), STALL_MS)
      }
      try {
        const token = getToken()
        armStall()
        const res = await fetch(`${BASE}/api/agent/sessions/${encodeURIComponent(sessionId)}/events`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          signal: attempt.signal,
        })
        if (res.status === 401 || res.status === 403) {
          retry = false
        } else if (res.ok && res.body) {
          setConnected(true)
          const reader = res.body.getReader()
          const decoder = new TextDecoder()
          let buffer = ''
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            armStall()
            buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n')
            for (let i = buffer.indexOf('\n\n'); i !== -1; i = buffer.indexOf('\n\n')) {
              dispatch(buffer.slice(0, i))
              buffer = buffer.slice(i + 2)
            }
          }
        }
      } catch {
        // Aborted (unmount / session change / stall) or dropped: handled below.
      } finally {
        if (stall) clearTimeout(stall)
        controller.signal.removeEventListener('abort', onAbort)
      }
      if (controller.signal.aborted) return
      setConnected(false)
      if (retry) timer = setTimeout(() => void run(), RECONNECT_MS)
    }

    void run()
    return () => {
      controller.abort()
      if (timer) clearTimeout(timer)
      setConnected(false)
    }
  }, [sessionId])

  return { connected }
}
