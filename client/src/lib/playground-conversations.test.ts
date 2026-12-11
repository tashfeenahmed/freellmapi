import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ACTIVE_CONVERSATION_KEY,
  AUTO_TITLE_MAX,
  MAX_STORED_MESSAGES_BYTES,
  autoTitle,
  fusionReply,
  requestHistory,
  storedMessagesBytes,
  readActiveConversationId,
  relativeTime,
  toStoredMessages,
  writeActiveConversationId,
  type ChatMessage,
} from './playground-conversations'

describe('autoTitle', () => {
  it('names a conversation after its opening user message', () => {
    expect(autoTitle([
      { role: 'user', content: 'How do I rotate a key?' },
      { role: 'assistant', content: 'Open the Keys page…' },
    ])).toBe('How do I rotate a key?')
  })

  it('ignores an assistant message that somehow comes first', () => {
    expect(autoTitle([
      { role: 'assistant', content: 'Ready when you are' },
      { role: 'user', content: 'summarise this' },
    ])).toBe('summarise this')
  })

  it('truncates to a sidebar row and marks it with an ellipsis', () => {
    const title = autoTitle([{ role: 'user', content: 'x'.repeat(200) }])
    expect(title).toHaveLength(AUTO_TITLE_MAX)
    expect(title.endsWith('…')).toBe(true)
  })

  it('keeps a message of exactly the limit intact', () => {
    const content = 'y'.repeat(AUTO_TITLE_MAX)
    expect(autoTitle([{ role: 'user', content }])).toBe(content)
  })

  it('takes only the first line, so an inlined attachment never becomes the title', () => {
    expect(autoTitle([{
      role: 'user',
      content: 'what changed here?\n\n```notes.txt\nline one\nline two\n```',
    }])).toBe('what changed here?')
  })

  it('collapses runs of whitespace onto one row', () => {
    expect(autoTitle([{ role: 'user', content: '   spaced    out   words   ' }])).toBe('spaced out words')
  })

  it('has nothing to name an empty or image-only opening turn after', () => {
    expect(autoTitle([])).toBe('')
    expect(autoTitle([{ role: 'user', content: '', images: ['data:image/png;base64,AA'] }])).toBe('')
  })
})

describe('toStoredMessages', () => {
  it('drops the in-flight streaming flags and nothing else', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'hi', images: ['data:image/png;base64,AA'] },
      {
        role: 'assistant',
        content: 'hello',
        reasoning: 'thinking',
        streaming: true,
        meta: {
          platform: 'groq',
          model: 'llama',
          latency: 42,
          fallbackAttempts: 1,
          fusionPanel: [{ platform: 'groq', model: 'a', status: 'ok', content: 'A' }],
          fusionJudge: { platform: 'cerebras', model: 'j' },
          fusionStreaming: true,
        },
      },
    ]

    const stored = toStoredMessages(messages)
    expect(stored[0]).toEqual(messages[0])
    expect(stored[1]).toEqual({
      role: 'assistant',
      content: 'hello',
      reasoning: 'thinking',
      meta: {
        platform: 'groq',
        model: 'llama',
        latency: 42,
        fallbackAttempts: 1,
        fusionPanel: [{ platform: 'groq', model: 'a', status: 'ok', content: 'A' }],
        fusionJudge: { platform: 'cerebras', model: 'j' },
      },
    })
    expect('streaming' in stored[1]).toBe(false)
    expect('fusionStreaming' in (stored[1].meta ?? {})).toBe(false)
  })

  it('leaves an error bubble and a meta-less message alone', () => {
    const messages: ChatMessage[] = [
      { role: 'assistant', content: 'boom', isError: true },
      { role: 'user', content: 'again' },
    ]
    expect(toStoredMessages(messages)).toEqual(messages)
  })

  it('does not mutate the live transcript', () => {
    const messages: ChatMessage[] = [{ role: 'assistant', content: 'x', streaming: true }]
    toStoredMessages(messages)
    expect(messages[0].streaming).toBe(true)
  })
})

describe('relativeTime', () => {
  const now = 1_700_000_000_000

  it('reads anything under a minute as just now', () => {
    expect(relativeTime(now, now)).toEqual({ key: 'justNow', count: 0 })
    expect(relativeTime(now - 59_000, now)).toEqual({ key: 'justNow', count: 0 })
  })

  it('steps through minutes, hours and days', () => {
    expect(relativeTime(now - 60_000, now)).toEqual({ key: 'minutesAgo', count: 1 })
    expect(relativeTime(now - 59 * 60_000, now)).toEqual({ key: 'minutesAgo', count: 59 })
    expect(relativeTime(now - 60 * 60_000, now)).toEqual({ key: 'hoursAgo', count: 1 })
    expect(relativeTime(now - 23 * 3_600_000, now)).toEqual({ key: 'hoursAgo', count: 23 })
    expect(relativeTime(now - 24 * 3_600_000, now)).toEqual({ key: 'daysAgo', count: 1 })
    expect(relativeTime(now - 400 * 86_400_000, now)).toEqual({ key: 'daysAgo', count: 400 })
  })

  it('does not report a future timestamp as negative time', () => {
    expect(relativeTime(now + 5 * 60_000, now)).toEqual({ key: 'justNow', count: 0 })
  })
})

