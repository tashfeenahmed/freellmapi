// SSE keep-alive pings for the uncommitted streaming window (#1642).
//
// The streaming routes hold every byte — headers included — until the first
// real text token, so a reasoning model can leave the wire silent for 30-180s
// while it thinks. Clients with a time-to-first-byte watchdog (Claude Code's
// stream-idle timeout is the reference case) abort during that window, the
// router logs "client disconnected mid-attempt", and the user reruns the turn.
//
// Each streaming pump starts an interval (STREAM_KEEPALIVE_MS, default 15s,
// 0 = off) that emits a content-free keep-alive frame while the attempt is in
// flight. On the OpenAI surfaces that is a bare SSE comment line
// (`: keepalive`), which every spec-compliant parser ignores; on the
// Anthropic surface it is the protocol's own `ping` event. SSE comments the
// upstream sends (e.g. a provider's "processing" heartbeat) are forwarded the
// same way.
//
// The invariant this preserves: the ping carries NO content, so nothing the
// client can act on has been sent. A ping flushes the SSE headers, but an
// attempt that dies after one still fails over (Bug 6): the next attempt
// answers on the same SSE stream, and if every attempt fails the error goes
// out as an SSE error frame. "Committed" means content was sent, never just a
// ping, so a ping also leaves the retry budget armed. What a ping does fix is
// the X-Routed-Via header to the attempt that sent it.
//
// Pings keep firing on a committed-but-silent stream too (upstream stalled
// mid-reasoning), which is also useful: an idle upstream no longer looks
// different from an idle connection at the client either way, but the extra
// bytes stop the client from killing a stream that is merely slow.
const MIN_KEEPALIVE_MS = 1000;
export const DEFAULT_KEEPALIVE_MS = 15_000;

/**
 * The keep-alive interval in ms, parsed from STREAM_KEEPALIVE_MS.
 * Unset / empty / non-numeric / negative → 15000 (default, Bug 6); 0 → off.
 * Positive values are clamped to a 1s floor: a sub-second ping interval just
 * burns bandwidth and adds SSE frames no client asked for.
 */
export function streamKeepaliveMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.STREAM_KEEPALIVE_MS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_KEEPALIVE_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_KEEPALIVE_MS;
  if (n === 0) return 0;
  return Math.max(MIN_KEEPALIVE_MS, Math.floor(n));
}

/**
 * One ping function for the interval and for forwarded upstream SSE comments
 * (Bug 6). A no-op when keep-alive is off or the attempt is over, and
 * throttled to one ping per second so an upstream that sends comments in a
 * burst cannot flood the client. A throw from `write` (dead socket)
 * propagates so the interval stops; the comment hook guards itself.
 */
export function keepalivePinger(
  intervalMs: number,
  isDone: () => boolean,
  write: () => void,
  now: () => number = Date.now,
): () => void {
  let last = -Infinity;
  return () => {
    if (intervalMs <= 0 || isDone()) return;
    const t = now();
    if (t - last < MIN_KEEPALIVE_MS) return;
    last = t;
    write();
  };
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
