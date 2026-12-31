import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';

describe('test network guard', () => {
  it('refuses a public address without a request, also after a mock is restored', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('mocked'));
    expect(await (await fetch('https://api.groq.com/openai/v1/models')).text()).toBe('mocked');
    spy.mockRestore();
    for (const target of ['https://api.groq.com/openai/v1/models', new URL('http://example.com/'), new Request('https://example.com/')]) {
      await expect(fetch(target)).rejects.toMatchObject({ message: 'fetch failed', cause: { code: 'ENOTFOUND' } });
    }
  });

  it('still reaches a server on this machine', async () => {
    const server = createServer((_req, res) => res.end('local'));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe('local');
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
});
