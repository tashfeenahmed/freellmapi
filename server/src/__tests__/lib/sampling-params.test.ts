import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  pickSamplingParams,
  extendedBodyParams,
  supportedParametersFor,
  supportedParametersForPlatforms,
  normalizeReasoningEffort,
  extractExtendedReasoningEffort,
  supportsExtendedReasoningEffort,
  EXTENDED_SAMPLING_KEYS,
  REASONING_EFFORTS,
  EXTENDED_REASONING_EFFORTS,
} from '../../lib/sampling-params.js';
import { OpenAICompatProvider } from '../../providers/openai-compat.js';

describe('pickSamplingParams', () => {
  it('forwards set values and skips undefined/null (#200 explicit-null tolerance)', () => {
    expect(pickSamplingParams({
      seed: 42,
      top_k: 50,
      presence_penalty: 0.5,
      frequency_penalty: null,
      logit_bias: undefined,
      logprobs: true,
      top_logprobs: 5,
    })).toEqual({ seed: 42, top_k: 50, presence_penalty: 0.5, logprobs: true, top_logprobs: 5 });
  });

  it('drops response_format {type:"text"} (the default; some providers 400 on it)', () => {
    expect(pickSamplingParams({ response_format: { type: 'text' } })).toEqual({});
    expect(pickSamplingParams({ response_format: { type: 'json_object' } }))
      .toEqual({ response_format: { type: 'json_object' } });
  });

  it('keeps a full json_schema response_format intact', () => {
    const rf = { type: 'json_schema', json_schema: { name: 'answer', strict: true, schema: { type: 'object' } } };
    expect(pickSamplingParams({ response_format: rf })).toEqual({ response_format: rf });
  });

  it('returns {} for an empty body', () => {
    expect(pickSamplingParams({})).toEqual({});
  });
});

describe('extendedBodyParams (per-platform policy)', () => {
  const allSet = {
    top_k: 40, min_p: 0.05, seed: 7, presence_penalty: 1, frequency_penalty: -1,
    repetition_penalty: 1.1, logit_bias: { '50256': -100 }, logprobs: true, top_logprobs: 3,
    response_format: { type: 'json_object' as const },
    reasoning_effort: 'medium' as const,
  };

  it('forwards everything for platforms without a policy', () => {
    const body = extendedBodyParams('cerebras', allSet);
    expect(Object.keys(body).sort()).toEqual([...EXTENDED_SAMPLING_KEYS].sort());
  });

  it('mistral: renames seed to random_seed and drops the unsupported set', () => {
    const body = extendedBodyParams('mistral', allSet);
    expect(body.random_seed).toBe(7);
    expect(body).not.toHaveProperty('seed');
    for (const k of ['top_k', 'min_p', 'repetition_penalty', 'logit_bias', 'logprobs', 'top_logprobs']) {
      expect(body).not.toHaveProperty(k);
    }
    expect(body.presence_penalty).toBe(1);
    expect(body.response_format).toEqual({ type: 'json_object' });
  });

  it('groq: drops the logprobs family, keeps seed and response_format', () => {
    const body = extendedBodyParams('groq', allSet);
    expect(body).not.toHaveProperty('logprobs');
    expect(body).not.toHaveProperty('top_logprobs');
    expect(body).not.toHaveProperty('logit_bias');
    expect(body.seed).toBe(7);
    expect(body.response_format).toEqual({ type: 'json_object' });
  });

  it('radeon: keeps only documented knobs and clamps reasoning to the shared roster', () => {
    const body = extendedBodyParams('radeon', { ...allSet, reasoning_effort: 'high' });
    for (const k of ['top_k', 'min_p', 'seed', 'repetition_penalty', 'logit_bias', 'logprobs', 'top_logprobs']) {
      expect(body).not.toHaveProperty(k);
    }
    expect(body.presence_penalty).toBe(1);
    expect(body.frequency_penalty).toBe(-1);
    expect(body.response_format).toEqual({ type: 'json_object' });
    expect(body.reasoning_effort).toBe('medium');
  });

  it('radeon: downgrades unsupported JSON Schema output to JSON-object mode', () => {
    const schema = { type: 'json_schema' as const, json_schema: { name: 'answer', schema: { type: 'object' } } };
    expect(extendedBodyParams('radeon', { response_format: schema }).response_format)
      .toEqual({ type: 'json_object' });
  });

  it('aihorde: drops the entire extended set', () => {
    expect(extendedBodyParams('aihorde', allSet)).toEqual({});
  });

  it('returns {} for undefined options and for options with nothing set', () => {
    expect(extendedBodyParams('groq', undefined)).toEqual({});
    expect(extendedBodyParams('groq', {})).toEqual({});
  });
});