// The tests run in the default node environment (no jsdom), so localStorage is
// stubbed by hand — enough of it for the three calls the helpers make.
function stubStorage(): Map<string, string> {
  const store = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value) },
    removeItem: (key: string) => { store.delete(key) },
  })
  return store
}

describe('active conversation id', () => {
  beforeEach(() => { stubStorage() })
  afterEach(() => vi.unstubAllGlobals())

  it('round-trips an id and clears it with null', () => {
    writeActiveConversationId(7)
    expect(readActiveConversationId()).toBe(7)

    writeActiveConversationId(null)
    expect(readActiveConversationId()).toBeNull()
  })

  it('treats junk in storage as no conversation', () => {
    const store = stubStorage()
    for (const raw of ['', 'abc', '0', '-3', '1.5']) {
      store.set(ACTIVE_CONVERSATION_KEY, raw)
      expect(readActiveConversationId(), raw).toBeNull()
    }
  })

  it('survives storage that throws (private mode)', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('denied') },
      setItem: () => { throw new Error('denied') },
      removeItem: () => { throw new Error('denied') },
    })
    expect(readActiveConversationId()).toBeNull()
    expect(() => writeActiveConversationId(3)).not.toThrow()
    expect(() => writeActiveConversationId(null)).not.toThrow()
  })
})

describe('storedMessagesBytes', () => {
  it('measures the transcript as the server does: UTF-8 JSON of the stored shape', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'héllo' },
      { role: 'assistant', content: 'hi', streaming: true },
    ]
    const expected = new TextEncoder().encode(JSON.stringify(toStoredMessages(messages))).length
    expect(storedMessagesBytes(messages)).toBe(expected)
  })

  it('counts image data URIs, so two large screenshots go over the cap', () => {
    const screenshot = `data:image/png;base64,${'A'.repeat(1_200_000)}`
    const messages: ChatMessage[] = [
      { role: 'user', content: 'first', images: [screenshot] },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'second', images: [screenshot] },
    ]
    expect(storedMessagesBytes(messages)).toBeGreaterThan(MAX_STORED_MESSAGES_BYTES)
    expect(storedMessagesBytes(messages.slice(0, 2))).toBeLessThan(MAX_STORED_MESSAGES_BYTES)
  })

  it('mirrors the server cap of 2 MiB', () => {
    expect(MAX_STORED_MESSAGES_BYTES).toBe(2 * 1024 * 1024)
  })
})

describe('requestHistory', () => {
  it('drops error bubbles so they never reach the model as assistant turns', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'first' },
      { role: 'assistant', isError: true, content: 'HTTP 502' },
      { role: 'user', content: 'second' },
    ]
    expect(requestHistory(messages)).toEqual([
      { role: 'user', content: 'first' },
      { role: 'user', content: 'second' },
    ])
  })

  it('keeps a partial answer but drops the error that cut it short', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: 'half an answer' },
      { role: 'assistant', isError: true, content: 'stream broke' },
    ]
    expect(requestHistory(messages).map(m => m.content)).toEqual(['q', 'half an answer'])
  })
})

describe('fusionReply', () => {
  const meta = { latency: 10, fusionPanel: [{ platform: 'groq', model: 'm', status: 'ok' as const }], fusionJudge: null }

  it('is a plain reply when the stream succeeds', () => {
    expect(fusionReply('answer', meta, null)).toEqual([{ role: 'assistant', content: 'answer', meta }])
  })

  it('is an error bubble, with the panel trace, when it fails before any answer', () => {
    expect(fusionReply('', meta, 'judge failed')).toEqual([
      { role: 'assistant', isError: true, content: 'judge failed', meta },
    ])
  })

  it('keeps a partial answer and adds a separate error bubble', () => {
    const reply = fusionReply('partial', meta, 'judge failed')
    expect(reply).toEqual([
      { role: 'assistant', content: 'partial', meta },
      { role: 'assistant', isError: true, content: 'judge failed' },
    ])
    expect(requestHistory(reply).map(m => m.content)).toEqual(['partial'])
  })
})
