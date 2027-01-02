import { createContext, useContext, useEffect, useRef } from 'react'
import type { AgentEvent } from '@/lib/agent-api'

// One event stream per selected session, shared by every panel of the page.
// WorkbenchEventsProvider owns the stream; panels subscribe with
// useWorkbenchEvent and never open a stream of their own.

export type WorkbenchEventHandler = (e: AgentEvent) => void

export interface WorkbenchEventHub {
  subscribe: (handler: WorkbenchEventHandler) => () => void
}

export const WorkbenchEventsContext = createContext<WorkbenchEventHub | null>(null)

/** Calls `handler` with every event of the selected session. The newest handler is used; changing it never resubscribes. */
export function useWorkbenchEvent(handler: WorkbenchEventHandler): void {
  const hub = useContext(WorkbenchEventsContext)
  const ref = useRef(handler)
  useEffect(() => {
    ref.current = handler
  })
  useEffect(() => hub?.subscribe(e => ref.current(e)), [hub])
}
