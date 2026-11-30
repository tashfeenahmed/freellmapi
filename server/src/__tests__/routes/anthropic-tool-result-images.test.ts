import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { addToActiveChain } from '../helpers/chain.js';
import { encrypt } from '../../lib/crypto.js';
import { getRoutingStrategy, setRoutingStrategy, type RoutingStrategy } from '../../services/router.js';

// Images inside a `tool_result` on POST /v1/messages (#2177).
//
// Claude Code's Read tool returns an image file (a screenshot path the user
// typed or dragged in) as an `image` block INSIDE the tool_result. The route
// used to flatten tool results to text and drop those blocks, so the request
// was not seen as an image request: a text-only model was picked and answered
// that it could not see the image. The image must reach a vision model, and
// with no vision model the caller gets the same clear 422 as a pasted image.

async function request(app: Express, body: any) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await fetch(`http://127.0.0.1:${addr.port}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': getUnifiedApiKey(), 'anthropic-version': '2023-06-01' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  server.close();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* SSE body */ }
  return { status: res.status, headers: res.headers, body: json };
}

/** Mock Groq's upstream and capture each outbound body. */
function mockGroq() {
  const origFetch = global.fetch;
  const bodies: any[] = [];
  vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    const urlStr = typeof url === 'string' ? url : url.toString();
    if (urlStr.includes('api.groq.com/openai/v1/chat/completions')) {
      bodies.push(JSON.parse(String((init as RequestInit).body)));
      return new Response(JSON.stringify({
        id: 'chatcmpl-1',
        choices: [{ index: 0, message: { role: 'assistant', content: 'a login form' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return origFetch(url, init);
  });
  return bodies;
}

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const READ_TOOL = {
  name: 'Read',
  description: 'Reads a file from the local filesystem.',
  input_schema: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] },
};

// The turn shape Claude Code sends after its Read tool opened a PNG.
function readScreenshotTurns(resultContent: unknown[]) {
  return [
    { role: 'user', content: [{ type: 'text', text: 'what is in C:\\Users\\me\\Pictures\\shot.png?' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_read1', name: 'Read', input: { file_path: 'C:\\Users\\me\\Pictures\\shot.png' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_read1', content: resultContent }] },
  ];
}

describe('Anthropic tool_result images (#2177)', () => {
  let app: Express;
  let enabledBefore: number[] = [];
  let addedIds: number[] = [];
  let strategyBefore: RoutingStrategy;

  function addModel(modelId: string, vision: boolean, priority: number, platform = 'groq'): number {
    const db = getDb();
    const id = Number(db.prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label,
                          rpm_limit, rpd_limit, tpm_limit, tpd_limit, monthly_token_budget, context_window, enabled, supports_vision, supports_tools)
      VALUES (?, ?, ?, 5, 5, 'Large', 100, NULL, NULL, NULL, '~10M', 131072, 1, ?, 1)
    `).run(platform, modelId, modelId, vision ? 1 : 0).lastInsertRowid);
    db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, ?, 1)').run(id, priority);
    addToActiveChain(id, priority);
    return id;
  }

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
  });

  beforeEach(() => {
    const db = getDb();
    strategyBefore = getRoutingStrategy();
    setRoutingStrategy('priority');
    db.prepare('DELETE FROM api_keys').run();
    db.prepare('DELETE FROM requests').run();
    for (const platform of ['groq', 'google']) {
      const { encrypted, iv, authTag } = encrypt(`${platform}_tool_image_test`);
      db.prepare(`
        INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
        VALUES (?, 't', ?, ?, ?, 'healthy', 1)
      `).run(platform, encrypted, iv, authTag);
    }
    // Isolate the catalog: a text-only model is tried first, so a request
    // that is not recognised as an image request lands on it.
    enabledBefore = (db.prepare('SELECT id FROM models WHERE enabled = 1').all() as { id: number }[]).map(r => r.id);
    db.prepare('UPDATE models SET enabled = 0').run();
    addedIds = [addModel('tool-image-text-only', false, 1)];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    const db = getDb();
    for (const id of addedIds) {
      db.prepare('DELETE FROM fallback_config WHERE model_db_id = ?').run(id);
      db.prepare('DELETE FROM profile_models WHERE model_db_id = ?').run(id);
      db.prepare('DELETE FROM models WHERE id = ?').run(id);
    }
    for (const id of enabledBefore) db.prepare('UPDATE models SET enabled = 1 WHERE id = ?').run(id);
    setRoutingStrategy(strategyBefore);
  });

  it('forwards an image returned by the Read tool to a vision model', async () => {
    addedIds.push(addModel('tool-image-vision', true, 2));
    const bodies = mockGroq();
    const { status, headers } = await request(app, {
      model: 'claude-sonnet-4-5', max_tokens: 256, tools: [READ_TOOL],
      messages: readScreenshotTurns([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }]),
    });

    expect(status).toBe(200);
    expect(headers.get('x-routed-via')).toBe('groq/tool-image-vision');
    const msgs = bodies[0].messages;
    // The tool message still answers the tool call, right after it, as text.
    const toolIdx = msgs.findIndex((m: any) => m.role === 'tool');
    expect(msgs[toolIdx - 1].tool_calls[0].id).toBe('toolu_read1');
    expect(msgs[toolIdx].tool_call_id).toBe('toolu_read1');
    expect(typeof msgs[toolIdx].content).toBe('string');
    expect(msgs[toolIdx].content.length).toBeGreaterThan(0);
    // The pixels follow in a user message the model can see.
    const next = msgs[toolIdx + 1];
    expect(next.role).toBe('user');
    expect(next.content).toContainEqual({ type: 'image_url', image_url: { url: `data:image/png;base64,${PNG}` } });
  });

  it('keeps the tool text and the image when the result has both', async () => {
    addedIds.push(addModel('tool-image-vision', true, 2));
    const bodies = mockGroq();
    const { status } = await request(app, {
      model: 'claude-sonnet-4-5', max_tokens: 256, tools: [READ_TOOL],
      messages: readScreenshotTurns([
        { type: 'text', text: 'shot.png (1920x1080)' },
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: PNG } },
      ]),
    });

    expect(status).toBe(200);
    const msgs = bodies[0].messages;
    const tool = msgs.find((m: any) => m.role === 'tool');
    expect(tool.content).toContain('shot.png (1920x1080)');
    const images = msgs.flatMap((m: any) => (Array.isArray(m.content) ? m.content : []))
      .filter((b: any) => b.type === 'image_url');
    expect(images).toEqual([{ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${PNG}` } }]);
  });

  it('sends the image to Gemini as inlineData after the functionResponse', async () => {
    addedIds.push(addModel('gemini-tool-image-test', true, 2, 'google'));
    const origFetch = global.fetch;
    const bodies: any[] = [];
    vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      const urlStr = typeof url === 'string' ? url : url.toString();
      if (urlStr.includes('generativelanguage.googleapis.com') && urlStr.includes('gemini-tool-image-test')) {
        bodies.push(JSON.parse(String((init as RequestInit).body)));
        return new Response(JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'a login form' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, totalTokenCount: 13 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return origFetch(url, init);
    });
    const { status, headers } = await request(app, {
      model: 'claude-sonnet-4-5', max_tokens: 256, tools: [READ_TOOL],
      messages: readScreenshotTurns([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }]),
    });

    expect(status).toBe(200);
    expect(headers.get('x-routed-via')).toBe('google/gemini-tool-image-test');
    const contents = bodies[0].contents;
    const fnIdx = contents.findIndex((c: any) => c.parts.some((p: any) => p.functionResponse));
    expect(contents[fnIdx].parts[0].functionResponse.id).toBe('toolu_read1');
    expect(contents[fnIdx + 1].parts).toContainEqual({ inlineData: { mimeType: 'image/png', data: PNG } });
  });

  it('answers 422 no_vision_model, not a text-only reply, when no vision model is enabled', async () => {
    const bodies = mockGroq();
    const { status, body } = await request(app, {
      model: 'claude-sonnet-4-5', max_tokens: 256, tools: [READ_TOOL],
      messages: readScreenshotTurns([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }]),
    });

    expect(status).toBe(422);
    expect(body.error.code).toBe('no_vision_model');
    expect(bodies).toHaveLength(0);
  });

  it('tells the model about a PDF returned by the Read tool instead of dropping it or failing the session', async () => {
    const bodies = mockGroq();
    const { status } = await request(app, {
      model: 'claude-sonnet-4-5', max_tokens: 256, tools: [READ_TOOL],
      messages: readScreenshotTurns([{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0xLjQK' } }]),
    });

    // A 400 would repeat on every later turn, because the tool result stays in
    // the history.
    expect(status).toBe(200);
    const tool = bodies[0].messages.find((m: any) => m.role === 'tool');
    expect(tool.content).toContain('could not be passed to the model');
  });

  it('inlines a text document returned in a tool result', async () => {
    const bodies = mockGroq();
    const { status } = await request(app, {
      model: 'claude-sonnet-4-5', max_tokens: 256, tools: [READ_TOOL],
      messages: readScreenshotTurns([{ type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'NET 30 TERMS' } }]),
    });

    expect(status).toBe(200);
    const tool = bodies[0].messages.find((m: any) => m.role === 'tool');
    expect(tool.content).toContain('NET 30 TERMS');
  });

  it('leaves a text-only tool result as a plain tool message', async () => {
    const bodies = mockGroq();
    const { status } = await request(app, {
      model: 'claude-sonnet-4-5', max_tokens: 256, tools: [READ_TOOL],
      messages: readScreenshotTurns([{ type: 'text', text: 'line 1\nline 2' }]),
    });

    expect(status).toBe(200);
    const msgs = bodies[0].messages;
    expect(msgs[msgs.length - 1]).toMatchObject({ role: 'tool', tool_call_id: 'toolu_read1', content: 'line 1\nline 2' });
  });
});
