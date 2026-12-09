import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import type { Express, Request } from 'express';
import type { ChatMessage } from '@freellmapi/shared/types.js';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import {
  clearReasoningMemory,
  getStickyModel,
  isStickySideRequest,
  sessionKeyFor,
  sessionScopeFor,
  type SessionScope,
} from '../../routes/proxy.js';
import { mintDashboardToken } from '../helpers/auth.js';

// Bug 2: sticky routing, reasoning replay (#797) and context handoff were all
// keyed by the client session id alone (or, header-less, by the first user
// message). Claude Code subagents share their parent's session id, Codex
// sub-threads share the root thread's session-id, and header-less agents that
// open with the same text shared one key, so concurrent agents overwrote each
// other's sticky model and received each other's reasoning traces.

const UNIFIED = { kind: 'unified', systemPrompt: null } as const;

function fakeReq(headers: Record<string, string>): Request {
  return { headers } as unknown as Request;
}

function msgs(system: string | null, firstUser: string): ChatMessage[] {
  return [
    ...(system !== null ? [{ role: 'system', content: system } as ChatMessage] : []),
    { role: 'user', content: firstUser },
  ];
}

describe('session keys (unit)', () => {
  it('same Claude Code session id, different x-claude-code-agent-id => different keys', () => {
    const main = sessionScopeFor(fakeReq({ 'x-claude-code-session-id': 'S' }), UNIFIED);
    const sub = sessionScopeFor(fakeReq({ 'x-claude-code-session-id': 'S', 'x-claude-code-agent-id': 'agent-1' }), UNIFIED);
    expect(main.lane).toBe('main');
    expect(sub.lane).toBe('agent-1');
    expect(sessionKeyFor(msgs(null, 'hi'), main)).not.toBe(sessionKeyFor(msgs(null, 'hi'), sub));
  });

  it('Codex: same session-id, different thread-id => different keys', () => {
    const a = sessionScopeFor(fakeReq({ 'session-id': 'root', 'thread-id': 'thread-a' }), UNIFIED);
    const b = sessionScopeFor(fakeReq({ 'session-id': 'root', 'thread-id': 'thread-b' }), UNIFIED);
    expect(sessionKeyFor(msgs(null, 'x'), a)).not.toBe(sessionKeyFor(msgs(null, 'x'), b));
  });

  it('a session id is stable across turns and ignores message content', () => {
    const scope = sessionScopeFor(fakeReq({ 'x-session-id': 'sess-1' }), UNIFIED);
    expect(sessionKeyFor(msgs('sys one', 'first'), scope)).toBe(sessionKeyFor(msgs('sys two', 'other'), scope));
  });

  it('reads session_id and the body prompt_cache_key when no other session header is sent', () => {
    expect(sessionScopeFor(fakeReq({ session_id: 'u-sess' }), UNIFIED).session).toBe('u-sess');
    expect(sessionScopeFor(fakeReq({}), UNIFIED, { promptCacheKey: 'pck-1' }).session).toBe('pck-1');
    expect(sessionScopeFor(fakeReq({ 'x-session-id': 'hdr' }), UNIFIED, { promptCacheKey: 'pck-1' }).session).toBe('hdr');
  });

  it('different credentials never share a key, with or without a session id', () => {
    const profile = { kind: 'profile', profileId: 7, name: 'p', systemPrompt: null } as const;
    const withHeader = fakeReq({ 'x-session-id': 'same' });
    expect(sessionKeyFor(msgs(null, 'hi'), sessionScopeFor(withHeader, UNIFIED)))
      .not.toBe(sessionKeyFor(msgs(null, 'hi'), sessionScopeFor(withHeader, profile)));
    expect(sessionKeyFor(msgs(null, 'hi'), sessionScopeFor(fakeReq({}), UNIFIED)))
      .not.toBe(sessionKeyFor(msgs(null, 'hi'), sessionScopeFor(fakeReq({}), profile)));
  });

  it('header-less: same first message, different system prompt => different keys', () => {
    const scope = sessionScopeFor(fakeReq({}), UNIFIED);
    expect(sessionKeyFor(msgs('You are agent A', 'continue'), scope))
      .not.toBe(sessionKeyFor(msgs('You are agent B', 'continue'), scope));
  });

  it('header-less: tool names are part of the key, in any order; the key is stable as turns are added', () => {
    const a = sessionScopeFor(fakeReq({}), UNIFIED, { tools: [{ type: 'function', function: { name: 'read' } }, { type: 'function', function: { name: 'write' } }] });
    const aReordered = sessionScopeFor(fakeReq({}), UNIFIED, { tools: [{ type: 'function', function: { name: 'write' } }, { type: 'function', function: { name: 'read' } }] });
    const b = sessionScopeFor(fakeReq({}), UNIFIED, { tools: [{ type: 'function', function: { name: 'search' } }] });
    const turn1 = msgs('sys', 'start');
    const turn3: ChatMessage[] = [...turn1, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'more' }];
    expect(sessionKeyFor(turn1, a)).toBe(sessionKeyFor(turn1, aReordered));
    expect(sessionKeyFor(turn1, a)).toBe(sessionKeyFor(turn3, a));
    expect(sessionKeyFor(turn1, a)).not.toBe(sessionKeyFor(turn1, b));
  });

  it('FREELLMAPI_SESSION_FINGERPRINT=first_message restores the old header-less key', () => {
    const prev = process.env.FREELLMAPI_SESSION_FINGERPRINT;
    process.env.FREELLMAPI_SESSION_FINGERPRINT = 'first_message';
    try {
      const scope = sessionScopeFor(fakeReq({}), UNIFIED);
      expect(sessionKeyFor(msgs('You are agent A', 'continue'), scope))
        .toBe(sessionKeyFor(msgs('You are agent B', 'continue'), scope));
    } finally {
      if (prev === undefined) delete process.env.FREELLMAPI_SESSION_FINGERPRINT;
      else process.env.FREELLMAPI_SESSION_FINGERPRINT = prev;
    }
  });

  it('classifies Claude Code compaction and tool-less calls as side requests', () => {
    const tools = [{ type: 'function', function: { name: 'Bash' } }];
    expect(isStickySideRequest(fakeReq({ 'x-claude-code-session-id': 'S', 'x-claude-code-compaction': 'true' }), tools)).toBe(true);
    expect(isStickySideRequest(fakeReq({ 'x-claude-code-session-id': 'S' }), [])).toBe(true);
    expect(isStickySideRequest(fakeReq({ 'x-claude-code-session-id': 'S' }), tools)).toBe(false);
    // Generic clients without Claude Code's session header keep today's behaviour.
    expect(isStickySideRequest(fakeReq({ 'x-session-id': 'S' }), [])).toBe(false);
    expect(isStickySideRequest(fakeReq({ 'x-claude-code-session-id': 'S', 'x-claude-code-compaction': 'false' }), tools)).toBe(false);
  });
});

