// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nProvider } from '@/i18n'
import {
  activateWrappedMusic,
  deactivateWrappedMusic,
  WRAPPED_PLAYLIST_ID,
} from '@/lib/wrapped-music'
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
    deactivateWrappedMusic()
    createdPlayers = []
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)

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
    deactivateWrappedMusic()
    await act(async () => {
      root.unmount()
    })
    container.remove()
    delete window.YT
    vi.restoreAllMocks()
  })

  it('stays hidden until activated, then loads playlist audio-only with compact CD bar', async () => {
    await act(async () => {
      root.render(
        <I18nProvider>
          <WrappedPlayer />
        </I18nProvider>,
      )
    })
    expect(container.innerHTML).toBe('')

    await act(async () => {
      activateWrappedMusic()
    })

    expect(createdPlayers).toHaveLength(1)
    expect(createdPlayers[0]!.playerVars?.listType).toBe('playlist')
    expect(createdPlayers[0]!.playerVars?.list).toBe(WRAPPED_PLAYLIST_ID)
    expect(container.querySelector('.sr-only')).not.toBeNull()
    expect(container.querySelector('.w-\\[220px\\]')).not.toBeNull()

    await act(async () => {
      createdPlayers[0]!.triggerReady()
    })
    expect(createdPlayers[0]!.playVideoAt).toHaveBeenCalledTimes(1)

    await act(async () => {
      createdPlayers[0]!.triggerState(1) // PLAYING
    })
    expect(container.textContent).toContain('Ambient Synthwave Track')
    expect(container.querySelector('.wrapped-disc-spinning')).not.toBeNull()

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

    // Advances to another random track on ENDED when not paused
    await act(async () => {
      discBtn.click()
      createdPlayers[0]!.triggerState(1) // PLAYING
      createdPlayers[0]!.triggerState(0) // ENDED
    })
    expect(createdPlayers[0]!.playVideoAt).toHaveBeenCalledTimes(2)
  })

  it('hides cleanly on player error and destroys on unmount', async () => {
    await act(async () => {
      activateWrappedMusic()
      root.render(
        <I18nProvider>
          <WrappedPlayer />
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
