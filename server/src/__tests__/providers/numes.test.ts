import { afterEach, describe, expect, it, vi } from 'vitest';
import { getProvider } from '../../providers/index.js';
import { parseKeysFromFile } from '../../lib/key-parser.js';

const provider = getProvider('numes');
const route = 'maker/model:free';
const messages = [{ role: 'user' as const, content: 'Hi' }];
const choice = { index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' };
const collect = async (id: string) => {
  const events = [];
  for await (const event of provider.streamChatCompletion('test', messages, id)) events.push(event);
  return events;
};
afterEach(() => vi.restoreAllMocks());

describe('Numes', () => {
  it('recognizes environment keys and checks the authenticated key endpoint', async () => {
    expect(JSON.stringify(parseKeysFromFile('NUMES_API_KEY=sk-numes-v1-123456789012345678901234567890', '.env'))).toContain('"numes"');
    const f = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data: {} }));
    expect(await provider.validateKey('test')).toBe(true);
    expect(String(f.mock.calls[0][0])).toBe('https://api.numes.ai/api/v1/key');
    expect(f.mock.calls[0][1]?.redirect).toBe('error');
  });

  it('only dispatches explicit free routes', async () => {
    const f = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ model: route, choices: [choice], usage: { cost: 0 } }));
    for (const id of ['maker/model', 'maker/model:free:paid', 'maker/model?x=:free', 'auto', 'maker/model:free\n']) {
      await expect(provider.chatCompletion('test', messages, id)).rejects.toThrow(':free');
      await expect(collect(id)).rejects.toThrow(':free');
    }
    expect(f).not.toHaveBeenCalled();
    await provider.chatCompletion('test', messages, route);
    const [url, init] = f.mock.calls[0];
    expect(String(url)).toBe('https://api.numes.ai/api/v1/chat/completions');
    expect(JSON.parse(String(init?.body)).model).toBe(route);
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test');
  });

  it('rejects substitutions and charges', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ model: 'other', choices: [choice] }))
      .mockResolvedValueOnce(Response.json({ model: route, choices: [choice], usage: { cost: 1 } }));
    await expect(provider.chatCompletion('test', messages, route)).rejects.toThrow('unexpected model');
    await expect(provider.chatCompletion('test', messages, route)).rejects.toThrow('cost');
  });

  it('checks streaming identity and completion', async () => {
    const sse = (model: string, finish: string | null) => new Response('data: ' + JSON.stringify({
      model, choices: [{ index: 0, delta: { content: 'OK' }, finish_reason: finish }],
    }) + '\n\ndata: [DONE]\n\n');
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(sse('other', 'stop'))
      .mockResolvedValueOnce(sse(route, null)).mockResolvedValueOnce(sse(route, 'stop'));
    await expect(collect(route)).rejects.toThrow('unexpected model');
    await expect(collect(route)).rejects.toThrow('Incomplete');
    await expect(collect(route)).resolves.toHaveLength(1);
  });
});
