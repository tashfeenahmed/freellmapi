import { describe, expect, it } from 'vitest'
import {
  activateWrappedMusic,
  deactivateWrappedMusic,
  pickRandomPlaylistIndex,
  WRAPPED_PLAYLIST_ID,
} from './wrapped-music'

describe('wrapped-music', () => {
  it('exposes the shared playlist id', () => {
    expect(WRAPPED_PLAYLIST_ID).toBe('PLIHuW1KWrO70')
  })

  it('randomly picks a playlist index and avoids repeating the current track', () => {
    expect(pickRandomPlaylistIndex(1)).toBe(0)
    expect(pickRandomPlaylistIndex(5, 2, () => 0.4)).toBe(3)
    expect(pickRandomPlaylistIndex(5, 0, () => 0.99)).toBe(4)
  })

  it('toggles persistent music activation cleanly', () => {
    deactivateWrappedMusic()
    activateWrappedMusic()
    deactivateWrappedMusic()
  })
})
