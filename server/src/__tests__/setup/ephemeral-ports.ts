// Make `listen(0)` land on a port undici is willing to fetch.
//
// The route tests bind the app on an ephemeral port and fetch it. `listen(0)`
// asks the OS for any free port, and undici refuses to connect to a fixed list
// of well-known ones (its 'bad port' guard, inherited from the fetch spec).
// On Windows the ephemeral range starts at 49152, which keeps those ports out
// of reach — but nothing promises that on every platform, and a run of 511
// files binds ~1000 sockets, so the occasional collision is exactly the flake
// that shows up as `TypeError: fetch failed` with `Error: bad port` underneath.
//
// Rather than touch 160 test files, intercept the ephemeral bind: pick a port
// from the high range ourselves, skipping the blocked list, and retry on the
// one error that means 'someone else has it' (EADDRINUSE). A concrete port
// also means the caller's 'listening' handler cannot fire for a port that is
// about to be thrown away, which is what makes this safe to do behind their
// back. Every other listen() call, fixed ports included, passes straight
// through.
import net from 'node:net';

/** undici's badPorts: fetching any of these throws before a socket is opened. */
export const BAD_PORTS = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77,
  79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123,
  135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530,
  531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719,
  1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666,
  6667, 6668, 6669, 6679, 6697, 10080,
]);

const SAFE_MIN = 49152;
const SAFE_MAX = 60999;

export function pickFetchablePort(): number {
  const span = SAFE_MAX - SAFE_MIN + 1;
  for (let attempt = 0; attempt < 200; attempt++) {
    const port = SAFE_MIN + Math.floor(Math.random() * span);
    if (!BAD_PORTS.has(port)) return port;
  }
  return SAFE_MIN;
}

const realListen = net.Server.prototype.listen;

function isEphemeralPortRequest(value: unknown): boolean {
  if (value === 0) return true;
  return typeof value === 'object' && value !== null && (value as { port?: unknown }).port === 0;
}

net.Server.prototype.listen = function (this: net.Server, ...args: any[]) {
  if (!isEphemeralPortRequest(args[0])) {
    return realListen.apply(this, args as any);
  }

  const callback = [...args].reverse().find(arg => typeof arg === 'function') as (() => void) | undefined;
  const host = typeof args[1] === 'string' ? args[1] : undefined;
  const backlog = typeof args[1] === 'number' ? args[1] : typeof args[2] === 'number' ? args[2] : undefined;
  let attempts = 0;

  const bind = (): void => {
    const port = pickFetchablePort();
    const onError = (err: NodeJS.ErrnoException): void => {
      this.removeListener('error', onError);
      if ((err.code === 'EADDRINUSE' || err.code === 'EACCES') && attempts++ < 50) {
        bind();
        return;
      }
      // Nothing left to try: fail the way an unhandled listen error would,
      // so the test file reports the real cause instead of hanging.
      process.nextTick(() => { throw err; });
    };
    this.once('error', onError);
    realListen.call(this, port, host, backlog, () => {
      this.removeListener('error', onError);
      callback?.call(this);
    });
  };

  bind();
  return this;
} as typeof realListen;
