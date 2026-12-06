import { describe, it, expect } from 'vitest';
import http from 'node:http';
import { BAD_PORTS, pickFetchablePort } from '../setup/ephemeral-ports.js';

// Guards the setup file that redirects listen(0): the point is that a port the
// suite can actually fetch is chosen, and that the caller's callback still runs.
describe('ephemeral test ports', () => {
  it('never picks a port undici refuses', () => {
    for (let i = 0; i < 500; i++) {
      const port = pickFetchablePort();
      expect(BAD_PORTS.has(port)).toBe(false);
      expect(port).toBeGreaterThanOrEqual(49152);
      expect(port).toBeLessThanOrEqual(60999);
    }
  });

  it('binds a fetchable port and still calls the listening callback', async () => {
    const server = http.createServer((_req, res) => { res.end('ok'); });
    await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', () => resolve()); });
    try {
      const port = (server.address() as { port: number }).port;
      expect(BAD_PORTS.has(port)).toBe(false);
      const res = await fetch(`http://127.0.0.1:${port}/`);
      expect(await res.text()).toBe('ok');
    } finally {
      await new Promise<void>(resolve => { server.close(() => resolve()); });
    }
  });
});
