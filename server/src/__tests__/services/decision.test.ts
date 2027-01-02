import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { clearAllCooldowns, isOnCooldown } from '../../services/ratelimit.js';
import {
  runDecision,
  DecisionError,
  listDecisionModels,
  setDecisionModelEnabled,
  decisionsAvailable,
  DECISION_PLATFORMS, CATALOG_DECISION_PLATFORMS,
} from '../../services/decision.js';
import { listAllMediaModels } from '../../services/media.js';
import { seedDecisionModels } from '../helpers/decision-models.js';

const realFetch = globalThis.fetch;

function addKey(platform: string, raw = `${platform}-test-key`): number {
  const { encrypted, iv, authTag } = encrypt(raw);
  const row = getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, 'test', ?, ?, ?, 'healthy', 1)
  `).run(platform, encrypted, iv, authTag);
  return Number(row.lastInsertRowid);
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

type Call = [string, RequestInit];
function mockFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const fn = vi.fn((url: string, init: RequestInit) => Promise.resolve(handler(String(url), init)));
  globalThis.fetch = fn as unknown as typeof fetch;
  return fn;
}
const calls = (fn: ReturnType<typeof mockFetch>) => fn.mock.calls as unknown as Call[];
const bodyOf = (call: Call) => JSON.parse(call[1].body as string);

const REQUEST = {
  state: 'Write a Python function that merges two sorted lists.',
  questions: {
    tier: { type: 'choice' as const, instructions: 'Which tier should answer?', criteria: { light: 'chat', code: 'coding' } },
  },
};
const ANSWERS = { tier: { type: 'choice', choice: 'code', probabilities: { light: 0.02, code: 0.98 }, confidence: 0.96 } };

function logRows() {
  return getDb().prepare('SELECT model_id, platform, status, question_count, input_tokens FROM decision_requests ORDER BY id').all() as
    Array<{ model_id: string; platform: string; status: string; question_count: number; input_tokens: number }>;
}

describe('decision service', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    seedDecisionModels();
    clearAllCooldowns(Number.MAX_SAFE_INTEGER);
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  it('has adapters for the supported decision platforms', () => {
    expect([...DECISION_PLATFORMS].sort()).toEqual(['60db', 'aisense', 'apinex', 'apiverve', 'beatapi', 'blockrun', 'classifierdev', 'cloudflare', 'custom', 'electronhub', 'google', 'halx', 'kilo', 'meganova', 'munito', 'nagaai', 'nutrient', 'nyckel', 'openrouter', 'pinecone', 'silvr', 'tanod']);
    // Custom endpoints are user-registered (#1777): the catalog never adds or prunes them.
    expect([...CATALOG_DECISION_PLATFORMS].sort()).toEqual(['60db', 'aisense', 'apinex', 'apiverve', 'beatapi', 'blockrun', 'classifierdev', 'cloudflare', 'electronhub', 'google', 'halx', 'kilo', 'meganova', 'munito', 'nagaai', 'nutrient', 'nyckel', 'openrouter', 'pinecone', 'silvr', 'tanod']);
  });

  function seed(platform: string, model: string) {
    getDb().prepare("INSERT INTO media_models (platform,model_id,display_name,modality,priority,enabled,quota_label) VALUES (?,?,?,'decision',20,1,'free')").run(platform, model, model);
  }

  it.each([
    ['openrouter', 'scaledown/toolcall:free'],
    ['openrouter', 'scaledown/toolcall-fast:free'],
    ['nagaai', 'scaledown/toolcall:free'],
    ['kilo', 'scaledown/toolcall:free'],
    ['kilo', 'scaledown/toolcall-fast:free'],
  ] as const)('validates a free tool selection on %s %s and never runs the tool', async (platform, model) => {
    seed(platform,model); addKey(platform);
    const response=(name:string,cost:number)=>json({model,usage:{cost},choices:[{message:{tool_calls:[{type:'function',function:{name,arguments:'{}'}}]}}]});
    const fn=mockFetch(()=>response('option_1',0));
    const result=await runDecision(REQUEST,{model});
    expect(result.answers.tier).toEqual({type:'choice',choice:'code'});
    const call=calls(fn)[0];
    expect(bodyOf(call).tool_choice).toBe('required');
    expect(new Headers(call[1].headers).has('Authorization')).toBe(platform!=='kilo');
    if (platform==='nagaai') {
      expect(call[0]).toBe('https://api.naga.ac/v1/chat/completions');
      expect(decisionsAvailable()).toBe(false);
      await expect(runDecision(REQUEST, {model:'auto'})).rejects.toThrow();
      expect(fn).toHaveBeenCalledTimes(1);
    }
    if(platform==='openrouter')expect(bodyOf(call).provider.max_price).toEqual({prompt:0,completion:0});
    for (const [name,cost] of [['unknown',0],['option_1',1]] as const) {
      mockFetch(()=>response(name,cost));
      await expect(runDecision(REQUEST,{model})).rejects.toThrow();
    }
  });

  it('maps HAL-X questions and never transmits a saved credential', async () => {
    seed('halx', 'THX-01'); addKey('halx', 'no-key');
    const fn = mockFetch(() => json({ model: 'THX-01', answers: ANSWERS, usage: { input_tokens: 35, output_tokens: 0 } }));
    expect((await runDecision(REQUEST, { model: 'THX-01' })).provider).toBe('halx');
    expect(calls(fn)[0][0]).toBe('https://api.hal-x.ai/v1/systemone');
    expect(calls(fn)[0][1].headers).toEqual({ 'Content-Type': 'application/json' });
    expect(calls(fn)[0][1].redirect).toBe('error');
    expect(bodyOf(calls(fn)[0]).questions.tier).toEqual({ type: 'choice', question: REQUEST.questions.tier.instructions, criteria: REQUEST.questions.tier.criteria });
    expect(decisionsAvailable()).toBe(true);
  });

  it.each(['clef', 'nimble', 'tev1'])('selects AI SENSE %s rather than its default rules engine', async model => {
    seed('aisense', model); addKey('aisense', 'no-key');
    const fn = mockFetch(() => json({ model, model_version: model + ':latest', answers: ANSWERS, usage: { input_tokens: 42 } }));
    const result = await runDecision(REQUEST, { model });
    expect(result.modelVersion).toBe(model + ':latest');
    expect(result.answers).toEqual(ANSWERS);
    expect(calls(fn)[0][0]).toBe('https://aisenseapi.com/services/v1/decide');
    expect(bodyOf(calls(fn)[0])).toEqual({ model, state: { message: REQUEST.state }, questions: REQUEST.questions });
    expect(calls(fn)[0][1].headers).toEqual({ 'Content-Type': 'application/json' });
  });

  it.each(['gemini-decision-1', 'gemini-decision-2'])('routes %s only to the Google decision endpoint', async model => {
    seed('google', model); addKey('google');
    const fn = mockFetch(() => json({ answers: ANSWERS, usage: { total_input_tokens: 10, total_output_tokens: 0 } }));
    expect((await runDecision(REQUEST, { model })).answers).toEqual(ANSWERS);
    expect(calls(fn)[0][0]).toBe('https://generativelanguage.googleapis.com/v1beta/decisions');
    expect(bodyOf(calls(fn)[0])).toEqual({ model, input: REQUEST.state, questions: REQUEST.questions });
  });

  it('checks the 60db Free plan before sending a decision and rejects substituted answers', async () => {
    const model = '60db-judge-model-v1';
    seed('60db', model); addKey('60db');
    const fn = mockFetch(url => url.endsWith('/billing/current-plan')
      ? json({ data: { plan: { slug: 'free' }, credits: { remaining_credits: 11 } } })
      : json({ model: 'other', answers: ANSWERS }));
    await expect(runDecision(REQUEST, { model })).rejects.toMatchObject({ status: 502 });
    expect(calls(fn)[1][0]).toBe('https://api.60db.ai/v1/systemone');
    expect(bodyOf(calls(fn)[1])).toEqual({ model, ...REQUEST });
  });

  describe('ElectronHub Llama Guard', () => {
    const model = 'llama-guard-4-12b';
    const input = {
      state: 'A green leaf.',
      questions: { safety: { type: 'choice' as const, instructions: 'Moderate text', criteria: { flagged: null, unflagged: null } } },
    };
    beforeEach(() => {
      getDb().prepare("UPDATE media_models SET enabled=0 WHERE modality='decision'").run();
      seed('electronhub', model);
      addKey('electronhub');
    });

    it('never routes unrelated decisions or auto requests to the classifier', async () => {
      const fn = mockFetch(() => json({}));
      expect(decisionsAvailable()).toBe(false);
      await expect(runDecision(input)).rejects.toThrow();
      await expect(runDecision(REQUEST, { model })).rejects.toMatchObject({ status: 400 });
      expect(fn).not.toHaveBeenCalled();
    });

    it.each([[' safe\n', 'unflagged'], ['unsafe\nS1,S2', 'flagged'], ['unsafe', 'flagged']])('maps %s only on explicit moderation requests', async (content, choice) => {
      const fn = mockFetch(() => json({
        model, choices: [{ finish_reason: 'stop', message: { content } }], usage: { prompt_tokens: 14, completion_tokens: 4 },
      }));
      const result = await runDecision(input, { model });
      expect(result.answers).toEqual({ safety: { type: 'choice', choice } });
      expect(result.usage).toEqual({ input_tokens: 14, output_tokens: 4 });
      expect(fn).toHaveBeenCalledOnce();
      const call = calls(fn)[0];
      expect(call[0]).toBe('https://api.electronhub.ai/v1/chat/completions');
      expect(call[1].redirect).toBe('error');
      expect(new Headers(call[1].headers).get('authorization')).toBe('Bearer electronhub-test-key');
      expect(bodyOf(call)).toEqual({ model, stream: false, max_tokens: 48, messages: [{ role: 'user', content: input.state }] });
    });

    it.each([
      ['different', 'safe', 'stop'], [model, 'safe', 'length'], [model, 'safe or unsafe', 'stop'],
      [model, 'unsafe\nproxy error', 'stop'], [model, '', 'stop'],
    ])('rejects invalid moderation: %s %s %s', async (returned, content, finish_reason) => {
      mockFetch(() => json({ model: returned, choices: [{ finish_reason, message: { content } }] }));
      await expect(runDecision(input, { model })).rejects.toMatchObject({ status: 502 });
    });
  });

  it('sends ElectronHub Jev to decisions with the existing key and preserves typed answers', async () => {
    seed('electronhub', 'jev'); addKey('electronhub');
    const answers = { ...ANSWERS, relevant: { type: 'noul', noul: 0.95 }, rating: { type: 'score', score: 0.75 } };
    const request = {
      state: { text: REQUEST.state },
      questions: {
        ...REQUEST.questions,
        relevant: { type: 'noul' as const, instructions: 'Is this relevant?' },
        rating: { type: 'score' as const, instructions: 'Difficulty?', criteria: ['easy', 'hard'] },
      },
    };
    const fn = mockFetch(() => json({ model: 'jev', answers, usage: { input_tokens: 32 } }));
    const result = await runDecision(request, { model: 'jev' });
    expect(result).toMatchObject({ provider: 'electronhub', model: 'jev', answers, usage: { input_tokens: 32, output_tokens: 0 } });
    expect(fn).toHaveBeenCalledOnce();
    const [url, init] = calls(fn)[0];
    expect(url).toBe('https://api.electronhub.ai/v1/decisions');
    expect(init.redirect).toBe('error');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer electronhub-test-key');
    expect(bodyOf(calls(fn)[0])).toEqual({ model: 'jev', ...request });
  });

  it.each([
    { model: 'other', answers: ANSWERS },
    { model: 'jev', error: 'failed', answers: ANSWERS },
    { model: 'jev', answers: {} },
    { model: 'jev', answers: { tier: { type: 'choice', choice: 'unknown' } } },
  ])('rejects invalid or substituted ElectronHub decisions', async response => {
    seed('electronhub', 'jev'); addKey('electronhub');
    mockFetch(() => json(response));
    await expect(runDecision(REQUEST, { model: 'jev' })).rejects.toMatchObject({ status: 502 });
  });

  it('uses anonymous classifier.dev with training disabled and checks the resolved Jev identity', async () => {
    seed('classifierdev', 'jev-latest'); addKey('classifierdev', 'do-not-forward');
    const fn = mockFetch(() => json({ model: 'jev-1.13.0', answers: ANSWERS, usage: { input_tokens: 42 } }));
    const result = await runDecision(REQUEST, { model: 'jev-latest' });
    expect(result).toMatchObject({ modelVersion: 'jev-1.13.0', provider: 'classifierdev', answers: ANSWERS });
    const [url, init] = calls(fn)[0];
    expect(url).toBe('https://classifier.dev/v1/systemone');
    expect(init.headers).toEqual({ 'Content-Type': 'application/json', 'X-Classifier-Share-Data': 'false' });
    expect(init.redirect).toBe('error');
    expect(bodyOf(calls(fn)[0])).toEqual({ model: 'jev-latest', state: REQUEST.state, questions: REQUEST.questions, share_data: false });
  });

  it.each([
    { model: 'jev-omni', answers: ANSWERS },
    { model: 'jev-1.13.0', answers: {} },
  ])('rejects substituted or incomplete classifier.dev responses', async response => {
    seed('classifierdev', 'jev-latest'); addKey('classifierdev', 'no-key');
    mockFetch(() => json(response));
    await expect(runDecision(REQUEST, { model: 'jev-latest' })).rejects.toMatchObject({ status: 502 });
  });

  it('rejects substituted and missing keyless decision answers', async () => {
    seed('halx', 'THX-01'); addKey('halx', 'no-key');
    for (const response of [{ model: 'other', answers: ANSWERS }, { model: 'THX-01', answers: {} }, { model: 'THX-01', answers: { tier: { type: 'choice', choice: 'wrong' } } }]) {
      mockFetch(() => json(response));
      await expect(runDecision(REQUEST, { model: 'THX-01' })).rejects.toMatchObject({ status: 502 });
    }
  });

  it('keeps keyless-provider rate limits in the normal cooldown chain', async () => {
    seed('aisense', 'clef'); const key = addKey('aisense', 'no-key');
    mockFetch(() => json({ error: 'daily quota' }, 429, { 'retry-after': '3600' }));
    await expect(runDecision(REQUEST, { model: 'clef' })).rejects.toMatchObject({ status: 429, retryAfterMs: 3600000 });
    expect(isOnCooldown('aisense', 'clef', key)).toBe(true);
  });

  it('sends Clairic fields, preserves nullable values and excludes it from choice auto-routing', async () => {
    seed('cloudflare', '@cf/cloudflare/clairic'); addKey('cloudflare', 'acct:tok');
    const request = { state: 'Invoice INV-2291: four units at $250 plus $80 shipping.', fields: { invoice_number: { type: 'text' as const }, total: { type: 'number' as const, decimals: 2, unit: 'USD' } } };
    const answers = { invoice_number: { type: 'text', value: null, p_null: 1 }, total: { type: 'number', value: 1080 } };
    const fn = mockFetch(() => json({ success: true, result: { model: 'clairic', answers, truncated: false, usage: { input_tokens: 288 } } }));
    expect(await runDecision(request)).toMatchObject({ model: '@cf/cloudflare/clairic', answers, truncated: false, usage: { input_tokens: 288, output_tokens: 0 } });
    expect(bodyOf(calls(fn)[0])).toEqual({ model: 'clairic', ...request });
    await expect(runDecision(REQUEST, { model: '@cf/cloudflare/clairic' })).rejects.toMatchObject({ status: 400 });
    await expect(runDecision(request, { model: '@cf/cloudflare/clef-flash' })).rejects.toMatchObject({ status: 400 });
    getDb().prepare("UPDATE media_models SET enabled=0 WHERE model_id != '@cf/cloudflare/clairic'").run();
    expect(decisionsAvailable()).toBe(false);
    await expect(runDecision(REQUEST)).rejects.toMatchObject({ status: 503 });
    expect(calls(fn)).toHaveLength(1);
  });

  it('accepts the size Cloudflare adds to the Clairic name and rejects another model', async () => {
    seed('cloudflare', '@cf/cloudflare/clairic'); addKey('cloudflare', 'acct:tok');
    const request = { state: 'Invoice total is $128.50, tax is $8.50.', fields: { total: { type: 'number' as const } } };
    const answers = { total: { type: 'number', value: 137, valid: true, complete: true } };
    mockFetch(() => json({ success: true, result: { model: 'clairic-27b', answers } }));
    expect(await runDecision(request)).toMatchObject({ model: '@cf/cloudflare/clairic', answers });
    for (const model of ['clairic-flash', 'other-27b']) {
      mockFetch(() => json({ success: true, result: { model, answers } }));
      await expect(runDecision(request)).rejects.toMatchObject({ status: 502 });
    }
  });

  it('reports extraction cooldown rather than claiming no key is installed', async () => {
    seed('cloudflare', '@cf/cloudflare/clairic'); addKey('cloudflare', 'acct:tok');
    const request = { state: 'Invoice $20', fields: { total: { type: 'number' as const } } };
    mockFetch(() => json({ error: 'quota exceeded' }, 429, { 'retry-after': '60' }));
    await expect(runDecision(request)).rejects.toMatchObject({ status: 429 });
    await expect(runDecision(request)).rejects.toMatchObject({ status: 429, code: 'decision_keys_cooling_down' });
  });

  it('calls Cloudflare ai/run with the account from the key and the short model selector', async () => {
    addKey('cloudflare', 'acct123:cf-token');
    const fn = mockFetch(() => json({ success: true, result: { model: 'clef-flash', answers: ANSWERS, usage: { input_tokens: 219, output_tokens: 0 } } }));
    const out = await runDecision(REQUEST, { clientAgent: null });
    expect(out).toEqual({ model: '@cf/cloudflare/clef-flash', provider: 'cloudflare', answers: ANSWERS, usage: { input_tokens: 219, output_tokens: 0 } });
    const [url, init] = calls(fn)[0];
    expect(url).toBe('https://api.cloudflare.com/client/v4/accounts/acct123/ai/run/@cf/cloudflare/clef-flash');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer cf-token');
    expect(bodyOf(calls(fn)[0])).toEqual({ model: 'clef-flash', state: REQUEST.state, questions: REQUEST.questions });
    expect(logRows()).toEqual([{ model_id: '@cf/cloudflare/clef-flash', platform: 'cloudflare', status: 'ok', question_count: 1, input_tokens: 219 }]);
  });

  it('calls OpenRouter alpha decisions with the full model id', async () => {
    addKey('openrouter', 'sk-or-test');
    const fn = mockFetch(() => json({ model: 'inception/mercury-decide-20260930', answers: ANSWERS, usage: { input_tokens: 156, output_tokens: 1, cost: 0 } }));
    const out = await runDecision(REQUEST, { model: 'inception/mercury-decide:free', clientAgent: null });
    expect(out.provider).toBe('openrouter');
    expect(out.answers).toEqual(ANSWERS);
    expect(calls(fn)[0][0]).toBe('https://openrouter.ai/api/alpha/decisions');
    expect(bodyOf(calls(fn)[0]).model).toBe('inception/mercury-decide:free');
  });

  it("'auto' falls over to the next model when the first one's key is rate limited", async () => {
    const cfKey = addKey('cloudflare', 'acct:tok');
    addKey('openrouter', 'sk-or');
    const fn = mockFetch(url => url.includes('cloudflare')
      ? json({ errors: [{ message: 'rate limited' }] }, 429, { 'retry-after': '30' })
      : json({ answers: ANSWERS, usage: { input_tokens: 150, output_tokens: 1 } }));
    const out = await runDecision(REQUEST, { model: 'auto', clientAgent: null });
    expect(out.provider).toBe('openrouter');
    expect(calls(fn)).toHaveLength(2);
    expect(isOnCooldown('cloudflare', '@cf/cloudflare/clef-flash', cfKey)).toBe(true);
    expect(logRows().map(r => r.status)).toEqual(['error', 'ok']);
  });

  it('honours a back-off stated in the error body when there is no header', async () => {
    addKey('cloudflare', 'acct:tok');
    // A Gemini-shaped RetryInfo in the body with no Retry-After header: the
    // chat path (buildUpstreamError) already reads it; the decision chain must too.
    mockFetch(() => json({ error: { message: 'busy', retry_delay: '45s' } }, 429));
    const err = await runDecision(REQUEST, { model: '@cf/cloudflare/clef-flash', clientAgent: null }).catch(e => e);
    expect(err).toBeInstanceOf(DecisionError);
    expect(err.status).toBe(429);
    expect(err.retryAfterMs).toBe(45_000);
  });

  it('prefers a header Retry-After over a body hint', async () => {
    addKey('cloudflare', 'acct:tok');
    mockFetch(() => json({ error: { message: 'busy', retry_delay: '45s' } }, 429, { 'retry-after': '12' }));
    const err = await runDecision(REQUEST, { model: '@cf/cloudflare/clef-flash', clientAgent: null }).catch(e => e);
    expect(err.retryAfterMs).toBe(12_000);
  });

  it('skips models whose platform has no key', async () => {
    addKey('openrouter');
    const fn = mockFetch(() => json({ answers: ANSWERS, usage: {} }));
    const out = await runDecision(REQUEST, { clientAgent: null });
    expect(out.provider).toBe('openrouter');
    expect(calls(fn)).toHaveLength(1);
  });

  it('says how to fix it when no platform key exists', async () => {
    await expect(runDecision(REQUEST, { clientAgent: null })).rejects.toMatchObject({ status: 503, code: 'no_decision_keys' });
    expect(decisionsAvailable()).toBe(false);
  });

  it('rejects an unknown or turned-off model with a 400', async () => {
    addKey('openrouter');
    await expect(runDecision(REQUEST, { model: 'nope', clientAgent: null })).rejects.toMatchObject({ status: 400 });
    const id = listDecisionModels().find(m => m.platform === 'openrouter')!.id;
    expect(setDecisionModelEnabled(id, false)).toBe(true);
    await expect(runDecision(REQUEST, { model: 'inception/mercury-decide:free', clientAgent: null }))
      .rejects.toThrow(/turned off/);
  });

  it('does not pass an upstream 401 through as the caller\'s fault', async () => {
    addKey('cloudflare', 'acct:bad');
    mockFetch(() => json({ errors: [{ message: 'bad token' }] }, 401));
    const err = await runDecision(REQUEST, { model: '@cf/cloudflare/clef-flash', clientAgent: null }).catch(e => e);
    expect(err).toBeInstanceOf(DecisionError);
    expect(err.status).toBe(502);
  });

  it('treats a Cloudflare success:false body as a failure', async () => {
    addKey('cloudflare', 'acct:tok');
    mockFetch(() => json({ success: false, errors: [{ message: 'model error' }] }));
    await expect(runDecision(REQUEST, { model: '@cf/cloudflare/clef-flash', clientAgent: null })).rejects.toMatchObject({ status: 502 });
  });

  it('lists models with key counts and monthly usage', async () => {
    addKey('cloudflare', 'acct:tok');
    mockFetch(() => json({ success: true, result: { answers: ANSWERS, usage: { input_tokens: 10 } } }));
    await runDecision(REQUEST, { clientAgent: null });
    const [cf, or] = listDecisionModels();
    expect(cf).toMatchObject({ modelId: '@cf/cloudflare/clef-flash', enabled: true, keyCount: 1, healthyKeyCount: 1, decisionsThisMonth: 1, contextWindow: 24576 });
    expect(or).toMatchObject({ modelId: 'inception/mercury-decide:free', keyCount: 0, decisionsThisMonth: 0 });
  });

  it('keeps decision models off the image/audio media list', () => {
    expect(listAllMediaModels().some(m => m.modality === 'decision')).toBe(false);
  });

  it('only toggles decision rows', () => {
    getDb().prepare(`INSERT INTO media_models (platform, model_id, display_name, modality, priority, enabled, quota_label)
                     VALUES ('cloudflare', 'img', 'Img', 'image', 0, 1, '')`).run();
    const imageId = (getDb().prepare("SELECT id FROM media_models WHERE model_id = 'img'").get() as { id: number }).id;
    expect(setDecisionModelEnabled(imageId, false)).toBe(false);
  });
});
