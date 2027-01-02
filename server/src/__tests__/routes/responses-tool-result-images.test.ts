import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { addToActiveChain } from '../helpers/chain.js';
import { encrypt } from '../../lib/crypto.js';
import { applyProxyEnabled } from '../../lib/proxy.js';
import { getRoutingStrategy, setRoutingStrategy, type RoutingStrategy } from '../../services/router.js';

// Images inside a `function_call_output` on POST /v1/responses.
//
// Codex's `view_image` tool and MCP tools return screenshots as `input_image`
// parts inside `function_call_output.output`. The route used to flatten array
// tool outputs with partsToString() and drop image parts, so the request was
// routed to a text-only model with no pixels instead of a vision model (or a
// clear 422 when no vision model is enabled).

async function request(app: Express, body: any) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await fetch(`http://127.0.0.1:${addr.port}/v1/responses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getUnifiedApiKey()}` },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  server.close();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* SSE body */ }
  return { status: res.status, headers: res.headers, body: json };
}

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

const VIEW_IMAGE_TOOL = {
  type: 'function',
  name: 'view_image',
  description: 'Views a local image file.',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
};

function viewImageTurns(output: unknown) {
  return [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'what is in shot.png?' }] },
    { type: 'function_call', call_id: 'call_view1', name: 'view_image', arguments: '{"path":"shot.png"}' },
    { type: 'function_call_output', call_id: 'call_view1', output },
  ];
}

describe('Responses function_call_output images', () => {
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
    applyProxyEnabled(false);
    initDb(':memory:');
    app = createApp();
  });

  afterAll(() => {
    applyProxyEnabled(true);
  });

  beforeEach(() => {
    const db = getDb();
    strategyBefore = getRoutingStrategy();
    setRoutingStrategy('priority');
    db.prepare('DELETE FROM api_keys').run();
    db.prepare('DELETE FROM requests').run();
    for (const platform of ['groq', 'google']) {
      const { encrypted, iv, authTag } = encrypt(`${platform}_responses_tool_image_test`);
      db.prepare(`
        INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
        VALUES (?, 't', ?, ?, ?, 'healthy', 1)
      `).run(platform, encrypted, iv, authTag);
    }
    // Isolate the catalog: a text-only model is first in priority, so a request
    // not recognized as carrying an image would land on it instead of vision.
    enabledBefore = (db.prepare('SELECT id FROM models WHERE enabled = 1').all() as { id: number }[]).map(r => r.id);
    db.prepare('UPDATE models SET enabled = 0').run();
    addedIds = [addModel('resp-tool-image-text-only', false, 1)];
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

  it('routes a function_call_output image to a vision model and forwards the pixels', async () => {
    addedIds.push(addModel('resp-tool-image-vision', true, 2));
    const bodies = mockGroq();
    const { status, headers } = await request(app, {
      model: 'auto',
      tools: [VIEW_IMAGE_TOOL],
      input: viewImageTurns([{ type: 'input_image', image_url: `data:image/png;base64,${PNG}` }]),
    });

    expect(status).toBe(200);
    expect(headers.get('x-routed-via')).toBe('groq/resp-tool-image-vision');
    const msgs = bodies[0].messages;
    const toolIdx = msgs.findIndex((m: any) => m.role === 'tool');
    expect(msgs[toolIdx - 1].tool_calls[0].id).toBe('call_view1');
    expect(msgs[toolIdx].tool_call_id).toBe('call_view1');
    expect(typeof msgs[toolIdx].content).toBe('string');
    expect(msgs[toolIdx].content.length).toBeGreaterThan(0);
    expect(msgs[toolIdx + 1]).toEqual({
      role: 'user',
      content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${PNG}` } }],
    });
  });

  it('keeps both text and image when function_call_output returns both', async () => {
    addedIds.push(addModel('resp-tool-image-vision', true, 2));
    const bodies = mockGroq();
    const { status } = await request(app, {
      model: 'auto',
      tools: [VIEW_IMAGE_TOOL],
      input: viewImageTurns([
        { type: 'input_text', text: 'shot.png (1920x1080)' },
        { type: 'input_image', image_url: `data:image/jpeg;base64,${PNG}` },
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
    addedIds.push(addModel('gemini-resp-tool-image-test', true, 2, 'google'));
    const origFetch = global.fetch;
    const bodies: any[] = [];
    vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      const urlStr = typeof url === 'string' ? url : url.toString();
      if (urlStr.includes('generativelanguage.googleapis.com') && urlStr.includes('gemini-resp-tool-image-test')) {
        bodies.push(JSON.parse(String((init as RequestInit).body)));
        return new Response(JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'a login form' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, totalTokenCount: 13 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return origFetch(url, init);
    });

    const { status, headers } = await request(app, {
      model: 'auto',
      tools: [VIEW_IMAGE_TOOL],
      input: viewImageTurns([{ type: 'input_image', image_url: `data:image/png;base64,${PNG}` }]),
    });

    expect(status).toBe(200);
    expect(headers.get('x-routed-via')).toBe('google/gemini-resp-tool-image-test');
    const contents = bodies[0].contents;
    const fnIdx = contents.findIndex((c: any) => c.parts.some((p: any) => p.functionResponse));
    expect(contents[fnIdx].parts[0].functionResponse.id).toBe('call_view1');
    expect(contents[fnIdx + 1].parts).toContainEqual({ inlineData: { mimeType: 'image/png', data: PNG } });
  });

  it('answers 422 no_vision_model when no vision model is enabled', async () => {
    const bodies = mockGroq();
    const { status, body } = await request(app, {
      model: 'auto',
      tools: [VIEW_IMAGE_TOOL],
      input: viewImageTurns([{ type: 'input_image', image_url: `data:image/png;base64,${PNG}` }]),
    });

    expect(status).toBe(422);
    expect(body.error.code).toBe('no_vision_model');
    expect(bodies).toHaveLength(0);
  });

  it('answers 422 unsupported_image_input for a file_id-only input_image inside function_call_output', async () => {
    addedIds.push(addModel('resp-tool-image-vision', true, 2));
    const bodies = mockGroq();
    const { status, body } = await request(app, {
      model: 'auto',
      tools: [VIEW_IMAGE_TOOL],
      input: viewImageTurns([{ type: 'input_image', file_id: 'file_abc' }]),
    });

    expect(status).toBe(422);
    expect(body.error.code).toBe('unsupported_image_input');
    expect(bodies).toHaveLength(0);
  });

  it('leaves a text-only function_call_output array as a plain tool message', async () => {
    const bodies = mockGroq();
    const { status } = await request(app, {
      model: 'auto',
      tools: [VIEW_IMAGE_TOOL],
      input: viewImageTurns([{ type: 'input_text', text: 'line 1\nline 2' }]),
    });

    expect(status).toBe(200);
    const msgs = bodies[0].messages;
    expect(msgs[msgs.length - 1]).toMatchObject({ role: 'tool', tool_call_id: 'call_view1', content: 'line 1\nline 2' });
  });
});
