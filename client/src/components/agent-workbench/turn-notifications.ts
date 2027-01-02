import { useEffect, useRef } from 'react'
import type { AgentSessionStatus } from '@/lib/agent-api'

// Tells the user when a turn needs them while they are in another tab: the
// tab title gets a dot until they come back, and, if they turned it on, the
// browser shows a notification.

const NOTIFY_KEY = 'freellmapi_agent_notify'

export function notificationsSupported(): boolean {
  return typeof window !== 'undefined' && 'Notification' in window
}

/** On when the user asked for notifications and the browser still allows them. */
export function notificationsOn(): boolean {
  return notificationsSupported() && localStorage.getItem(NOTIFY_KEY) === '1' && Notification.permission === 'granted'
}

/** Asks the browser for permission (once) and remembers the choice. Resolves to whether they are on. */
export async function setNotifications(on: boolean): Promise<boolean> {
  if (!on || !notificationsSupported()) {
    localStorage.setItem(NOTIFY_KEY, '0')
    return false
  }
  const permission = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission
  const granted = permission === 'granted'
  localStorage.setItem(NOTIFY_KEY, granted ? '1' : '0')
  return granted
}

const ATTENTION: Partial<Record<AgentSessionStatus, 'done' | 'approval' | 'question' | 'paused' | 'error'>> = {
  idle: 'done',
  waiting_approval: 'approval',
  waiting_answer: 'question',
  paused: 'paused',
  error: 'error',
}

const MARK = '● '

/**
 * Watches a session's status. When it moves from working to something that
 * needs the user while the tab is hidden, marks the tab and notifies.
 */
export function useTurnNotifications(
  status: AgentSessionStatus,
  title: string,
  message: (reason: 'done' | 'approval' | 'question' | 'paused' | 'error') => string,
): void {
  const previous = useRef(status)
  const messageRef = useRef(message)
  useEffect(() => {
    messageRef.current = message
  })

  useEffect(() => {
    const before = previous.current
    previous.current = status
    const reason = ATTENTION[status]
    if (before !== 'running' || !reason || !document.hidden) return
    if (!document.title.startsWith(MARK)) document.title = MARK + document.title
    const clear = () => {
      if (document.hidden) return
      if (document.title.startsWith(MARK)) document.title = document.title.slice(MARK.length)
      document.removeEventListener('visibilitychange', clear)
    }
    document.addEventListener('visibilitychange', clear)
    if (notificationsOn()) {
      try {
        const n = new Notification(title, { body: messageRef.current(reason), tag: `freellmapi-agent-${title}` })
        n.onclick = () => {
          window.focus()
          n.close()
        }
      } catch {
        // Some browsers only allow notifications from a service worker.
      }
    }
  }, [status, title])
}
