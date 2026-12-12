import { describe, it, expect } from 'vitest'
import {
  PAYLOAD_WARN_FRACTION,
  formatPayloadSize,
  measureRequestBody,
  payloadFraction,
  payloadStatus,
  serializedBytes,
} from './payload-size'

describe('serializedBytes', () => {
  it('counts UTF-8 bytes, not UTF-16 code units', () => {
    expect(serializedBytes('abc')).toBe(3)
    // 2 bytes each in UTF-8, 1 UTF-16 unit each — .length would say 3.
    expect(serializedBytes('áéí')).toBe(6)
    // CJK: 3 bytes each.
    expect(serializedBytes('会話')).toBe(6)
    // A surrogate pair: 4 bytes in UTF-8, 2 UTF-16 units. This is the case
    // that makes string length wrong in BOTH directions, so measuring it is
    // the whole reason this helper exists.
    expect('🦀'.length).toBe(2)
    expect(serializedBytes('🦀')).toBe(4)
  })

  it('agrees with Buffer, which is what body-parser counts', () => {
    const sample = 'plain, café, 会話, 🦀, مرحبا'
    expect(serializedBytes(sample)).toBe(Buffer.byteLength(sample, 'utf8'))
  })

  it('measures a base64 data URI at one byte per character', () => {
    const dataUrl = `data:image/png;base64,${'A'.repeat(1_000)}`
    expect(serializedBytes(dataUrl)).toBe(dataUrl.length)
  })
})

describe('measureRequestBody', () => {
  it('returns the serialised payload alongside its own byte count', () => {
    const { payload, bytes } = measureRequestBody({ messages: [{ role: 'user', content: 'hi' }] })
    expect(payload).toBe('{"messages":[{"role":"user","content":"hi"}]}')
    expect(bytes).toBe(serializedBytes(payload))
    expect(bytes).toBe(Buffer.byteLength(payload, 'utf8'))
  })

  it('counts the multi-byte content inside the envelope', () => {
    const ascii = measureRequestBody({ content: 'aa' })
    const wide = measureRequestBody({ content: '会話' })
    // Same JSON shape, same character count; 4 more bytes on the wire.
    expect(wide.payload.length).toBe(ascii.payload.length)
    expect(wide.bytes - ascii.bytes).toBe(4)
  })
})

describe('payloadFraction', () => {
  it('is null for every shape of unknown limit', () => {
    expect(payloadFraction(100, null)).toBeNull()
    expect(payloadFraction(100, undefined)).toBeNull()
    expect(payloadFraction(100, 0)).toBeNull()
    expect(payloadFraction(100, -1)).toBeNull()
    expect(payloadFraction(100, Number.NaN)).toBeNull()
    expect(payloadFraction(100, Number.POSITIVE_INFINITY)).toBeNull()
  })

  it('reports how full the body is', () => {
    expect(payloadFraction(50, 100)).toBe(0.5)
    expect(payloadFraction(200, 100)).toBe(2)
  })
})

describe('payloadStatus boundaries', () => {
  const limit = 1_000
  const atFraction = (f: number) => payloadStatus(Math.round(limit * f), limit)

  it('stays quiet below the warning threshold', () => {
    expect(atFraction(0)).toBe('ok')
    expect(atFraction(0.5)).toBe('ok')
    expect(atFraction(PAYLOAD_WARN_FRACTION - 0.01)).toBe('ok')
  })

  it('warns from the threshold up to and including the limit', () => {
    expect(atFraction(PAYLOAD_WARN_FRACTION)).toBe('warn')
    expect(atFraction(0.99)).toBe('warn')
    // Exactly at the limit is still accepted by body-parser, so it must warn
    // rather than block: `limit` is the largest body that gets through.
    expect(payloadStatus(limit, limit)).toBe('warn')
  })

  it('blocks only past the limit', () => {
    expect(payloadStatus(limit + 1, limit)).toBe('over')
    expect(atFraction(2)).toBe('over')
  })

  it('fails OPEN when the limit is unknown', () => {
    // An older server without /api/settings/limits, or a failed fetch. The
    // server still enforces the real ceiling; refusing here would block
    // requests it would have accepted.
    expect(payloadStatus(Number.MAX_SAFE_INTEGER, null)).toBe('ok')
    expect(payloadStatus(Number.MAX_SAFE_INTEGER, undefined)).toBe('ok')
  })

  it('quotes the ceiling back in the units it is configured in', () => {
    // REQUEST_BODY_LIMIT_MB is multiplied by 1024*1024, so the default has to
    // read as "25 MB". A decimal formatter says 26.2 MB, which looks like the
    // page disagrees with the documented default.
    expect(formatPayloadSize(25 * 1024 * 1024)).toBe('25 MB')
    expect(formatPayloadSize(2 * 1024 * 1024)).toBe('2 MB')
    expect(formatPayloadSize(1024)).toBe('1 KB')
    expect(formatPayloadSize(0)).toBe('0 KB')
    // One decimal place, and KB below a megabyte.
    expect(formatPayloadSize(Math.round(1.25 * 1024 * 1024))).toBe('1.3 MB')
    expect(formatPayloadSize(512 * 1024)).toBe('512 KB')
  })

  it('tracks the configured limit rather than a hardcoded default', () => {
    const body = measureRequestBody({ messages: [{ role: 'user', content: 'x'.repeat(4_096) }] })
    // Over a 1KB ceiling (the shape the server test pins), well under 25MB.
    expect(payloadStatus(body.bytes, 1_024)).toBe('over')
    expect(payloadStatus(body.bytes, 25 * 1_024 * 1_024)).toBe('ok')
  })
})
