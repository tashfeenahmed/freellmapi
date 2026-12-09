// Process-level safety net for late network transport errors (fork-validated:
// jasnoorgill's safe-fetch / process-safety-net).
//
// The failure this guards against: undici resolves `fetch()` and we move on, but
// the underlying HTTP/2 / TLS socket is later reset by a CDN edge (CloudFront,
// Cloudflare) AFTER the response was handed off. undici emits that late error on
// a stream with no listener, Node escalates it to an `uncaughtException`, and —
// with no handler installed — the whole proxy exits 1. For a gateway whose entire
// job is uptime in front of flaky free-tier providers, a third party closing a
// socket must never take the process down.
//
// Design: swallow ONLY a tight allowlist of transport-error codes/messages, and
// preserve Node's default fail-fast (exit 1) for every other uncaughtException,
// so genuine bugs still surface loudly. An unhandledRejection is different: it
// is one stray promise, not a corrupted stack, and exiting on it drops every
// open stream of every connected agent at once. So by default a rejection is
// logged and the process keeps serving; the gateway's own abort/timeout errors
// are dropped quietly. FREELLMAPI_EXIT_ON_UNHANDLED_REJECTION=true restores the
// old exit-1 behaviour for rejections. The classifiers are pure functions so
// they can be unit-tested without registering global handlers.

const TRANSPORT_ERROR_CODES = new Set([
  // Node socket-level codes
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE',
  'EAI_AGAIN', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EADDRNOTAVAIL',
  // undici codes (the late-error culprits)
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT', 'UND_ERR_ABORTED',
]);

const TRANSPORT_MESSAGE_HINTS = [
  'fetch failed', 'other side closed', 'socket hang up', 'terminated',
  'premature close', 'econnreset', 'request aborted',
];

// undici wraps the real socket error in `err.cause`; sometimes nested further.
// Walk the cause chain (bounded, cycle-safe) collecting codes and messages.
interface ErrorLink {
  code?: string;
  message?: string;
  name?: string;
  /** Set by newClientAbortError / newHedgeAbortError (lib/error-classify.ts). */
  gatewayAbort?: boolean;
}

function walkErrorChain(err: unknown): ErrorLink[] {
  const out: ErrorLink[] = [];
  let cur: any = err;
  const seen = new Set<unknown>();
  for (let depth = 0; cur && typeof cur === 'object' && depth < 6; depth++) {
    if (seen.has(cur)) break;
    seen.add(cur);
    out.push({
      code: typeof cur.code === 'string' ? cur.code : undefined,
      message: typeof cur.message === 'string' ? cur.message : undefined,
      name: typeof cur.name === 'string' ? cur.name : undefined,
      gatewayAbort: cur.clientAbort === true || cur.hedgeAbort === true,
    });
    cur = cur.cause;
  }
  return out;
}

// Messages of the aborts the gateway raises itself (lib/error-classify.ts),
// matched as a fallback for errors that lost their marker property.
const GATEWAY_ABORT_MESSAGE_HINTS = [
  'client disconnected', 'fallback time budget expired', 'upstream request canceled',
];
const ABORT_ERROR_NAMES = new Set(['AbortError', 'TimeoutError']);

/** Pure: true for an abort or timeout the gateway caused on purpose (client
 *  hung up, time budget expired, AbortSignal fired). These are expected
 *  outcomes of cancelling a request, never a reason to stop the process. */
export function isGatewayAbortError(err: unknown): boolean {
  if (err == null) return false;
  const links = walkErrorChain(err);
  if (links.some(l => l.gatewayAbort || (l.name !== undefined && ABORT_ERROR_NAMES.has(l.name)))) return true;
  const joined = links.map(l => l.message ?? '').join(' | ').toLowerCase();
  return GATEWAY_ABORT_MESSAGE_HINTS.some(h => joined.includes(h));
}

/** Pure: true when the error is a recoverable network transport failure that
 *  should not crash the process (vs. a programming bug, which should). */
export function isTransportError(err: unknown): boolean {
  if (err == null) return false;
  const links = walkErrorChain(err);
  for (const { code } of links) {
    if (code && TRANSPORT_ERROR_CODES.has(code)) return true;
  }
  const joined = links.map(l => l.message ?? '').join(' | ').toLowerCase();
  return TRANSPORT_MESSAGE_HINTS.some(h => joined.includes(h));
}

/** `swallow`: expected noise, process continues. `logged`: a real error that
 *  was logged in full while the process keeps running. `fatal`: exit 1. */
export type ProcessErrorDecision = 'swallow' | 'logged' | 'fatal';

/** Pure: swallow transport errors, treat everything else as fatal. */
export function classifyProcessError(err: unknown): 'swallow' | 'fatal' {
  return isTransportError(err) ? 'swallow' : 'fatal';
}

