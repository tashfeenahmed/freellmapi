// Opt-in keep-alive for the pre-content streaming wait window (#1642, #2217).
//
// Streaming routes hold real payload until the model's first usable token so
// a failing attempt can still fail over to another provider. Reasoning models
// can leave the wire silent for 15-180s while they think, which trips clients
// and local HTTP proxies that enforce a short response-header or idle timeout
// (e.g. 15s in #2217, Claude Code's stream-idle watchdog in #1642).
//
// Off by default (0) so slow failures keep returning non-200 HTTP status codes
// and Retry-After headers. Set STREAM_KEEPALIVE_MS=10000 (the recommended
// value, well below 15s) to enable. While a streaming request is waiting for
// its first real content, a request-scoped interval flushes the streaming
// transport headers (HTTP 200 + Content-Type):
// - SSE routes (OpenAI Chat/Completions, Responses, Gemini SSE): emits
//   `: keepalive\n\n` comments every interval until commit.
// - Anthropic `/v1/messages`: emits native `event: ping` frames until commit.
// - Non-SSE formats (Ollama NDJSON, Gemini JSON-array): flushes HTTP 200
//   headers once via res.flushHeaders() with NO body keep-alive bytes, then
//   stops the timer so hand-rolled parsers never see synthetic frames.
//
// The timer stops immediately at the commit point (when real content starts
// flowing), so fast streams remain byte-for-byte identical for their entire
// duration regardless of how long they run.
//
// Because keep-alive frames carry no model content, provider failover before
// the first real token STILL works after early headers are sent. Only when
// all routes fail (or a non-retryable / unexpected error hits) after early
// headers does the route close the stream with a protocol-valid in-stream error.
export const RECOMMENDED_STREAM_KEEPALIVE_MS = 10_000;
const MIN_KEEPALIVE_MS = 1000;

/**
 * The keep-alive interval in ms, parsed from STREAM_KEEPALIVE_MS.
 * Unset / empty / 0 / negative / non-numeric / non-finite → 0 (off, default).
 * Positive values are clamped to a 1s floor: a sub-second ping interval just
 * burns bandwidth and adds frames no client asked for.
 */
export function streamKeepaliveMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.STREAM_KEEPALIVE_MS;
  if (raw === undefined || raw.trim() === '') return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.max(MIN_KEEPALIVE_MS, Math.floor(n));
}

/**
 * Start the keep-alive interval for one stream attempt.
 *
 * - `intervalMs` ≤ 0 disables the feature: no timer is created and the
 *   returned stop function is a no-op.
 * - `isDone` is polled at every tick: once the attempt has finished (response
 *   ended, failed over, or errored), the timer stops itself.
 * - `keepalive` runs on each tick and must write a content-free frame. It is
 *   expected to commit the response first if it has not been committed yet.
 *   Throwing (dead socket) stops the timer without surfacing anything —
 *   the pump's own error paths notice the broken connection.
 *
 * Returns the stop function; call it when the stream ends. Idempotent.
 */
export function startStreamKeepalive(
  intervalMs: number,
  isDone: () => boolean,
  keepalive: () => void,
): () => void {
  if (intervalMs <= 0) return () => {};
  const timer = setInterval(() => {
    if (isDone()) { stop(); return; }
    try {
      keepalive();
    } catch {
      stop();
    }
  }, intervalMs);
  // Never hold the process open for a ping that outlived its request.
  if (typeof timer.unref === 'function') timer.unref();
  function stop(): void {
    clearInterval(timer);
  }
  return stop;
}
