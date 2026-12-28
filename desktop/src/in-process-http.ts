// Talk to the bundled server without a network connection.
//
// Some Windows PCs have a broken loopback. With the BBR2 congestion provider,
// which "TCP optimizer" tools switch on, and Windows' default large loopback
// MTU, the second small message on any 127.0.0.1 connection never arrives. The
// dashboard then asks for its files, some of them never come, and the window
// stays black (#2477, #2567, #2660). Reproduced on Windows Server 2025, build
// 26100.
//
// The server runs in this process, so the dashboard window needs no TCP at all:
// Node lets an http.Server take any Duplex stream as a connection, and
// stream.duplexPair() makes two connected ones in memory. Everything above the
// socket (Express, auth, streaming, uploads) stays the same.
//
// Free of electron imports, so it is tested on any OS.
import http from 'node:http';
import { Duplex, Readable, duplexPair } from 'node:stream';

/** Connection-level headers: they describe one hop and must not be passed on. */
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade']);
const NO_BODY_STATUS = new Set([101, 204, 205, 304]);

/** The server's end of the pair, with the parts of net.Socket that it reads. */
function asLocalSocket(stream: Duplex): Duplex {
  const noop = () => stream;
  return Object.assign(stream, {
    // This is the machine's own user, exactly like the 127.0.0.1 peer it
    // replaces: lib/loopback.ts and the rate limiter read these.
    remoteAddress: '127.0.0.1',
    remoteFamily: 'IPv4',
    localAddress: '127.0.0.1',
    setTimeout: noop,
    setNoDelay: noop,
    setKeepAlive: noop,
    ref: noop,
    unref: noop,
  });
}

function requestHeaders(request: Request): Record<string, string> {
  const headers: Record<string, string> = {};
  request.headers.forEach((value, name) => {
    if (!HOP_BY_HOP.has(name)) headers[name] = value;
  });
  headers.host = new URL(request.url).host;
  // Compression saves nothing inside one process, and Chromium does not unpack
  // the body of a response that did not come from its own network stack.
  delete headers['accept-encoding'];
  return headers;
}

function responseHeaders(res: http.IncomingMessage): Headers {
  const headers = new Headers();
  for (let i = 0; i < res.rawHeaders.length; i += 2) {
    const name = res.rawHeaders[i]!;
    if (!HOP_BY_HOP.has(name.toLowerCase())) headers.append(name, res.rawHeaders[i + 1]!);
  }
  return headers;
}

/**
 * Answer a fetch Request from `server`, which must live in this process. The
 * returned body streams, and cancelling it (or aborting `signal`) closes the
 * connection, so the server sees a client that went away.
 */
export function fetchInProcess(
  server: http.Server,
  request: Request,
  signal: AbortSignal = request.signal,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const [clientSide, serverSide] = duplexPair();
    const url = new URL(request.url);
    const req = http.request({
      method: request.method,
      path: url.pathname + url.search,
      headers: requestHeaders(request),
      createConnection: () => clientSide,
    });
    // Neither end tells the other when it is destroyed, as a real socket would.
    clientSide.once('close', () => serverSide.destroy());
    serverSide.once('close', () => clientSide.destroy());
    serverSide.on('error', () => {});

    const abort = () => req.destroy(new Error('The request was aborted'));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    req.once('close', () => signal.removeEventListener('abort', abort));

    req.once('error', reject);
    req.once('response', (res) => {
      const status = res.statusCode ?? 502;
      const init = { status, statusText: res.statusMessage, headers: responseHeaders(res) };
      if (NO_BODY_STATUS.has(status) || request.method === 'HEAD') {
        res.resume();
        resolve(new Response(null, init));
        return;
      }
      resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, init));
    });

    server.emit('connection', asLocalSocket(serverSide));
    if (request.body) {
      const body = Readable.fromWeb(request.body as Parameters<typeof Readable.fromWeb>[0]);
      body.once('error', (err) => req.destroy(err));
      body.pipe(req);
    } else {
      req.end();
    }
  });
}
