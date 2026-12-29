// Windows can lose messages between two programs on the same computer. With the
// BBR2 congestion provider and the default large loopback MTU, a 127.0.0.1
// connection opens and delivers one small message, and the next one never
// arrives (#2660, #2567). The dashboard does not use the network on Windows
// (dashboard-transport.ts), but coding tools have to, so say in the log what is
// wrong. This sends real messages instead of reading `netsh`, whose output is
// translated and which cannot tell whether the setting does harm.
import net from 'node:net';

export type LoopbackState = 'ok' | 'stalls' | 'blocked';

const ROUND_TRIPS = 4;

/** `stalls`: messages stop on an open connection. `blocked`: not even one gets through. */
export function checkLoopback(
  timeoutMs = 5_000,
  onConnection: (socket: net.Socket) => void = (socket) => socket.pipe(socket),
): Promise<LoopbackState> {
  return new Promise((resolve) => {
    let answers = 0;
    let client: net.Socket | undefined;
    const sockets: net.Socket[] = [];
    const server = net.createServer((socket) => {
      sockets.push(socket);
      socket.on('error', () => {});
      onConnection(socket);
    });
    const finish = (state: LoopbackState) => {
      clearTimeout(timer);
      client?.destroy();
      for (const socket of sockets) socket.destroy();
      server.close();
      resolve(state);
    };
    const failed = () => finish(answers > 0 ? 'stalls' : 'blocked');
    const timer = setTimeout(failed, timeoutMs);
    server.once('error', failed);
    server.listen(0, '127.0.0.1', () => {
      client = net.connect((server.address() as net.AddressInfo).port, '127.0.0.1', () => client!.write('x'));
      client.on('error', failed);
      client.on('data', () => {
        answers += 1;
        if (answers === ROUND_TRIPS) finish('ok');
        else client!.write('x');
      });
    });
  });
}

/** One line in freeapi.log. Nothing on the computer is changed. */
export async function logLoopbackState(check: () => Promise<LoopbackState> = checkLoopback): Promise<void> {
  let state = await check();
  // A computer that is busy starting up can be slow once.
  if (state !== 'ok') state = await check();
  if (state === 'ok') {
    console.log('[loopback] connections inside this computer work');
  } else if (state === 'stalls') {
    console.warn(
      '[loopback] Windows loses messages on 127.0.0.1, so coding tools can hang when they call FreeLLMAPI. ' +
        'Fix: docs/en/troubleshooting/01-common-issues.md, "Windows: localhost connections stall"',
    );
  } else {
    console.warn('[loopback] no connection to 127.0.0.1 gets through; a firewall or security program may block it');
  }
}
