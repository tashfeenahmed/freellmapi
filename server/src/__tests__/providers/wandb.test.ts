import { describe, expect, it } from 'vitest';
import { getProvider } from '../../providers/index.js';
import { AUTH_JSON_PROVIDER_MAP, detectPlatform } from '../../lib/key-parser.js';

describe('W&B Inference provider registration', () => {
  it('registers as an OpenAI-compatible provider', () => {
    const provider = getProvider('wandb');
    expect(provider).toBeDefined();
    expect(provider!.platform).toBe('wandb');
  });

  it('points at the documented OpenAI-compatible base URL', () => {
    const provider = getProvider('wandb') as unknown as { baseUrl: string; timeoutMs?: number };
    expect(provider.baseUrl).toBe('https://api.inference.wandb.ai/v1');
  });

  it('keeps the default 60s request timeout', () => {
    const provider = getProvider('wandb') as unknown as { timeoutMs: number };
    expect(provider.timeoutMs).toBe(60_000);
  });

  it('resolves from .env prefixes', () => {
    expect(detectPlatform('WANDB_V1_')).toBe('wandb');
  });

  it('resolves from auth.json aliases', () => {
    expect(AUTH_JSON_PROVIDER_MAP.wandb).toBe('wandb');
  });
});