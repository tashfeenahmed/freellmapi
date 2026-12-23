// Pre-flight sizing for the Playground's inference requests.
//
// An over-limit body is rejected by body-parser BEFORE routing: no fallback
// attempt, no analytics row, and nothing the page could explain beyond a bare
// 413. The Playground replays the whole transcript on every turn — including
// every historical image as a base64 data URI — so a vision conversation
// grows into that ceiling a turn at a time with no warning on the way.
// Measuring the bytes we are about to send lets the composer warn first and
// refuse second, naming the real numbers instead of the opaque rejection.
//
// UTF-8 bytes, not string length: JSON.stringify returns UTF-16 code units,
// and a CJK transcript or an emoji is 2-4 bytes per character on the wire.
// This is the same count Content-Length carries and the same one body-parser
// compares against its limit, so the page and the server agree exactly rather
// than approximately.

/** Fraction of the limit at which the composer starts warning. */
export const PAYLOAD_WARN_FRACTION = 0.85

export type PayloadStatus = 'ok' | 'warn' | 'over'

/** Exact UTF-8 byte length of an already-serialised body. */
export function serializedBytes(payload: string): number {
  return new TextEncoder().encode(payload).byteLength
}

/**
 * Serialise once and measure that string, so the number reported is the number
 * of bytes actually sent. Callers pass `payload` straight to fetch rather than
 * re-stringifying — a second stringify could differ (key order is stable, but
 * re-running it on a mutated object would not be the measured body).
 */
export function measureRequestBody(body: unknown): { payload: string; bytes: number } {
  const payload = JSON.stringify(body)
  return { payload, bytes: serializedBytes(payload) }
}

/**
 * How full the body is, as a fraction of the limit. Null when the limit is
 * unknown — an older server without /api/settings/limits, or a failed fetch.
 */
export function payloadFraction(bytes: number, limitBytes: number | null | undefined): number | null {
  if (typeof limitBytes !== 'number' || !Number.isFinite(limitBytes) || limitBytes <= 0) return null
  return bytes / limitBytes
}

/**
 * Severity for a measured body.
 *
 * An unknown limit is always 'ok': the server still enforces the real ceiling,
 * so the worst case without it is the 413 we had before this module — far
 * better than refusing a request the server would have accepted. Fail open.
 */
export function payloadStatus(bytes: number, limitBytes: number | null | undefined): PayloadStatus {
  const fraction = payloadFraction(bytes, limitBytes)
  if (fraction === null) return 'ok'
  if (fraction > 1) return 'over'
  return fraction >= PAYLOAD_WARN_FRACTION ? 'warn' : 'ok'
}

/**
 * Human size for the payload messages, in BINARY units — the same base the
 * ceiling is configured in (REQUEST_BODY_LIMIT_MB * 1024 * 1024). The decimal
 * formatter in attachments.ts renders that 25MB ceiling as "26.2 MB", which
 * reads as a bug in a sentence whose whole job is to quote the limit back.
 * Kept separate rather than changed there: attachment messages describe file
 * sizes, which the OS reports in decimal, and those are not these.
 */
export function formatPayloadSize(bytes: number): string {
  const mib = bytes / (1024 * 1024)
  if (mib >= 1) return `${Math.round(mib * 10) / 10} MB`
  return `${Math.round(bytes / 1024)} KB`
}
