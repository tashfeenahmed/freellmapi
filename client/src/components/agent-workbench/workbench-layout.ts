import { useCallback, useEffect, useState } from 'react'

// How the workbench lays out a session: side by side (conversation, plus a
// Changes column the user opens) or tabs (Conversation ⇄ Changes, each full
// width). The view and whether Changes is open are remembered per browser;
// the active tab is not. Below the md breakpoint there is no room for two
// columns, so the page is tabs whatever was remembered.

export type WorkbenchView = 'side' | 'tabs'
export type WorkbenchTab = 'conversation' | 'changes'

const VIEW_KEY = 'agentWorkbench.view'
const CHANGES_OPEN_KEY = 'agentWorkbench.changesOpen'
const NARROW_QUERY = '(max-width: 767px)'

// Storage can be missing or throw (private mode, blocked site data); the
// layout then falls back to the defaults and just stops remembering.
function read(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function write(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
  } catch {
    // Not remembered; the choice still applies to this visit.
  }
}

function narrowQuery(): MediaQueryList | null {
  try {
    return typeof window.matchMedia === 'function' ? window.matchMedia(NARROW_QUERY) : null
  } catch {
    return null
  }
}

export function useWorkbenchLayout(): {
  view: WorkbenchView
  setView: (view: WorkbenchView) => void
  changesOpen: boolean
  setChangesOpen: (open: boolean) => void
  tab: WorkbenchTab
  setTab: (tab: WorkbenchTab) => void
  forcedTabs: boolean
} {
  const [storedView, setStoredView] = useState<WorkbenchView>(() => (read(VIEW_KEY) === 'tabs' ? 'tabs' : 'side'))
  const [changesOpen, setChangesOpenState] = useState(() => read(CHANGES_OPEN_KEY) === '1')
  const [tab, setTab] = useState<WorkbenchTab>('conversation')
  const [narrow, setNarrow] = useState(() => narrowQuery()?.matches ?? false)

  useEffect(() => {
    const mql = narrowQuery()
    if (!mql) return
    const onChange = () => setNarrow(mql.matches)
    mql.addEventListener('change', onChange)
    return () => mql.removeEventListener('change', onChange)
  }, [])

  const setView = useCallback((next: WorkbenchView) => {
    setStoredView(next)
    write(VIEW_KEY, next)
  }, [])

  const setChangesOpen = useCallback((open: boolean) => {
    setChangesOpenState(open)
    write(CHANGES_OPEN_KEY, open ? '1' : '0')
  }, [])

  return {
    view: narrow ? 'tabs' : storedView,
    setView,
    changesOpen,
    setChangesOpen,
    tab,
    setTab,
    forcedTabs: narrow,
  }
}
