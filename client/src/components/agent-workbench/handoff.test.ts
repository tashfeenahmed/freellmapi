import { describe, expect, it } from 'vitest'
import { MAX_SEED_MESSAGES, seedFromChat } from './handoff'

describe('seedFromChat', () => {
  it('keeps finished turns in order and drops errors, unfinished replies and empty turns', () => {
    expect(seedFromChat([
      { role: 'user', content: 'How do I split the limiter?' },
      { role: 'assistant', content: 'Provider error', isError: true },
      { role: 'assistant', content: '  By provider.  ' },
      { role: 'user', content: '   ' },
      { role: 'assistant', content: 'half a rep', streaming: true },
    ])).toEqual([
      { role: 'user', content: 'How do I split the limiter?' },
      { role: 'assistant', content: 'By provider.' },
    ])
  })

  it('replaces images with a note, including a turn that was only an image', () => {
    expect(seedFromChat([
      { role: 'user', content: 'What is wrong here?', images: ['data:image/png;base64,AAA'] },
      { role: 'user', content: '', images: ['data:a', 'data:b'] },
    ])).toEqual([
      { role: 'user', content: 'What is wrong here?\n\n[An image was attached here in the Playground; the agent cannot see it.]' },
      { role: 'user', content: '[2 images were attached here in the Playground; the agent cannot see it.]' },
    ])
  })

  it('cuts an over-long turn to the server limit and keeps only the newest turns', () => {
    const [long] = seedFromChat([{ role: 'user', content: 'x'.repeat(150_000) }])
    expect(long.content.length).toBeLessThanOrEqual(100_000)
    expect(long.content.endsWith('[... cut for length]')).toBe(true)

    const many = Array.from({ length: MAX_SEED_MESSAGES + 5 }, (_, i) => ({ role: 'user' as const, content: `m${i}` }))
    const seed = seedFromChat(many)
    expect(seed).toHaveLength(MAX_SEED_MESSAGES)
    expect(seed[0].content).toBe('m5')
    expect(seed.at(-1)!.content).toBe(`m${MAX_SEED_MESSAGES + 4}`)
  })
})
