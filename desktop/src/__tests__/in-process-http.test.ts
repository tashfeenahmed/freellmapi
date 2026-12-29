import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchInProcess } from '../in-process-http.js';
import { isLoopbackRequest } from '../../../server/src/lib/loopback.js';

const servers: http.Server[] = [];
function serve(handler: http.RequestListener): http.Server {
  const server = http.createServer(handler);
  servers.push(server);
  return server;
}
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

const BASE = 'http://127.0.0.1:31415';
const readBody = async (req: http.IncomingMessage) => {
  const parts: Buffer[] = [];
  for await (const part of req) parts.push(part as Buffer);
  return Buffer.concat(parts);
};

describe('fetchInProcess', () => {
  it('answers without the server listening on any port', async () => {
    const server = serve((req, res) => res.end(`${req.method} ${req.url} ${req.headers.host}`));
    const res = await fetchInProcess(server, new Request(`${BASE}/assets/app.js?v=1`));
    expect(server.listening).toBe(false);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('GET /assets/app.js?v=1 127.0.0.1:31415');
  });

  it('counts as this machine, so key reveal still works in the window (#786)', async () => {
    const server = serve((req, res) => res.end(String(isLoopbackRequest(req))));
    expect(await (await fetchInProcess(server, new Request(BASE))).text()).toBe('true');
  });

  it('sends status, repeated headers and errors through, but no hop-by-hop header', async () => {
    const server = serve((_req, res) => {
      res.writeHead(418, 'Teapot', [['set-cookie', 'a=1'], ['set-cookie', 'b=2'], ['x-one', '1'], ['connection', 'close']] as never);
      res.end('no');
    });
    const res = await fetchInProcess(server, new Request(BASE));
    expect([res.status, res.statusText, res.headers.get('x-one'), res.headers.get('connection')]).toEqual([418, 'Teapot', '1', null]);
    expect(res.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
  });

  it('never asks for a compressed body', async () => {
    const server = serve((req, res) => res.end(String(req.headers['accept-encoding'])));
    const res = await fetchInProcess(server, new Request(BASE, { headers: { 'accept-encoding': 'gzip, br' } }));
    expect(await res.text()).toBe('undefined');
  });

  it('handles answers without a body', async () => {
    const server = serve((req, res) => { res.statusCode = req.method === 'HEAD' ? 200 : 304; res.end(); });
    expect((await fetchInProcess(server, new Request(BASE))).status).toBe(304);
    expect((await fetchInProcess(server, new Request(BASE, { method: 'HEAD' }))).status).toBe(200);
  });

  it('carries a 25 MB upload and a 25 MB download unchanged', async () => {
    const big = Buffer.alloc(25 * 1024 * 1024, 'freellmapi');
    const server = serve(async (req, res) => res.end(await readBody(req)));
    const res = await fetchInProcess(server, new Request(BASE, { method: 'POST', body: big }));
    expect(Buffer.from(await res.arrayBuffer()).equals(big)).toBe(true);
  });

  it('streams: each piece arrives before the next one is written', async () => {
    let next = () => {};
    const server = serve(async (_req, res) => {
      for (const word of ['one', 'two', 'three']) {
        res.write(word);
        await new Promise<void>((resolve) => { next = resolve; });
      }
      res.end();
    });
    const reader = (await fetchInProcess(server, new Request(BASE))).body!.getReader();
    for (const word of ['one', 'two', 'three']) {
      expect(new TextDecoder().decode((await reader.read()).value)).toBe(word);
      next();
    }
    expect((await reader.read()).done).toBe(true);
  });

  it('tells the server when the reader stops, so it can stop the provider call', async () => {
    const closed = vi.fn();
    const server = serve((_req, res) => { res.on('close', closed); res.write('first'); });
    const reader = (await fetchInProcess(server, new Request(BASE))).body!.getReader();
    await reader.read();
    await reader.cancel();
    await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(1));
  });

  it('tells the server when the request is aborted before any answer', async () => {
    const closed = vi.fn();
    const abort = new AbortController();
    const server = serve((_req, res) => { res.on('close', closed); abort.abort(); });
    await expect(fetchInProcess(server, new Request(BASE, { signal: abort.signal }))).rejects.toThrow('aborted');
    await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(1));
  });

  it('rejects, rather than hangs, when the server drops the connection', async () => {
    const server = serve((req) => req.socket.destroy());
    await expect(fetchInProcess(server, new Request(BASE))).rejects.toThrow();
  });

  it('does not disturb requests that come in over TCP', async () => {
    const server = serve((_req, res) => res.end('ok'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const tcp = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const answers = await Promise.all([fetch(tcp), fetchInProcess(server, new Request(BASE)), fetch(tcp)]);
    expect(await Promise.all(answers.map((r) => r.text()))).toEqual(['ok', 'ok', 'ok']);
  });
});
