import { afterEach, describe, expect, it, vi } from 'vitest';
import { getProvider } from '../../providers/index.js';
import { parseKeysFromFile } from '../../lib/key-parser.js';

const provider = getProvider('mixlayer')!;
const route = 'qwen/qwen3.5-4b-free';
const messages = [{ role: 'user' as const, content: 'Hi' }];
const reply = (model: string, usage = {}) => Response.json({ model, choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }], usage });
afterEach(() => vi.restoreAllMocks());

describe('Mixlayer', () => {
  it('recognizes the environment key and rejects a bad key on the model list', async () => {
    expect(JSON.stringify(parseKeysFromFile('MIXLAYER_API_KEY=sk_mxl_12345678901234567890', '.env'))).toContain('"mixlayer"');
    const f = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ data: [] })).mockResolvedValueOnce(Response.json({}, { status: 401 }));
    expect(await provider.validateKey('k')).toBe(true);
    expect(String(f.mock.calls[0]![0])).toBe('https://mixlayer.ai/v1/models');
    expect(await provider.validateKey('k')).not.toBe(true);
  });

  it('only sends models with the -free suffix', async () => {
    const f = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => reply(route));
    for (const id of ['qwen/qwen3.5-397b', 'qwen/qwen3.5-4b', 'auto', route + '\n', route + '/x', 'qwen/x?m=-free']) {
      await expect(provider.chatCompletion('k', messages, id)).rejects.toMatchObject({ status: 400 });
      await expect(provider.streamChatCompletion('k', messages, id).next()).rejects.toMatchObject({ status: 400 });
    }
    expect(f).not.toHaveBeenCalled();
    await provider.chatCompletion('k', messages, route);
    expect(String(f.mock.calls[0]![0])).toBe('https://mixlayer.ai/v1/chat/completions');
    expect(f.mock.calls[0]![1]?.redirect).toBe('error');
  });

  it('refuses an answer from another model or one with a cost', async () => {
    const f = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(reply('qwen/qwen3.5-397b'));
    await expect(provider.chatCompletion('k', messages, route)).rejects.toThrow('unexpected model');
    f.mockResolvedValueOnce(reply(route, { charge: { cost: '0.001' } }));
    await expect(provider.chatCompletion('k', messages, route)).rejects.toThrow('cost');
    f.mockResolvedValueOnce(reply(route, { charge: { cost: '0' } }));
    await expect(provider.chatCompletion('k', messages, route)).resolves.toBeTruthy();
  });
});
