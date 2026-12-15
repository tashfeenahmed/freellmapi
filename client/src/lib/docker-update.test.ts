import { describe, expect, it, vi } from 'vitest'
import { runDockerUpdate, type DockerUpdateDeps, type DockerUpdatePhase } from './docker-update'

const page = (src: string) => `<script type="module" src="${src}"></script>`

/** Fake deps driven by a script of poll answers. Each entry is the server's
 *  state at one poll: down, or up with an entry script and a version. */
function harness(polls: Array<'down' | { entry: string; version: string }>, opts: { startVersion?: string } = {}) {
  let clock = 0
  let i = -1
  const reload = vi.fn(() => { reloadedAt.poll = i })
  const reloadedAt = { poll: -1 }
  const phases: DockerUpdatePhase[] = []
  const current = () => polls[Math.min(i, polls.length - 1)]
  const deps: DockerUpdateDeps = {
    apply: async () => ({}),
    fetchIndex: async () => {
      const p = current()
      if (p === 'down') throw new Error('down')
      return page(p.entry)
    },
    fetchVersion: async () => {
      if (i < 0) return opts.startVersion ?? '1.0.0'
      const p = current()
      if (p === 'down') throw new Error('down')
      return p.version
    },
    loadedEntry: () => 'http://127.0.0.1/assets/index-old.js',
    reload,
    sleep: async ms => { clock += ms; i += 1 },
    now: () => clock,
  }
  return { deps, reload, reloadedAt, phases, setPhase: (p: DockerUpdatePhase) => phases.push(p) }
}

const old = { entry: '/assets/index-old.js', version: '1.0.0' }
const next = { entry: '/assets/index-new.js', version: '1.1.0' }

describe('runDockerUpdate (#2385)', () => {
  it('does not reload when the old container answers again after one failed poll', async () => {
    const h = harness(['down', old, old, next])
    await runDockerUpdate(h.setPhase, { cancelled: false }, h.deps)
    expect(h.reload).toHaveBeenCalledTimes(1)
    // The fourth poll (index 3) is the first that shows the new build.
    expect(h.reloadedAt.poll).toBe(3)
  })

  it('reloads when only the version changed', async () => {
    const h = harness([old, { entry: '/assets/index-old.js', version: '1.1.0' }])
    await runDockerUpdate(h.setPhase, { cancelled: false }, h.deps)
    expect(h.reload).toHaveBeenCalledTimes(1)
  })

  it('stops polling when cancelled, for example when the dialog closes', async () => {
    const h = harness([old])
    const signal = { cancelled: false }
    const sleep = h.deps.sleep
    let polls = 0
    h.deps.sleep = async ms => {
      polls += 1
      if (polls === 3) signal.cancelled = true
      await sleep(ms)
    }
    await runDockerUpdate(h.setPhase, signal, h.deps)
    expect(polls).toBe(3)
    expect(h.reload).not.toHaveBeenCalled()
  })

  it('says it is slow after ten minutes and keeps waiting for the new build', async () => {
    const polls: Array<'down' | typeof old> = Array.from({ length: 250 }, () => 'down' as const)
    const h = harness([...polls, next])
    await runDockerUpdate(h.setPhase, { cancelled: false }, h.deps)
    expect(h.phases).toEqual(['starting', 'waiting', 'slow'])
    expect(h.reload).toHaveBeenCalledTimes(1)
  })

  it('reports a failed request to the updater', async () => {
    const h = harness([old])
    h.deps.apply = async () => { throw new Error('502') }
    await runDockerUpdate(h.setPhase, { cancelled: false }, h.deps)
    expect(h.phases).toEqual(['starting', 'failed'])
  })
})
