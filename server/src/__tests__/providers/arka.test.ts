import { describe, expect, it } from 'vitest';
import { getProvider } from '../../providers/index.js';
import { AUTH_JSON_PROVIDER_MAP, detectPlatform } from '../../lib/key-parser.js';

describe('Arka API provider registration', () => {
  it('registers as an OpenAI-compatible provider at the documented base URL', () => {
    const provider = getProvider('arka') as unknown as { platform: string; baseUrl: string };
    expect(provider).toBeDefined();
    expect(provider.platform).toBe('arka');
    expect(provider.baseUrl).toBe('https://api.builditomi.com/v1');
  });

  it('allows 180s because high reasoning efforts can take over a minute', () => {
    const provider = getProvider('arka') as unknown as { timeoutMs: number };
    expect(provider.timeoutMs).toBe(180_000);
  });

  it('resolves from the .env prefix', () => {
    expect(detectPlatform('ARKA_')).toBe('arka');
  });

  it('resolves from auth.json aliases', () => {
    for (const alias of ['arka', 'builditomi']) {
      expect(AUTH_JSON_PROVIDER_MAP[alias]).toBe('arka');
    }
  });
});
