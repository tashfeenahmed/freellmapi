import http from 'node:http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const electron = vi.hoisted(() => ({
  handler: null as null | ((request: Request) => Promise<Response>),
  ipc: new Map<string, (event: unknown, arg: unknown) => void>(),
  created: null as null | ((event: unknown, contents: unknown) => void),
  session: {} as { protocol?: unknown },
  netFetch: vi.fn(async () => new Response('from the network')),
}));
vi.mock('electron', () => {
  electron.session.protocol = { handle: (_scheme: string, fn: typeof electron.handler) => { electron.handler = fn; } };
  return {
    app: { on: (_name: string, fn: typeof electron.created) => { electron.created = fn; } },
    ipcMain: { on: (name: string, fn: (event: unknown, arg: unknown) => void) => electron.ipc.set(name, fn) },
    net: { fetch: electron.netFetch },
    session: { defaultSession: electron.session },
  };
});
const { serveDashboardInProcess, usesInProcessDashboard } = await import('../dashboard-transport.js');

const BASE = 'http://127.0.0.1:31415';
const ask = (path: string, id?: string) =>
  electron.handler!(new Request(BASE + path, id ? { headers: { 'x-freeapi-request-id': id } } : {}));
const outcome = async (answer: Promise<Response>) => ((await answer).type === 'error' ? 'stopped' : 'answered');

describe('usesInProcessDashboard', () => {
  it('is on for Windows only, unless support asks otherwise', () => {
    expect(usesInProcessDashboard('win32', undefined)).toBe(true);
    expect(usesInProcessDashboard('darwin', undefined)).toBe(false);
    expect(usesInProcessDashboard('linux', undefined)).toBe(false);
    expect(usesInProcessDashboard('win32', 'tcp')).toBe(false);
    expect(usesInProcessDashboard('darwin', 'memory')).toBe(true);
  });
});

describe('serveDashboardInProcess', () => {
  const closed: string[] = [];
  beforeEach(() => {
    closed.length = 0;
    serveDashboardInProcess(http.createServer((req, res) => {
      res.on('close', () => { if (!res.writableFinished) closed.push(req.url!); });
      if (!req.url!.startsWith('/hang')) res.end(`answered ${req.url}`);
    }), 31415);
  });

  it('answers the dashboard itself and sends any other address to the network', async () => {
    expect(await (await ask('/api/ping')).text()).toBe('answered /api/ping');
    expect(electron.netFetch).not.toHaveBeenCalled();
    const other = await electron.handler!(new Request('http://127.0.0.1:9999/x'));
    expect(await other.text()).toBe('from the network');
    expect(electron.netFetch).toHaveBeenCalledWith(expect.anything(), { bypassCustomProtocolHandlers: true });
  });

  it('stops exactly the request the page names', async () => {
    const one = outcome(ask('/hang/1', 'one'));
    const two = outcome(ask('/hang/2', 'two'));
    await new Promise((r) => setTimeout(r, 20));
    electron.ipc.get('freeapi:cancel-request')!({}, 'one');
    expect(await one).toBe('stopped');
    await vi.waitFor(() => expect(closed).toEqual(['/hang/1']));
    electron.ipc.get('freeapi:cancel-request')!({}, undefined);
    electron.ipc.get('freeapi:cancel-request')!({}, null);
    expect(closed).toEqual(['/hang/1']);
    electron.ipc.get('freeapi:cancel-request')!({}, 'two');
    expect(await two).toBe('stopped');
  });

  it('stops everything still waiting when the window goes away', async () => {
    const listeners = new Map<string, () => void>();
    const on = (name: string, fn: () => void) => listeners.set(name, fn);
    electron.created!({}, { session: electron.session, once: on, on });
    const waiting = outcome(ask('/hang/3'));
    await new Promise((r) => setTimeout(r, 20));
    listeners.get('destroyed')!();
    expect(await waiting).toBe('stopped');
    await vi.waitFor(() => expect(closed).toEqual(['/hang/3']));
  });
});
