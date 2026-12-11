import { useEffect, useRef, useState } from 'react'
import { apiFetch } from '@/lib/api'
import { fetchLatestIndex, isNewBuild, loadedEntryScript } from '@/lib/new-build'

const POLL_MS = 3000
// A slow registry or a large image can take well over five minutes to pull.
// Past this point the dialog stops saying "updating" and says it is slow, but
// the page keeps watching for the new build.
const SLOW_MS = 10 * 60 * 1000
const SLOW_POLL_MS = 10_000

export type DockerUpdatePhase = 'idle' | 'starting' | 'waiting' | 'slow' | 'failed'

export interface DockerUpdateDeps {
  apply: () => Promise<unknown>
  /** The server's current index.html. Throws while the server is down. */
  fetchIndex: () => Promise<string>
  /** The version the server reports. Throws while the server is down. */
  fetchVersion: () => Promise<string | null>
  loadedEntry: () => string | null
  reload: () => void
  sleep: (ms: number) => Promise<void>
  now: () => number
}

const defaultDeps: DockerUpdateDeps = {
  apply: () => apiFetch('/api/update/apply', { method: 'POST' }),
  fetchIndex: fetchLatestIndex,
  fetchVersion: () => apiFetch<{ version: string | null }>('/api/settings/version').then(r => r.version ?? null),
  loadedEntry: loadedEntryScript,
  reload: () => window.location.reload(),
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  now: Date.now,
}

/**
 * Runs one Docker update: asks the server to apply it, then polls until the
 * server answers with a different build or version, and reloads.
 *
 * A failed poll alone is no reason to reload: Watchtower pulls the image while
 * the old container keeps answering, so "it went down once and now answers"
 * can still be the old build. Only a changed entry script or a changed
 * version proves the new container is up. `signal` stops the loop, for
 * example when the dialog closes.
 */
export async function runDockerUpdate(
  setPhase: (phase: DockerUpdatePhase) => void,
  signal: { cancelled: boolean },
  deps: DockerUpdateDeps = defaultDeps,
): Promise<void> {
  setPhase('starting')
  let versionBefore: string | null = null
  try {
    versionBefore = await deps.fetchVersion().catch(() => null)
    await deps.apply()
  } catch {
    if (!signal.cancelled) setPhase('failed')
    return
  }
  if (signal.cancelled) return
  setPhase('waiting')
  const loaded = deps.loadedEntry()
  const started = deps.now()
  let slow = false
  while (!signal.cancelled) {
    await deps.sleep(slow ? SLOW_POLL_MS : POLL_MS)
    if (signal.cancelled) return
    try {
      const html = await deps.fetchIndex()
      if (isNewBuild(loaded, html)) {
        deps.reload()
        return
      }
      const version = await deps.fetchVersion()
      if (versionBefore && version && version !== versionBefore) {
        deps.reload()
        return
      }
    } catch {
      // Down while the container is recreated. Keep waiting.
    }
    if (!slow && deps.now() - started >= SLOW_MS) {
      slow = true
      if (!signal.cancelled) setPhase('slow')
    }
  }
}

/**
 * Docker "Update now": the server asks its Watchtower sidecar to pull the new
 * image and recreate the container (POST /api/update/apply), which takes this
 * server down mid-session. The page then polls and reloads once the server is
 * back on the new build. Unmounting the hook (closing the dialog) stops it.
 */
export function useDockerUpdate() {
  const [phase, setPhase] = useState<DockerUpdatePhase>('idle')
  const signal = useRef<{ cancelled: boolean } | null>(null)

  useEffect(() => () => {
    if (signal.current) signal.current.cancelled = true
  }, [])

  async function start() {
    if (signal.current) signal.current.cancelled = true
    const own = { cancelled: false }
    signal.current = own
    await runDockerUpdate(setPhase, own)
  }

  function reset() {
    if (signal.current) signal.current.cancelled = true
    signal.current = null
    setPhase('idle')
  }

  return { phase, start, reset }
}
