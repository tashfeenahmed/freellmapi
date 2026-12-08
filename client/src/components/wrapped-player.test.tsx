// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nProvider } from '@/i18n'
import { WRAPPED_PLAYLIST_ID } from '@/lib/wrapped-music'
import { WrappedPlayer } from './wrapped-player'

interface MockPlayerRecord {
  playerVars?: Record<string, string | number>
  playVideo: ReturnType<typeof vi.fn>
  pauseVideo: ReturnType<typeof vi.fn>
  stopVideo: ReturnType<typeof vi.fn>
  playVideoAt: ReturnType<typeof vi.fn>
  getPlaylist: ReturnType<typeof vi.fn>
  getPlaylistIndex: ReturnType<typeof vi.fn>
  getVideoData: ReturnType<typeof vi.fn>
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
    createdPlayers = []
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)

    Object.defineProperty(document, 'hidden', { value: false, configurable: true })

    const MockPlayer = function (
      this: unknown,
      _el: HTMLElement,
      opts: {
        playerVars?: Record<string, string | number>
        events?: {
          onReady?: (e: { target: unknown }) => void
          onStateChange?: (e: { data: number; target: unknown }) => void
          onError?: () => void
        }
      },
    ) {
      const rec: MockPlayerRecord = {
        playerVars: opts.playerVars,
        playVideo: vi.fn(),
        pauseVideo: vi.fn(),
        stopVideo: vi.fn(),
        playVideoAt: vi.fn(),
        getPlaylist: vi.fn(() => ['v1', 'v2', 'v3']),
        getPlaylistIndex: vi.fn(() => 0),
        getVideoData: vi.fn(() => ({ title: 'Ambient Synthwave Track' })),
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
    vi.restoreAllMocks()
  })

  it('stays hidden when inactive, then renders inside the card wrapper with compact CD bar when active', async () => {
    await act(async () => {
      root.render(
        <I18nProvider>
          <WrappedPlayer active={false} />
        </I18nProvider>,
      )
    })
    expect(container.innerHTML).toBe('')

    await act(async () => {
      root.render(
        <I18nProvider>
          <WrappedPlayer active />
        </I18nProvider>,
      )
    })

    expect(createdPlayers).toHaveLength(1)
    expect(createdPlayers[0]!.playerVars?.listType).toBe('playlist')
    expect(createdPlayers[0]!.playerVars?.list).toBe(WRAPPED_PLAYLIST_ID)
    expect(container.querySelector('.sr-only')).not.toBeNull()
    expect(container.querySelector('.top-2\\.5.right-2\\.5')).not.toBeNull()
    expect(container.querySelector('.w-\\[136px\\]')).not.toBeNull()

    await act(async () => {
      createdPlayers[0]!.triggerReady()
    })
    expect(createdPlayers[0]!.playVideoAt).toHaveBeenCalledTimes(1)

    await act(async () => {
      createdPlayers[0]!.triggerState(1) // PLAYING
    })
    expect(container.textContent).toContain('Ambient Synthwave Track')
    expect(container.querySelector('.wrapped-disc-spinning')).not.toBeNull()
    expect(container.querySelector('.wrapped-marquee-track')).not.toBeNull()

    // Clicking the CD disc pauses playback and stops disc spin
    const discBtn = container.querySelector('button')!
    await act(async () => {
      discBtn.click()
    })
    expect(createdPlayers[0]!.pauseVideo).toHaveBeenCalledTimes(1)

    await act(async () => {
      createdPlayers[0]!.triggerState(2) // PAUSED
    })
    expect(container.querySelector('.wrapped-disc-spinning')).toBeNull()
  })

  it('stops song when the application is not on display (visibilitychange hidden)', async () => {
    await act(async () => {
      root.render(
        <I18nProvider>
          <WrappedPlayer active />
        </I18nProvider>,
      )
    })

    await act(async () => {
      createdPlayers[0]!.triggerReady()
      createdPlayers[0]!.triggerState(1) // PLAYING
    })
    expect(container.querySelector('.wrapped-disc-spinning')).not.toBeNull()

    Object.defineProperty(document, 'hidden', { value: true, configurable: true })
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
    })

    expect(createdPlayers[0]!.stopVideo).toHaveBeenCalledTimes(1)
    expect(container.querySelector('.wrapped-disc-spinning')).toBeNull()
  })

  it('stops and destroys on close/unmount and hides cleanly on error', async () => {
    await act(async () => {
      root.render(
        <I18nProvider>
          <WrappedPlayer active />
        </I18nProvider>,
      )
    })

    await act(async () => {
      createdPlayers[0]!.triggerError()
    })
    expect(container.innerHTML).toBe('')

    await act(async () => {
      root.unmount()
    })
    expect(createdPlayers[0]!.stopVideo).toHaveBeenCalledTimes(1)
    expect(createdPlayers[0]!.destroy).toHaveBeenCalledTimes(1)
  })
})
