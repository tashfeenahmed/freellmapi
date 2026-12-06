// Retry the one transport error that means 'the ephemeral port, not the app'.
//
// Route tests bind the Express app to port 0, fetch it, and close it. Two
// things about that are timing-sensitive and neither is about the code under
// test: undici refuses a handful of well-known ports, and a listener closed
// without awaiting the close can still be tearing down when the next suite
// connects. Both surface as a bare `TypeError: fetch failed` (with the socket
// error on `cause`), so a suite that is green on its own fails once the whole
// run has 500 files competing for sockets. Retry that error against a loopback
// URL with a short backoff: a genuinely unreachable app still fails, and nothing
// else is touched — aborts, mocks and real outbound calls pass straight through.
//
// Five attempts and ~1.5 s of backoff in the worst case: the observed failures
// were bursts of two or three suites at once, so two retries at 75 ms were not
// always enough to outlive the teardown that caused the refusal.
const realFetch = globalThis.fetch;
const LOOPBACK = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):/;
const BACKOFF_MS = [50, 150, 400, 900];
const SOCKET_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED']);

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function isPortHiccup(err: unknown): boolean {
  // `bad port` is deterministic — the server is already bound there, so another
  // attempt cannot help. setup/ephemeral-ports.ts is what keeps it from happening.
  const cause = (err as { cause?: { message?: unknown } })?.cause;
  if (/bad port/i.test(String(cause?.message ?? ''))) return false;
  if (/fetch failed/i.test(String((err as Error)?.message ?? ''))) return true;
  const code = (err as { cause?: { code?: unknown } })?.cause?.code;
  return typeof code === 'string' && SOCKET_CODES.has(code);
}

const fetchWithRetry = function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const retriable = LOOPBACK.test(urlOf(input));
  const attempt = (n: number): Promise<Response> =>
    realFetch.call(globalThis, input as any, init).catch((err: unknown) => {
      if (!retriable || n >= BACKOFF_MS.length || !isPortHiccup(err)) throw err;
      return new Promise<void>(resolve => setTimeout(resolve, BACKOFF_MS[n]))
        .then(() => attempt(n + 1));
    });
  return attempt(0);
};

globalThis.fetch = fetchWithRetry as typeof fetch;
