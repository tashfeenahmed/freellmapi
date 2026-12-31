import { afterEach, describe, expect, it, vi } from 'vitest';
import { getProvider } from '../../providers/index.js';

// The router's /models is public and answers 200 to any key, so the key check
// has to ask the Hub who the token belongs to (#2772).
describe('HuggingFace Router key check', () => {
  afterEach(() => vi.restoreAllMocks());
  const provider = getProvider('huggingface')!;

  it('asks whoami-v2 with the key, not the public /models', async () => {
    const fetchSpy = vi.spyOn(global, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ type: 'user', name: 'someone' }), { status: 200 }));
    expect(await provider.validateKey('hf_good')).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(String(url)).toBe('https://huggingface.co/api/whoami-v2');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer hf_good');
  });

  it('rejects a token the Hub does not know', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Invalid username or password.' }), { status: 401 }));
    expect(await provider.validateKey('hf_bad')).toMatchObject({ valid: false });
  });

  it('does not reject a key when the Hub rate-limits the check', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValueOnce(new Response('', { status: 429 }));
    expect(await provider.validateKey('hf_good')).toBe(true);
  });
});
