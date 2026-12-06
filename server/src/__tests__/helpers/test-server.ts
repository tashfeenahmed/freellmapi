// One-shot HTTP request against an Express app on an ephemeral port.
//
// Route tests used to `app.listen(0)` + `fetch` inline. Two things about that
// are flaky, and both surface as an opaque `TypeError: fetch failed`:
//   1. undici refuses to fetch a handful of well-known ports (its bad-port
//      list). `listen(0)` is normally safe because those ports sit below the
//      ephemeral range, but nothing guarantees it across platforms.
//   2. closing the listener without awaiting the close let a retry land on a
//      socket the OS was still tearing down.
// This helper listens, fetches, always awaits the close, and retries the two
// transport errors that mean 'the port, not the app'.
import type { Express } from 'express';

// Subset of undici's badPorts that can plausibly be handed out by listen(0).
const BAD_PORTS = new Set([
  2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
  6669, 6679, 6697, 10080,
]);

export interface TestResponse {
  status: number;
  /** Parsed JSON body, or null when the response was not JSON. */
  body: any;
  text: string;
  headers: Headers;
}

interface ListenResult {
  port: number;
  close: () => Promise<void>;
}

async function listen(app: Express): Promise<ListenResult> {
  // A bad port is unrecoverable for undici, so pick another one up front.
  for (let attempt = 0; attempt < 10; attempt++) {
    const server = app.listen(0, '127.0.0.1');
    if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
    const port = (server.address() as any).port as number;
    const close = () => new Promise<void>(resolve => { server.close(() => resolve()); });
    if (!BAD_PORTS.has(port)) return { port, close };
    await close();
  }
  throw new Error('could not bind a fetchable ephemeral port');
}

function isTransportHiccup(err: unknown): boolean {
  const cause = (err as any)?.cause;
  const code = String(cause?.code ?? '');
  const message = String(cause?.message ?? (err as any)?.message ?? '');
  return code === 'ECONNREFUSED' || code === 'EADDRINUSE' || /bad port/i.test(message);
}

export async function fetchApp(
  app: Express,
  path: string,
  init: RequestInit = {},
): Promise<TestResponse> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    const { port, close } = await listen(app);
    try {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, init);
      const text = await res.text();
      let body: any = null;
      try { body = text ? JSON.parse(text) : null; } catch { body = null; }
      return { status: res.status, body, text, headers: res.headers };
    } catch (err) {
      lastError = err;
      if (!isTransportHiccup(err)) throw err;
    } finally {
      await close();
    }
  }
  throw lastError;
}
