import { useState, type ReactNode } from 'react'
import { useAgentEvents } from '@/hooks/use-agent-events'
import { WorkbenchEventsContext, type WorkbenchEventHandler, type WorkbenchEventHub } from './workbench-events'

/** Holds the selected session's one event stream and fans each event out to the subscribed panels. */
export function WorkbenchEventsProvider({
  sessionId,
  onEvent,
  children,
}: {
  sessionId: string | null
  /** The page's own listener (the Changes count), called before the panels'. */
  onEvent?: WorkbenchEventHandler
  children: ReactNode
}) {
  const [handlers] = useState(() => new Set<WorkbenchEventHandler>())
  const [hub] = useState<WorkbenchEventHub>(() => ({
    subscribe: handler => {
      handlers.add(handler)
      return () => { handlers.delete(handler) }
    },
  }))
  useAgentEvents(sessionId, e => {
    onEvent?.(e)
    for (const handler of [...handlers]) handler(e)
  })
  return <WorkbenchEventsContext.Provider value={hub}>{children}</WorkbenchEventsContext.Provider>
}