describe('supportedParametersFor / supportedParametersForPlatforms', () => {
  it('advertises the base set minus the platform droplist', () => {
    const groq = supportedParametersFor('groq');
    expect(groq).toContain('seed');
    expect(groq).toContain('response_format');
    expect(groq).not.toContain('logprobs');
    expect(groq).not.toContain('logit_bias');
  });

  it('appends tool params only for tool-capable models', () => {
    expect(supportedParametersFor('groq', { tools: true })).toContain('tools');
    expect(supportedParametersFor('groq', { tools: false })).not.toContain('tools');
  });

  it('intersects across a unify group\'s platforms', () => {
    const both = supportedParametersForPlatforms(['groq', 'mistral']);
    // groq drops logprobs; mistral drops top_k — neither survives the intersection.
    expect(both).not.toContain('logprobs');
    expect(both).not.toContain('top_k');
    // seed survives both (mistral renames it on the wire but honors it).
    expect(both).toContain('seed');
    // single platform = its own list
    expect(supportedParametersForPlatforms(['groq'])).toEqual(supportedParametersFor('groq'));
  });
});

describe('reasoning_effort (request-side reasoning control)', () => {
  it('pickSamplingParams forwards the flat field and drops explicit null', () => {
    expect(pickSamplingParams({ reasoning_effort: 'low' })).toEqual({ reasoning_effort: 'low' });
    expect(pickSamplingParams({ reasoning_effort: null })).toEqual({});
  });

  it('tolerates the object form: reasoning:{effort} resolves to reasoning_effort', () => {
    expect(pickSamplingParams({ reasoning: { effort: 'high' } })).toEqual({ reasoning_effort: 'high' });
  });

  it('flat reasoning_effort wins over the object form on conflict', () => {
    expect(pickSamplingParams({ reasoning_effort: 'low', reasoning: { effort: 'high' } }))
      .toEqual({ reasoning_effort: 'low' });
  });

  it('object form without a usable effort is ignored (never forwarded as-is)', () => {
    expect(pickSamplingParams({ reasoning: null })).toEqual({});
    expect(pickSamplingParams({ reasoning: {} })).toEqual({});
    expect(pickSamplingParams({ reasoning: { effort: null } })).toEqual({});
  });

  it('forwarded verbatim on openai-compat platforms without a droplist entry', () => {
    expect(extendedBodyParams('groq', { reasoning_effort: 'medium' }).reasoning_effort).toBe('medium');
    expect(extendedBodyParams('cerebras', { reasoning_effort: 'none' }).reasoning_effort).toBe('none');
  });

  it('stripped for platforms with no support (never 400s a strict upstream)', () => {
    for (const platform of ['mistral', 'cohere', 'cloudflare', 'aihorde']) {
      expect(extendedBodyParams(platform, { reasoning_effort: 'high' })).not.toHaveProperty('reasoning_effort');
    }
  });

  it('a request without the knob sends nothing new (default behavior unchanged)', () => {
    expect(extendedBodyParams('groq', { seed: 1 })).toEqual({ seed: 1 });
    expect(pickSamplingParams({ seed: 1 })).toEqual({ seed: 1 });
  });

  it('advertised in supported_parameters only where it is forwarded', () => {
    expect(supportedParametersFor('groq')).toContain('reasoning_effort');
    expect(supportedParametersFor('cerebras')).toContain('reasoning_effort');
    expect(supportedParametersFor('mistral')).not.toContain('reasoning_effort');
    expect(supportedParametersFor('cohere')).not.toContain('reasoning_effort');
  });
});

describe('reasoning.max_tokens -> thinking_budget (#2028)', () => {
  it('resolves the OpenRouter-style budget into thinking_budget', () => {
    expect(pickSamplingParams({ reasoning: { max_tokens: 4096 } })).toEqual({ thinking_budget: 4096 });
    expect(pickSamplingParams({ reasoning_effort: 'high', reasoning: { max_tokens: 2048 } }))
      .toEqual({ reasoning_effort: 'high', thinking_budget: 2048 });
    expect(pickSamplingParams({ reasoning: { effort: 'low', max_tokens: 0 } }))
      .toEqual({ reasoning_effort: 'low', thinking_budget: 0 });
  });

  it('drops anything but a non-negative integer instead of failing the request', () => {
    for (const bad of [-1, 1.5, '4096', null, Number.NaN, Number.POSITIVE_INFINITY, {}]) {
      expect(pickSamplingParams({ reasoning: { max_tokens: bad } })).toEqual({});
    }
  });

  it('is never put on an OpenAI-compatible wire', () => {
    for (const platform of ['groq', 'cerebras', 'openrouter', 'custom', 'radeon']) {
      const wire = extendedBodyParams(platform, { reasoning_effort: 'medium', thinking_budget: 4096 });
      expect(wire).not.toHaveProperty('thinking_budget');
      expect(wire).not.toHaveProperty('reasoning');
    }
  });

  it('is not advertised as a new top-level parameter', () => {
    expect(supportedParametersFor('google')).not.toContain('thinking_budget');
  });
});

