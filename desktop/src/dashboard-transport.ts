// Which way the dashboard window reaches the server. See in-process-http.ts for
// why Windows does not use the network for it.
import type { Server } from 'node:http';
import { app, ipcMain, net, session } from 'electron';
import { fetchInProcess } from './in-process-http.js';

/** FREEAPI_DASHBOARD_TRANSPORT (`memory` or `tcp`) overrides the choice, for support and tests. */
export function usesInProcessDashboard(
  platform: NodeJS.Platform,
  override: string | undefined = process.env.FREEAPI_DASHBOARD_TRANSPORT,
): boolean {
  if (override === 'memory') return true;
  if (override === 'tcp') return false;
  return platform === 'win32';
}

/** Set by client/src/lib/cancellable-fetch.ts, so that Stop can name its request. */
const REQUEST_ID_HEADER = 'x-freeapi-request-id';

/**
 * Answer the dashboard's own requests in memory. The address stays
 * http://127.0.0.1:<port>, so the page keeps its saved settings and its origin,
 * and every other client still connects over TCP.
 */
export function serveDashboardInProcess(server: Server, port: number): void {
  const origin = `http://127.0.0.1:${port}`;
  // Electron cancels the body of an answer the page no longer wants, but says
  // nothing when the page gives up BEFORE the answer starts. Without this, Stop
  // would leave the provider call running and using quota.
  const waiting = new Map<AbortController, string | null>();

  session.defaultSession.protocol.handle('http', async (request) => {
    if (new URL(request.url).origin !== origin) {
      return net.fetch(request, { bypassCustomProtocolHandlers: true });
    }
    const controller = new AbortController();
    waiting.set(controller, request.headers.get(REQUEST_ID_HEADER));
    try {
      return await fetchInProcess(server, request, controller.signal);
    } catch (err) {
      // Electron logs what a handler throws. Nobody waits for a stopped request.
      if (controller.signal.aborted) return Response.error();
      throw err;
    } finally {
      waiting.delete(controller);
    }
  });

  ipcMain.on('freeapi:cancel-request', (_event, id: unknown) => {
    for (const [controller, requestId] of waiting) if (requestId !== null && requestId === id) controller.abort();
  });
  // A page that is gone waits for nothing: the window closed or crashed.
  app.on('web-contents-created', (_event, contents) => {
    const cancelAll = () => { for (const controller of waiting.keys()) controller.abort(); };
    if (contents.session !== session.defaultSession) return;
    contents.once('destroyed', cancelAll);
    contents.on('render-process-gone', cancelAll);
  });
}
