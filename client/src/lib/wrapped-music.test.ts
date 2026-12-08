import { describe, expect, it } from 'vitest'
import type { WrappedData } from './wrapped-canvas'
import { assignWrappedSong, WRAPPED_SONGS } from './wrapped-music'

function makeData(over: Partial<WrappedData> = {}): WrappedData {
  return {
    range: '90d',
    since: '2026-09-09T00:00:00.000Z',
    until: '2026-12-08T00:00:00.000Z',
    topModels: [{ name: 'llama-3.3-70b', requests: 2, tokens: 300 }],
    topProviders: [{ name: 'groq', requests: 2, tokens: 300 }],
    tokens: { input: 200, output: 100, total: 300 },
    genre: { title: 'Provider Loyalist', reason: '100% of requests went to groq.' },
    totalRequests: 2,
    ...over,
  }
}

describe('assignWrappedSong', () => {
  it('deterministically assigns the same song for identical Wrapped data', () => {
    const data = makeData()
    expect(assignWrappedSong(data)).toEqual(assignWrappedSong(data))
    expect(WRAPPED_SONGS).toContainEqual(assignWrappedSong(data))
  })

  it('assigns many different songs across low-usage users via fractional calculations', () => {
    const ids = new Set<string>()
    for (let i = 1; i <= 40; i++) {
      const input = 50 + i * 37
      const output = 20 + i * 53
      const data = makeData({
        totalRequests: (i % 5) + 1,
        topModels: [{ name: `model-${i}`, requests: 1, tokens: input + output }],
        topProviders: [{ name: i % 2 === 0 ? 'groq' : 'openrouter', requests: 1, tokens: input + output }],
        tokens: { input, output, total: input + output },
      })
      ids.add(assignWrappedSong(data).id)
    }
    // Even with 1-5 requests and the same genre, many distinct songs are assigned.
    expect(ids.size).toBeGreaterThanOrEqual(10)
  })
})
