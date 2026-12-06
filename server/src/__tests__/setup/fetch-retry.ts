// Retry the one transport error that means 'the ephemeral port, not the app'.
//
// Route tests bind the Express app to port 0, fetch it, and close it. Two
// things about that are timing-sensitive and neither is about the code under
// test: undici refuses a handful of well-known ports, and a listener closed
// without awaiting the close can still be tearing down when the next suite
// connects. Both surface as a bare `TypeError: fetch failed`, so a suite that
// is green on its own fails once the whole run has 500 files competing for
// sockets. Retry that error twice against a loopback URL with a short backoff:
// a genuinely unreachable app still fails (three attempts, ~75 ms), and nothing
// else is touched — aborts, mocks and real outbound calls pass straight through.
const realFetch = globalThis.fetch;
const LOOPBACK = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):/;

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function isPortHiccup(err: unknown): boolean {
  return /fetch failed/i.test(String((err as Error)?.message ?? ''));
}

const fetchWithRetry = function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const retriable = LOOPBACK.test(urlOf(input));
  const attempt = (n: number): Promise<Response> =>
    realFetch.call(globalThis, input as any, init).catch((err: unknown) => {
      if (!retriable || n >= 2 || !isPortHiccup(err)) throw err;
      return new Promise<void>(resolve => setTimeout(resolve, 25 * (n + 1)))
        .then(() => attempt(n + 1));
    });
  return attempt(0);
};

globalThis.fetch = fetchWithRetry as typeof fetch;
