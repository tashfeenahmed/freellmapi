// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nProvider } from '@/i18n'
import { AUTOPLAY_CHECK_MS } from '@/lib/wrapped-music'
import { WrappedPlayer } from './wrapped-player'

interface MockPlayerRecord {
  videoId: string
  playVideo: ReturnType<typeof vi.fn>
  stopVideo: ReturnType<typeof vi.fn>
  seekTo: ReturnType<typeof vi.fn>
  destroy: ReturnType<typeof vi.fn>
  triggerReady: () => void
  triggerState: (state: number) => void
  triggerError: () => void
}

describe('WrappedPlayer', () => {
  let container: HTMLDivElement
  let root: Root
  let createdPlayers: MockPlayerRecord[]

  beforeAll(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  })

  beforeEach(() => {
    vi.useFakeTimers()
    createdPlayers = []
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)

    const MockPlayer = function (
      this: unknown,
      _el: HTMLElement,
      opts: {
        videoId: string
        events?: {
          onReady?: (e: { target: unknown }) => void
          onStateChange?: (e: { data: number; target: unknown }) => void
          onError?: () => void
        }
      },
    ) {
      const rec: MockPlayerRecord = {
        videoId: opts.videoId,
        playVideo: vi.fn(),
        stopVideo: vi.fn(),
        seekTo: vi.fn(),
        destroy: vi.fn(),
        triggerReady: () => opts.events?.onReady?.({ target: rec }),
        triggerState: (state: number) => opts.events?.onStateChange?.({ data: state, target: rec }),
        triggerError: () => opts.events?.onError?.(),
      }
      createdPlayers.push(rec)
      return rec
    }

    window.YT = {
      Player: MockPlayer as never,
      PlayerState: { ENDED: 0, PLAYING: 1, PAUSED: 2 },
    }
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    delete window.YT
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  async function renderPlayer(props: {
    open: boolean
    videoId: string | null
    cardRendered: boolean
  }) {
    await act(async () => {
      root.render(
        <I18nProvider>
          {props.open && props.videoId ? (
            <WrappedPlayer videoId={props.videoId} cardRendered={props.cardRendered} />
          ) : null}
        </I18nProvider>,
      )
    })
  }

  it('starts playback once card has rendered AND player is ready (autoplay allowed), and loops on ENDED', async () => {
    await renderPlayer({ open: true, videoId: 'jfKfPfyJRdk', cardRendered: false })
    expect(createdPlayers).toHaveLength(1)

    await act(async () => {
      createdPlayers[0]!.triggerReady()
    })
    // Card not rendered yet -> should not start yet.
    expect(createdPlayers[0]!.playVideo).not.toHaveBeenCalled()

    await renderPlayer({ open: true, videoId: 'jfKfPfyJRdk', cardRendered: true })
    expect(createdPlayers[0]!.playVideo).toHaveBeenCalledTimes(1)

    await act(async () => {
      createdPlayers[0]!.triggerState(1) // PLAYING
      vi.advanceTimersByTime(AUTOPLAY_CHECK_MS + 100)
    })
    expect(container.textContent).not.toContain('Tap to play music')

    // Loops on ENDED
    await act(async () => {
      createdPlayers[0]!.triggerState(0) // ENDED
    })
    expect(createdPlayers[0]!.seekTo).toHaveBeenCalledWith(0, true)
    expect(createdPlayers[0]!.playVideo).toHaveBeenCalledTimes(2)
  })

  it('shows "Tap to play music" when autoplay is blocked and hides it once playback starts', async () => {
    await renderPlayer({ open: true, videoId: 'jfKfPfyJRdk', cardRendered: true })
    await act(async () => {
      createdPlayers[0]!.triggerReady()
    })
    expect(createdPlayers[0]!.playVideo).toHaveBeenCalledTimes(1)

    await act(async () => {
      vi.advanceTimersByTime(AUTOPLAY_CHECK_MS + 50)
    })
    const tapBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Tap to play music'),
    )
    expect(tapBtn).toBeDefined()

    await act(async () => {
      tapBtn!.click()
      createdPlayers[0]!.triggerState(1) // PLAYING
    })
    expect(createdPlayers[0]!.playVideo).toHaveBeenCalledTimes(2)
    expect(container.textContent).not.toContain('Tap to play music')
  })

  it('respects user pause and never auto-resumes', async () => {
    await renderPlayer({ open: true, videoId: 'jfKfPfyJRdk', cardRendered: true })
    await act(async () => {
      createdPlayers[0]!.triggerReady()
    })
    expect(createdPlayers[0]!.playVideo).toHaveBeenCalledTimes(1)

    await act(async () => {
      createdPlayers[0]!.triggerState(1) // PLAYING
      createdPlayers[0]!.triggerState(2) // PAUSED
    })

    await renderPlayer({ open: true, videoId: 'jfKfPfyJRdk', cardRendered: true })
    await act(async () => {
      vi.advanceTimersByTime(AUTOPLAY_CHECK_MS + 500)
    })
    expect(createdPlayers[0]!.playVideo).toHaveBeenCalledTimes(1)
  })

  it('stops and destroys on close, and reopening plays the same assigned song', async () => {
    await renderPlayer({ open: true, videoId: 'jfKfPfyJRdk', cardRendered: true })
    await act(async () => {
      createdPlayers[0]!.triggerReady()
    })

    await renderPlayer({ open: false, videoId: 'jfKfPfyJRdk', cardRendered: true })
    expect(createdPlayers[0]!.stopVideo).toHaveBeenCalledTimes(1)
    expect(createdPlayers[0]!.destroy).toHaveBeenCalledTimes(1)

    await renderPlayer({ open: true, videoId: 'jfKfPfyJRdk', cardRendered: true })
    expect(createdPlayers).toHaveLength(2)
    expect(createdPlayers[1]!.videoId).toBe('jfKfPfyJRdk')
    await act(async () => {
      createdPlayers[1]!.triggerReady()
    })
    expect(createdPlayers[1]!.playVideo).toHaveBeenCalledTimes(1)
  })

  it('never creates a second player or restarts on re-render or range change while open', async () => {
    await renderPlayer({ open: true, videoId: 'jfKfPfyJRdk', cardRendered: true })
    await act(async () => {
      createdPlayers[0]!.triggerReady()
      createdPlayers[0]!.triggerState(1)
    })

    // Simulate range toggle changing videoId / re-render while dialog remains open
    await renderPlayer({ open: true, videoId: '5qap5aO4i9A', cardRendered: true })
    expect(createdPlayers).toHaveLength(1)
    expect(createdPlayers[0]!.playVideo).toHaveBeenCalledTimes(1)
  })

  it('hides player cleanly when video fails', async () => {
    await renderPlayer({ open: true, videoId: 'jfKfPfyJRdk', cardRendered: true })
    await act(async () => {
      createdPlayers[0]!.triggerError()
    })
    expect(container.innerHTML).toBe('')
  })
})
