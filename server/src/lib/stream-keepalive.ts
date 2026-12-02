// SSE keep-alive pings for the streaming wait window (#1642, #2217).
//
// Streaming routes hold real payload until the model's first usable token so
// a failing attempt can still fail over to another provider. Reasoning models
// can leave the wire silent for 15-180s while they think, which trips clients
// and local HTTP proxies that enforce a short response-header or idle timeout
// (e.g. 15s in #2217, Claude Code's stream-idle watchdog in #1642).
//
// Enabled by default at 10s (well below 15s); set STREAM_KEEPALIVE_MS=0 to
// disable. While a streaming request is waiting, a request-scoped interval
// flushes the streaming transport headers (200 OK + Content-Type) and emits a
// content-free keep-alive frame:
// - OpenAI Chat/Completions, Responses, Gemini SSE: `: keepalive\n\n` comment
// - Anthropic `/v1/messages`: native `event: ping` frame
// - Ollama `/api/chat`, `/api/generate`: empty-delta NDJSON frame (`done: false`)
// - Gemini JSON-array stream: JSON whitespace (` `) inside the open `[` array
//
// Because keep-alive frames carry no model content, provider failover before
// the first real token STILL works after early headers are sent. Only when
// all routes fail (or a non-retryable error hits) after early headers does
// the route close the stream with a protocol-appropriate in-stream error.
//
// Pings keep firing on a committed-but-silent stream too (upstream stalled
// mid-reasoning), stopping clients from killing a stream that is merely slow.
export const DEFAULT_STREAM_KEEPALIVE_MS = 10_000;
const MIN_KEEPALIVE_MS = 1000;

/**
 * The keep-alive interval in ms, parsed from STREAM_KEEPALIVE_MS.
 * Unset / empty / non-numeric / non-finite → DEFAULT_STREAM_KEEPALIVE_MS (10s).
 * 0 or negative → 0 (feature off).
 * Positive values are clamped to a 1s floor: a sub-second ping interval just
 * burns bandwidth and adds frames no client asked for.
 */
export function streamKeepaliveMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.STREAM_KEEPALIVE_MS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_STREAM_KEEPALIVE_MS;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_STREAM_KEEPALIVE_MS;
  if (n <= 0) return 0;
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