async function post(app: Express, path: string, body: unknown, headers: Record<string, string>) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  server.close();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body: json };
}

function addModel(platform: string, modelId: string): number {
  const db = getDb();
  const info = db.prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label,
                        rpm_limit, rpd_limit, tpm_limit, tpd_limit, monthly_token_budget, context_window, enabled, supports_vision)
    VALUES (?, ?, ?, 5, 5, 'Large', 100, NULL, NULL, NULL, '~10M', 131072, 1, 0)
  `).run(platform, modelId, modelId);
  const id = Number(info.lastInsertRowid);
  db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, ?, 1)').run(id, 1);
  return id;
}

function addKey(platform: string): void {
  const { encrypted, iv, authTag } = encrypt(`test-key-${platform}`);
  getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, ?, ?, ?, ?, 'healthy', 1)
  `).run(platform, `${platform}-key`, encrypted, iv, authTag);
}

describe('session isolation through the routes', () => {
  let app: Express;
  const createdModels: number[] = [];

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    mintDashboardToken();
  });

  beforeEach(() => {
    const db = getDb();
    db.prepare('DELETE FROM api_keys').run();
    db.prepare('DELETE FROM requests').run();
    db.prepare('DELETE FROM rate_limit_cooldowns').run();
    db.prepare('DELETE FROM rate_limit_usage').run();
    clearReasoningMemory();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    const db = getDb();
    for (const id of createdModels.splice(0)) {
      db.prepare('DELETE FROM fallback_config WHERE model_db_id = ?').run(id);
      db.prepare('DELETE FROM models WHERE id = ?').run(id);
    }
  });

  // A thinking model behind OpenCode, the platform #797 restores traces for.
  // Call 1 returns a trace; every later call records the outbound body.
  function mockOpencodeThinking() {
    const bodies: any[] = [];
    const origFetch = global.fetch;
    vi.spyOn(global, 'fetch').mockImplementation(async (url: any, init?: any) => {
      if (String(url).includes('opencode.ai')) {
        bodies.push(JSON.parse(init.body));
        const first = bodies.length === 1;
        return new Response(JSON.stringify({
          id: 'chatcmpl-iso', object: 'chat.completion', created: 1, model: 'iso-thinking',
          choices: [{ index: 0, message: { role: 'assistant', content: 'answer', ...(first ? { reasoning_content: 'TRACE OF AGENT A' } : {}) }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return origFetch(url, init);
    });
    return bodies;
  }

  function lastAssistant(body: any) {
    return body.messages.filter((m: any) => m.role === 'assistant').at(-1);
  }

  it("agent A's reasoning trace is never replayed into agent B (same session id, different thread)", async () => {
    createdModels.push(addModel('opencode', 'iso-thinking'));
    addKey('opencode');
    const bodies = mockOpencodeThinking();
    const auth = { Authorization: `Bearer ${getUnifiedApiKey()}` };
    const model = 'opencode:iso-thinking';

    const a1 = await post(app, '/v1/chat/completions', { model, messages: [{ role: 'user', content: 'go' }] },
      { ...auth, 'x-session-id': 'shared', 'thread-id': 'thread-a' });
    expect(a1.status).toBe(200);

    const followUp = { model, messages: [{ role: 'user', content: 'go' }, { role: 'assistant', content: 'answer' }, { role: 'user', content: 'next' }] };
    const b2 = await post(app, '/v1/chat/completions', followUp, { ...auth, 'x-session-id': 'shared', 'thread-id': 'thread-b' });
    expect(b2.status).toBe(200);
    expect(lastAssistant(bodies[1]).reasoning_content).toBeUndefined();

    // Control: agent A's own follow-up still gets its trace back.
    const a2 = await post(app, '/v1/chat/completions', followUp, { ...auth, 'x-session-id': 'shared', 'thread-id': 'thread-a' });
    expect(a2.status).toBe(200);
    expect(lastAssistant(bodies[2]).reasoning_content).toBe('TRACE OF AGENT A');
  });

  it('header-less agents with the same opening message but different system prompts do not share a trace', async () => {
    createdModels.push(addModel('opencode', 'iso-thinking-2'));
    addKey('opencode');
    const bodies = mockOpencodeThinking();
    const auth = { Authorization: `Bearer ${getUnifiedApiKey()}` };
    const model = 'opencode:iso-thinking-2';
    const convo = (system: string) => [{ role: 'system', content: system }, { role: 'user', content: 'continue' }];

    const a1 = await post(app, '/v1/chat/completions', { model, messages: convo('You are agent A') }, auth);
    expect(a1.status).toBe(200);
    const b2 = await post(app, '/v1/chat/completions', {
      model, messages: [...convo('You are agent B'), { role: 'assistant', content: 'answer' }, { role: 'user', content: 'next' }],
    }, auth);
    expect(b2.status).toBe(200);
    expect(lastAssistant(bodies[1]).reasoning_content).toBeUndefined();
  });

  describe('/v1/messages sticky writes', () => {
    const WEATHER_TOOL = {
      name: 'get_weather', description: 'Get current weather',
      input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
    };
    const HISTORY: ChatMessage[] = [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }];
    const scope = (session: string, lane = 'main'): SessionScope => ({ credential: 'unified', session, lane, toolNames: [] });

    function mockGroqText() {
      const origFetch = global.fetch;
      vi.spyOn(global, 'fetch').mockImplementation(async (url: any, init?: any) => {
        if (String(url).includes('api.groq.com/openai/v1/chat/completions')) {
          return new Response(JSON.stringify({
            id: 'chatcmpl-x', object: 'chat.completion', created: 1, model: 'm',
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return origFetch(url, init);
      });
    }

    async function messages(headers: Record<string, string>, withTools: boolean) {
      return post(app, '/v1/messages', {
        model: 'claude-sonnet-4-5', max_tokens: 64,
        messages: [{ role: 'user', content: 'hello' }],
        ...(withTools ? { tools: [WEATHER_TOOL] } : {}),
      }, { 'x-api-key': getUnifiedApiKey(), 'anthropic-version': '2023-06-01', ...headers });
    }

    beforeEach(() => { addKey('groq'); });

    it('a main-agent turn with tools writes the sticky model for its own lane only', async () => {
      mockGroqText();
      const res = await messages({ 'x-claude-code-session-id': 'cc-main' }, true);
      expect(res.status).toBe(200);
      expect(getStickyModel(HISTORY, scope('cc-main'))).toEqual(expect.any(Number));
      expect(getStickyModel(HISTORY, scope('cc-main', 'agent-1'))).toBeUndefined();
    });

    it("a subagent's turn writes its own lane, not the main agent's", async () => {
      mockGroqText();
      const res = await messages({ 'x-claude-code-session-id': 'cc-sub', 'x-claude-code-agent-id': 'agent-1' }, true);
      expect(res.status).toBe(200);
      expect(getStickyModel(HISTORY, scope('cc-sub', 'agent-1'))).toEqual(expect.any(Number));
      expect(getStickyModel(HISTORY, scope('cc-sub'))).toBeUndefined();
    });

    it('a tool-less side call does not write the sticky model', async () => {
      mockGroqText();
      const res = await messages({ 'x-claude-code-session-id': 'cc-side' }, false);
      expect(res.status).toBe(200);
      expect(getStickyModel(HISTORY, scope('cc-side'))).toBeUndefined();
    });

    it('a compaction call does not write the sticky model', async () => {
      mockGroqText();
      const res = await messages({ 'x-claude-code-session-id': 'cc-compact', 'x-claude-code-compaction': 'true' }, true);
      expect(res.status).toBe(200);
      expect(getStickyModel(HISTORY, scope('cc-compact'))).toBeUndefined();
    });
  });
});