describe('reasoning_effort normalization (#619 — off-scale values must not 400)', () => {
  it('passes supported values through untouched, case/whitespace tolerant', () => {
    for (const effort of REASONING_EFFORTS) {
      expect(normalizeReasoningEffort(effort)).toBe(effort);
    }
    expect(normalizeReasoningEffort('  High ')).toBe('high');
  });

  it("clamps 'max' and its spellings to the top of the scale", () => {
    for (const alias of ['max', 'maximum', 'MAX', 'highest', 'ultra', 'xhigh', 'x-high']) {
      expect(normalizeReasoningEffort(alias)).toBe('high');
    }
  });

  it('clamps the other off-scale spellings to their nearest supported value', () => {
    expect(normalizeReasoningEffort('mid')).toBe('medium');
    expect(normalizeReasoningEffort('balanced')).toBe('medium');
    expect(normalizeReasoningEffort('min')).toBe('minimal');
    expect(normalizeReasoningEffort('lowest')).toBe('minimal');
    expect(normalizeReasoningEffort('off')).toBe('none');
    expect(normalizeReasoningEffort('disabled')).toBe('none');
  });

  it("drops model-managed modes and anything unrecognizable instead of failing", () => {
    for (const value of ['auto', 'adaptive', 'default', 'wat', '', 7, null, undefined, {}]) {
      expect(normalizeReasoningEffort(value)).toBeUndefined();
    }
  });

  it('pickSamplingParams clamps rather than forwarding an off-scale value', () => {
    expect(pickSamplingParams({ reasoning_effort: 'max' })).toEqual({ reasoning_effort: 'high', reasoning_effort_hint: 'max' });
    expect(pickSamplingParams({ reasoning: { effort: 'max' } })).toEqual({ reasoning_effort: 'high', reasoning_effort_hint: 'max' });
    expect(pickSamplingParams({ reasoning_effort: 'maximum' })).toEqual({ reasoning_effort: 'high' });
    expect(pickSamplingParams({ reasoning_effort: 'adaptive' })).toEqual({});
    expect(pickSamplingParams({ reasoning_effort: 'nonsense', seed: 3 })).toEqual({ seed: 3 });
  });

  it('per-platform clamping: groq takes only low/medium/high', () => {
    // Groq's enum is the same three values, so 'none'/'minimal' are clamped
    // instead of being sent and 400ing the request off the platform.
    expect(extendedBodyParams('groq', { reasoning_effort: 'none' }).reasoning_effort).toBe('low');
    expect(extendedBodyParams('groq', { reasoning_effort: 'minimal' }).reasoning_effort).toBe('low');
    expect(extendedBodyParams('groq', { reasoning_effort: 'medium' }).reasoning_effort).toBe('medium');
    expect(extendedBodyParams('groq', { reasoning_effort: 'high' }).reasoning_effort).toBe('high');
    // Platforms without a restriction still get the value verbatim.
    expect(extendedBodyParams('cerebras', { reasoning_effort: 'none' }).reasoning_effort).toBe('none');
  });
});

describe('live-sweep policy findings (2026-07-11 demo-box validation)', () => {
  it('kilo: response_format dropped (gateway 400s on it), seed still forwarded', () => {
    const body = extendedBodyParams('kilo', { seed: 7, response_format: { type: 'json_object' } });
    expect(body.seed).toBe(7);
    expect(body).not.toHaveProperty('response_format');
  });

  it('reka: json_object upgraded to a permissive json_schema on the wire', () => {
    const body = extendedBodyParams('reka', { response_format: { type: 'json_object' } });
    expect((body.response_format as any).type).toBe('json_schema');
    expect((body.response_format as any).json_schema.schema).toEqual({ type: 'object', properties: {}, additionalProperties: true });
  });

  it('reka: an explicit json_schema passes through untouched', () => {
    const rf = { type: 'json_schema' as const, json_schema: { name: 'x', schema: { type: 'object', properties: {} } } };
    const body = extendedBodyParams('reka', { response_format: rf });
    expect(body.response_format).toBe(rf);
  });

  it('kilo is skipped by structured-output routing; reka is not', async () => {
    const { platformDropsResponseFormat } = await import('../../lib/sampling-params.js');
    expect(platformDropsResponseFormat('kilo')).toBe(true);
    expect(platformDropsResponseFormat('reka')).toBe(false);
  });
});

