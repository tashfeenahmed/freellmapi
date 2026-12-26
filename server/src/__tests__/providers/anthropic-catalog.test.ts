import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OpenAICompatProvider, isAnthropicEndpoint } from '../../providers/openai-compat.js';
import { discoverEndpointModels } from '../../services/model-discovery.js';
import { stubPublicDns } from '../helpers/dns.js';

// A custom endpoint at https://api.anthropic.com/v1 chats through Anthropic's
// OpenAI-compatible /chat/completions, but GET /v1/models is a native route:
// without `anthropic-version` it answers 400, so health, discovery and the
// scheduled custom-model sync all failed for it.

const ANTHROPIC_BASE = 'https://api.anthropic.com/v1';

// The shape Anthropic's GET /v1/models returns: `type: "model"`, an id, a
// display name and cursor fields next to `data`.
const anthropicCatalog = {
  data: [
    { type: 'model', id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', created_at: '2026-11-01T00:00:00Z' },
    { type: 'model', id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5', created_at: '2026-10-01T00:00:00Z' },
  ],
  has_more: false,
  first_id: 'claude-opus-5-5',
  last_id: 'claude-sonnet-5-5',
};

interface Captured {
  url: string;
  headers: Record<string, string>;
}

function upstream(body: unknown, status = 200): Captured[] {
  const calls: Captured[] = [];
  vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    calls.push({ url: String(url), headers: { ...((init as any)?.headers ?? {}) } });
    const text = JSON.stringify(body);
    return new Response(text, { status, headers: { 'content-type': 'application/json' } });
  });
  return calls;
}

beforeEach(() => stubPublicDns());

afterEach(() => {
  vi.restoreAllMocks();
});

describe('isAnthropicEndpoint', () => {
  it('matches only Anthropic’s own API host', () => {
    expect(isAnthropicEndpoint('https://api.anthropic.com/v1')).toBe(true);
    expect(isAnthropicEndpoint('https://API.ANTHROPIC.COM/v1/')).toBe(true);
    expect(isAnthropicEndpoint('https://anthropic.com/v1')).toBe(false);
    expect(isAnthropicEndpoint('https://api.anthropic.com.example.org/v1')).toBe(false);
    expect(isAnthropicEndpoint('https://api.anthropic.com.evil.test/v1')).toBe(false);
    expect(isAnthropicEndpoint('https://evil.test/api.anthropic.com/v1')).toBe(false);
    expect(isAnthropicEndpoint('https://api.anthropic.com@evil.test/v1')).toBe(false);
    expect(isAnthropicEndpoint('https://evil.test/v1?host=api.anthropic.com')).toBe(false);
    expect(isAnthropicEndpoint('https://xapi.anthropic.com/v1')).toBe(false);
    expect(isAnthropicEndpoint('https://relay.example.com/anthropic/v1')).toBe(false);
    expect(isAnthropicEndpoint('not a url')).toBe(false);
  });
});

describe('Anthropic catalog headers', () => {
  it('sends anthropic-version and a full page limit on model discovery', async () => {
    const calls = upstream(anthropicCatalog);
    const models = await discoverEndpointModels(ANTHROPIC_BASE, 'sk-ant-test');

    expect(models.map(m => m.id)).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5']);
    // Chat models: `type: "model"` must not read as a media or embedding kind,
    // or the scheduled sync would skip every Claude model.
    expect(models.every(m => m.kind === undefined)).toBe(true);

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${ANTHROPIC_BASE}/models?limit=1000`);
    expect(calls[0].headers['anthropic-version']).toBe('2023-06-01');
    expect(calls[0].headers.Authorization).toBe('Bearer sk-ant-test');
    // x-api-key is Anthropic's documented auth header for its native routes.
    expect(calls[0].headers['x-api-key']).toBe('sk-ant-test');
  });

  it('sends anthropic-version on the health check too', async () => {
    const calls = upstream(anthropicCatalog);
    const provider = new OpenAICompatProvider({ platform: 'custom', name: 'Anthropic', baseUrl: ANTHROPIC_BASE });

    await expect(provider.validateKey('sk-ant-test')).resolves.toBe(true);
    expect(calls[0].headers['anthropic-version']).toBe('2023-06-01');
    expect(calls[0].headers['x-api-key']).toBe('sk-ant-test');
  });

  it('keeps modelsUrl bare, since callers strip /models off it', () => {
    const provider = new OpenAICompatProvider({ platform: 'custom', name: 'Anthropic', baseUrl: ANTHROPIC_BASE });
    expect(provider.modelsUrl).toBe(`${ANTHROPIC_BASE}/models`);
  });

  it('leaves every other endpoint unchanged', async () => {
    const calls = upstream({ object: 'list', data: [{ id: 'gpt-4o-mini', object: 'model' }] });
    await discoverEndpointModels('https://api.openai.com/v1', 'sk-test');

    expect(calls[0].url).toBe('https://api.openai.com/v1/models');
    expect(calls[0].headers['anthropic-version']).toBeUndefined();
    expect(calls[0].headers['x-api-key']).toBeUndefined();
  });

  it('does not add the header to chat completions', async () => {
    const calls = upstream({
      id: 'x', object: 'chat.completion', created: 1, model: 'claude-opus-5-5',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
    const provider = new OpenAICompatProvider({ platform: 'custom', name: 'Anthropic', baseUrl: ANTHROPIC_BASE });

    await provider.chatCompletion('sk-ant-test', [{ role: 'user', content: 'hi' }], 'claude-opus-5-5');
    expect(calls[0].headers['anthropic-version']).toBeUndefined();
    expect(calls[0].headers['x-api-key']).toBeUndefined();
  });
});