function describeError(err: unknown): string {
  const links = walkErrorChain(err);
  const code = links.find(l => l.code)?.code;
  const message = links.find(l => l.message)?.message;
  return code ? `${code} (${message ?? 'no message'})` : (message ?? String(err));
}

export interface SafetyNetHooks {
  log?: (...args: unknown[]) => void;
  exit?: (code: number) => void;
  /** Set false to skip registering process.on() handlers (e.g. in test environments
   *  or runtimes that do not expose a Node process). Default: true. */
  hasProcessHooks?: boolean;
  /** Exit 1 on an unhandledRejection that is not a transport or gateway-abort
   *  error (the pre-#bug7 behaviour). Default false: log it and keep serving.
   *  installProcessSafetyNet reads FREELLMAPI_EXIT_ON_UNHANDLED_REJECTION when
   *  this is not given. */
  exitOnUnhandledRejection?: boolean;
}

/** Pure: parse the FREELLMAPI_EXIT_ON_UNHANDLED_REJECTION value. */
export function parseExitOnUnhandledRejection(raw: string | undefined): boolean {
  const v = raw?.trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'yes';
}

/** Decide and act on a process-level error. Returns the decision so callers and
 *  tests can assert behavior. `fatal` exits 1 (preserving Node's default
 *  fail-fast); `swallow` and `logged` log and let the process continue. */
export function handleProcessError(
  kind: 'uncaughtException' | 'unhandledRejection',
  err: unknown,
  hooks: SafetyNetHooks = {},
): ProcessErrorDecision {
  const log = hooks.log ?? console.error;
  const decision = classifyProcessError(err);
  // A write that hit a closed pipe is swallowed WITHOUT logging: when the pipe
  // is our own stdout/stderr, logging it writes to that same dead pipe, which
  // raises the next EPIPE — and every one of those lines is also persisted to
  // server_logs. That loop ran at thousands of rows a second.
  if (decision === 'swallow' && isBrokenPipeWrite(err)) return 'swallow';
  if (decision === 'swallow') {
    log(`[safety-net] swallowed transient ${kind}: ${describeError(err)}`);
    return 'swallow';
  }
  if (kind === 'unhandledRejection') {
    if (isGatewayAbortError(err)) {
      log(`[safety-net] ignored ${kind} from a cancelled request: ${describeError(err)}`);
      return 'swallow';
    }
    if (!hooks.exitOnUnhandledRejection) {
      log(`[safety-net] ${kind} (logged, process kept running):`, err);
      return 'logged';
    }
  }
  log(`[safety-net] fatal ${kind}:`, err);
  (hooks.exit ?? process.exit)(1);
  return 'fatal';
}

/** Pure: true for a write that failed because the reading end of the pipe is gone. */
export function isBrokenPipeWrite(err: unknown): boolean {
  const e = err as { code?: unknown; syscall?: unknown } | null;
  return !!e && typeof e === 'object' && e.code === 'EPIPE' && e.syscall === 'write';
}

// Codes a stdio stream emits once whatever was reading it has gone away.
const DEAD_STDIO_CODES = new Set(['EPIPE', 'EOF', 'ERR_STREAM_DESTROYED']);

/**
 * Give stdout/stderr an 'error' listener. Without one, a stream error — the
 * terminal closed, or the process that started us with piped output exited —
 * is escalated to an uncaughtException on every later console write. A dead
 * console is not a reason to crash or to log, so those codes are dropped and
 * anything else is rethrown to keep the fail-fast contract.
 */
export function guardStdio(streams: NodeJS.EventEmitter[] = [process.stdout, process.stderr]): void {
  for (const stream of streams) {
    stream.on('error', (err: { code?: string }) => {
      if (err && typeof err.code === 'string' && DEAD_STDIO_CODES.has(err.code)) return;
      throw err;
    });
  }
}

let installed = false;

/** Install the global handlers once. Idempotent. Call as early as possible at
 *  boot (before the server starts taking traffic). Pass `hasProcessHooks: false`
 *  to skip handler registration without changing other hook behaviour. */
export function installProcessSafetyNet(hooks: SafetyNetHooks = {}): void {
  if (installed) return;
  installed = true;
  if (hooks.hasProcessHooks === false) return;
  const resolved: SafetyNetHooks = {
    ...hooks,
    exitOnUnhandledRejection: hooks.exitOnUnhandledRejection
      ?? parseExitOnUnhandledRejection(process.env.FREELLMAPI_EXIT_ON_UNHANDLED_REJECTION),
  };
  guardStdio();
  process.on('uncaughtException', (err) => handleProcessError('uncaughtException', err, resolved));
  process.on('unhandledRejection', (reason) => handleProcessError('unhandledRejection', reason, resolved));
}