describe('preserved max/xhigh reasoning effort hint (#2656)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('preserves max/xhigh internally with case/whitespace tolerance while keeping reasoning_effort as high', () => {
    expect([...EXTENDED_REASONING_EFFORTS]).toEqual(['max', 'xhigh']);
    expect(extractExtendedReasoningEffort('  MAX ')).toBe('max');
    expect(extractExtendedReasoningEffort('\tXHigh  ')).toBe('xhigh');
    expect(pickSamplingParams({ reasoning_effort: '  MAX ' })).toEqual({
      reasoning_effort: 'high',
      reasoning_effort_hint: 'max',
    });
    expect(pickSamplingParams({ reasoning: { effort: ' XHigh ' } })).toEqual({
      reasoning_effort: 'high',
      reasoning_effort_hint: 'xhigh',
    });
  });

  it('derives reasoning_effort and hint from the same selected flat or nested input', () => {
    // Usable flat wins; losing nested max/xhigh must not leave a hint behind.
    expect(pickSamplingParams({ reasoning_effort: 'low', reasoning: { effort: 'max' } }))
      .toEqual({ reasoning_effort: 'low' });
    expect(pickSamplingParams({ reasoning_effort: 'high', reasoning: { effort: 'xhigh' } }))
      .toEqual({ reasoning_effort: 'high' });
    expect(pickSamplingParams({ reasoning_effort: 'max', reasoning: { effort: 'xhigh' } }))
      .toEqual({ reasoning_effort: 'high', reasoning_effort_hint: 'max' });

    // Invalid/null/auto flat falls back to nested max/xhigh and keeps its hint.
    for (const flat of [null, undefined, '', 'auto', 'nonsense', 7]) {
      expect(pickSamplingParams({ reasoning_effort: flat, reasoning: { effort: 'max' } }))
        .toEqual({ reasoning_effort: 'high', reasoning_effort_hint: 'max' });
    }
  });

  it('does not attach hints for other aliases, unknown values, or thinking budgets', () => {
    for (const alias of ['maximum', 'highest', 'ultra', 'x-high']) {
      expect(extractExtendedReasoningEffort(alias)).toBeUndefined();
      expect(pickSamplingParams({ reasoning_effort: alias })).toEqual({ reasoning_effort: 'high' });
    }
    expect(pickSamplingParams({ reasoning_effort: 'auto', reasoning: { max_tokens: 2048 } }))
      .toEqual({ thinking_budget: 2048 });
    expect(pickSamplingParams({ reasoning_effort: 'max', reasoning: { max_tokens: 2048 } }))
      .toEqual({ reasoning_effort: 'high', reasoning_effort_hint: 'max', thinking_budget: 2048 });
  });

  it('never serializes or advertises reasoning_effort_hint', () => {
    expect(EXTENDED_SAMPLING_KEYS).not.toContain('reasoning_effort_hint' as any);
    expect(supportedParametersFor('openrouter')).not.toContain('reasoning_effort_hint');
    const shared = { reasoning_effort: 'high' as const, reasoning_effort_hint: 'max' as const };
    for (const platform of ['openrouter', 'groq', 'radeon', 'cerebras', 'mistral', 'cohere', 'cloudflare', 'aihorde']) {
      expect(extendedBodyParams(platform, shared, 'z-ai/glm-5.3:free')).not.toHaveProperty('reasoning_effort_hint');
    }
  });

  it('resolves per candidate without mutating shared options', () => {
    const shared = Object.freeze({ reasoning_effort: 'high' as const, reasoning_effort_hint: 'max' as const });

    expect(supportsExtendedReasoningEffort('openrouter', 'z-ai/glm-5.3:free', 'max')).toBe(true);
    expect(supportsExtendedReasoningEffort('openrouter', 'prime-intellect/intellect-4:free', 'xhigh')).toBe(true);
    expect(supportsExtendedReasoningEffort('openrouter', 'openai/gpt-oss-120b:free', 'max')).toBe(false);
    expect(supportsExtendedReasoningEffort('openrouter', undefined, 'max')).toBe(false);
    expect(supportsExtendedReasoningEffort('groq', 'z-ai/glm-5.3:free', 'max')).toBe(false);

    // Verified OpenRouter models receive the preserved extended effort on the nested reasoning.effort field.
    const glmBody = extendedBodyParams('openrouter', shared, 'z-ai/glm-5.3:free');
    expect(glmBody.reasoning).toEqual({ effort: 'max' });
    expect(glmBody).not.toHaveProperty('reasoning_effort');
    const intellectBody = extendedBodyParams('openrouter', { reasoning_effort: 'high', reasoning_effort_hint: 'xhigh' }, 'prime-intellect/intellect-4:free');
    expect(intellectBody.reasoning).toEqual({ effort: 'xhigh' });
    expect(intellectBody).not.toHaveProperty('reasoning_effort');
    // Unverified OpenRouter model and other platforms keep normalized/clamped/dropped flat behavior.
    const otherOrBody = extendedBodyParams('openrouter', shared, 'openai/gpt-oss-120b:free');
    expect(otherOrBody.reasoning_effort).toBe('high');
    expect(otherOrBody).not.toHaveProperty('reasoning');
    expect(extendedBodyParams('groq', shared, 'z-ai/glm-5.3:free').reasoning_effort).toBe('high');
    expect(extendedBodyParams('groq', shared, 'z-ai/glm-5.3:free')).not.toHaveProperty('reasoning');
    expect(extendedBodyParams('radeon', shared, 'z-ai/glm-5.3:free').reasoning_effort).toBe('medium');
    expect(extendedBodyParams('radeon', shared, 'z-ai/glm-5.3:free')).not.toHaveProperty('reasoning');
    expect(extendedBodyParams('cerebras', shared, 'z-ai/glm-5.3:free').reasoning_effort).toBe('high');
    expect(extendedBodyParams('cerebras', shared, 'z-ai/glm-5.3:free')).not.toHaveProperty('reasoning');
    for (const platform of ['mistral', 'cohere', 'cloudflare', 'aihorde']) {
      expect(extendedBodyParams(platform, shared, 'z-ai/glm-5.3:free')).not.toHaveProperty('reasoning_effort');
      expect(extendedBodyParams(platform, shared, 'z-ai/glm-5.3:free')).not.toHaveProperty('reasoning');
    }
    expect(shared).toEqual({ reasoning_effort: 'high', reasoning_effort_hint: 'max' });
  });

  it('forwards exact max/xhigh in OpenAICompatProvider streaming and non-streaming bodies for verified models only', async () => {
    const provider = new OpenAICompatProvider({
      platform: 'openrouter',
      name: 'OpenRouter',
      baseUrl: 'https://openrouter.ai/api/v1',
    });
    const capturedBodies: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      capturedBodies.push(body);
      if (body.stream) {
        const sse = [
          'data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}',
          'data: [DONE]',
          '',
        ].join('\n');
        return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      return new Response(JSON.stringify({
        id: '1',
        object: 'chat.completion',
        created: 1,
        model: String(body.model),
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    const opts = { reasoning_effort: 'high' as const, reasoning_effort_hint: 'max' as const };
    await provider.chatCompletion('test-key', [{ role: 'user', content: 'hi' }], 'z-ai/glm-5.3:free', opts);
    for await (const _ of provider.streamChatCompletion('test-key', [{ role: 'user', content: 'hi' }], 'prime-intellect/intellect-4:free', { reasoning_effort: 'high', reasoning_effort_hint: 'xhigh' })) {
      // drain
    }
    await provider.chatCompletion('test-key', [{ role: 'user', content: 'hi' }], 'openai/gpt-oss-120b:free', opts);
    for await (const _ of provider.streamChatCompletion('test-key', [{ role: 'user', content: 'hi' }], 'openai/gpt-oss-120b:free', opts)) {
      // drain
    }

    expect(capturedBodies[0].reasoning).toEqual({ effort: 'max' });
    expect(capturedBodies[0]).not.toHaveProperty('reasoning_effort');
    expect(capturedBodies[1].reasoning).toEqual({ effort: 'xhigh' });
    expect(capturedBodies[1]).not.toHaveProperty('reasoning_effort');
    expect(capturedBodies[2].reasoning_effort).toBe('high');
    expect(capturedBodies[2]).not.toHaveProperty('reasoning');
    expect(capturedBodies[3].reasoning_effort).toBe('high');
    expect(capturedBodies[3]).not.toHaveProperty('reasoning');
    for (const body of capturedBodies) {
      expect(body).not.toHaveProperty('reasoning_effort_hint');
    }
    expect(opts).toEqual({ reasoning_effort: 'high', reasoning_effort_hint: 'max' });
  });
});
