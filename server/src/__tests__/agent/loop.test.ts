import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';

import { AgentLoop, createSubagentTool } from '../../agent/index.js';
import type { AgentLoopOptions, AgentMessage, OpenAIToolCall, ParsedToolCall, ToolResult } from '../../agent/index.js';

type Reply = { content?: string; tool_calls?: OpenAIToolCall[] };

function toolCall(id: string, name: string, args: Record<string, unknown>): OpenAIToolCall {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

/** A fetch stub that answers each request with the next scripted reply and records the request bodies. */
function scriptedFetch(replies: Reply[]) {
  const bodies: any[] = [];
  const urls: string[] = [];
  const headers: Record<string, string>[] = [];
  let i = 0;
  const fetchImpl = vi.fn(async (url: any, init: any) => {
    urls.push(String(url));
    headers.push(init.headers);
    bodies.push(JSON.parse(init.body));
    const reply = replies[Math.min(i++, replies.length - 1)];
    return new Response(JSON.stringify({ choices: [{ message: reply }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, bodies, urls, headers };
}

let tempDir: string;

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'freellm-agent-loop-'));
});

afterEach(async () => {
  try {
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Windows file lock safety
  }
});

function baseOptions(overrides: Partial<AgentLoopOptions> = {}): AgentLoopOptions {
  return {
    gatewayUrl: 'http://127.0.0.1:3001/v1/',
    apiKey: 'test-key',
    model: 'test-model',
    workspaceDir: tempDir,
    requireApproval: new Set<string>(),
    ...overrides,
  };
}

describe('AgentLoop', () => {
  it('asks approve() only for tools in requireApproval', async () => {
    const { fetchImpl } = scriptedFetch([
      { content: 'Writing a file.', tool_calls: [toolCall('c1', 'write_file', { path: 'a.txt', content: 'hello' })] },
      { content: 'Running a command.', tool_calls: [toolCall('c2', 'run_command', { command: 'node -e "1"' })] },
      { content: 'All done.' },
    ]);
    const approve = vi.fn(async (_call: ParsedToolCall) => true);

    const loop = new AgentLoop(baseOptions({ fetchImpl, approve, requireApproval: new Set(['run_command']) }));
    const result = await loop.run('Write a file then run a command', []);

    expect(result).toEqual({
      ok: true,
      output: 'All done.',
      iterations: 3,
      messages: expect.any(Array),
      contextStart: 0,
      digest: '',
      changedFiles: ['a.txt'],
    });
    expect(approve).toHaveBeenCalledTimes(1);
    expect(approve.mock.calls[0][0].name).toBe('run_command');
    expect(await fs.readFile(path.join(tempDir, 'a.txt'), 'utf8')).toBe('hello');
  }, 15000);

  it('feeds a denial back as the tool result and does not run the tool', async () => {
    const { fetchImpl, bodies } = scriptedFetch([
      { content: 'Writing.', tool_calls: [toolCall('c1', 'write_file', { path: 'denied.txt', content: 'x' })] },
      { content: 'Understood, stopping.' },
    ]);
    const approve = vi.fn(async () => false);
    const results: Array<{ id: string; name: string; result: ToolResult }> = [];
    const approvals: Array<{ id: string; name: string; args: Record<string, unknown> }> = [];

    const loop = new AgentLoop(baseOptions({ fetchImpl, approve, requireApproval: new Set(['write_file']) }));
    loop.on('tool_result', (e) => results.push(e));
    loop.on('approval_required', (e) => approvals.push(e));
    const result = await loop.run('Write denied.txt', []);

    expect(result.ok).toBe(true);
    expect(approvals).toEqual([{ id: 'c1', name: 'write_file', args: { path: 'denied.txt', content: 'x' } }]);
    expect(results).toHaveLength(1);
    expect(results[0].result.success).toBe(false);
    await expect(fs.access(path.join(tempDir, 'denied.txt'))).rejects.toThrow();

    const toolMsg = bodies[1].messages.find((m: any) => m.role === 'tool');
    expect(toolMsg).toEqual({ role: 'tool', content: 'The user denied this command.', name: 'write_file', tool_call_id: 'c1' });
  });

  it('denies a tool that needs approval when no approve() is given', async () => {
    const { fetchImpl, bodies } = scriptedFetch([
      { tool_calls: [toolCall('c1', 'write_file', { path: 'nope.txt', content: 'x' })] },
      { content: 'ok' },
    ]);
    const loop = new AgentLoop(baseOptions({ fetchImpl, requireApproval: new Set(['write_file']) }));
    await loop.run('go', []);

    await expect(fs.access(path.join(tempDir, 'nope.txt'))).rejects.toThrow();
    expect(bodies[1].messages.find((m: any) => m.role === 'tool').content).toBe('The user denied this command.');
  });

  it('runs a multi-step loop to completion and emits events in order', async () => {
    await fs.writeFile(path.join(tempDir, 'data.txt'), 'Sample target data inside');
    const { fetchImpl } = scriptedFetch([
      { content: 'Let me read data.txt to answer.', tool_calls: [toolCall('call_read_1', 'read_file', { path: 'data.txt' })] },
      { content: 'The file contains: Sample target data inside' },
    ]);

    const loop = new AgentLoop(baseOptions({ fetchImpl }));
    const events: string[] = [];
    let toolOutput = '';
    loop.on('message', (m) => events.push(`message:${m.role}`));
    loop.on('tool_call', (tc) => events.push(`tool_call:${tc.name}`));
    loop.on('tool_result', (tr) => {
      events.push(`tool_result:${tr.name}`);
      toolOutput = tr.result.output ?? '';
    });
    loop.on('finish', (f) => events.push(`finish:${f.iterations}:${f.result}`));

    const result = await loop.run('Read data.txt and tell me what it says', []);

    expect(result).toEqual({ ok: true, output: 'The file contains: Sample target data inside', iterations: 2, messages: expect.any(Array), contextStart: 0, digest: '' });
    expect(toolOutput).toContain('1: Sample target data inside');
    expect(events).toEqual([
      'message:assistant',
      'tool_call:read_file',
      'tool_result:read_file',
      'message:assistant',
      'finish:2:The file contains: Sample target data inside',
    ]);
  });

  it('sends text-dialect results back as one user message, with no role:tool anywhere', async () => {
    const firstReply =
      'Writing two files.\n' +
      '<tool_call name="write_file">{"path": "one.txt", "content": "first"}</tool_call>\n' +
      '<tool_call name="write_file">{"path": "two.txt", "content": "second"}</tool_call>';
    const { fetchImpl, bodies } = scriptedFetch([{ content: firstReply }, { content: 'Files created.' }]);
    const ids: string[] = [];
    const loop = new AgentLoop(baseOptions({ fetchImpl }));
    loop.on('tool_call', (c) => ids.push(c.id));
    const result = await loop.run('Write the files', []);

    expect(result.ok).toBe(true);
    expect(await fs.readFile(path.join(tempDir, 'one.txt'), 'utf8')).toBe('first');
    expect(await fs.readFile(path.join(tempDir, 'two.txt'), 'utf8')).toBe('second');

    const msgs = bodies[1].messages;
    expect(msgs.map((m: any) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(msgs[2]).toEqual({ role: 'assistant', content: firstReply });
    expect(msgs[3]).toEqual({
      role: 'user',
      content:
        `[tool_result name=write_file id=${ids[0]}]\nSuccessfully wrote 5 bytes to one.txt\n\n` +
        `[tool_result name=write_file id=${ids[1]}]\nSuccessfully wrote 6 bytes to two.txt`,
    });
  });

  it('sends native results as role:tool messages paired with the assistant tool_calls', async () => {
    await fs.writeFile(path.join(tempDir, 'data.txt'), 'hello');
    const { fetchImpl, bodies } = scriptedFetch([
      {
        content: 'Reading.',
        tool_calls: [
          toolCall('c1', 'read_file', { path: 'data.txt' }),
          // The gateway left the id out: the loop must invent one and use it on both sides.
          { type: 'function', function: { name: 'list_directory', arguments: '{}' } } as OpenAIToolCall,
        ],
      },
      { content: 'Done.' },
    ]);
    await new AgentLoop(baseOptions({ fetchImpl })).run('Read it', []);

    const msgs = bodies[1].messages;
    expect(msgs.map((m: any) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'tool']);
    const assistant = msgs[2];
    expect(assistant.content).toBe('Reading.');
    expect(assistant.tool_calls).toHaveLength(2);
    expect(assistant.tool_calls[0]).toEqual(toolCall('c1', 'read_file', { path: 'data.txt' }));
    const generatedId = assistant.tool_calls[1].id;
    expect(generatedId).toMatch(/^call_/);
    expect(assistant.tool_calls[1].function).toEqual({ name: 'list_directory', arguments: '{}' });

    expect(msgs[3]).toEqual({ role: 'tool', name: 'read_file', tool_call_id: 'c1', content: '1: hello' });
    expect(msgs[4].tool_call_id).toBe(generatedId);
    expect(msgs[4].name).toBe('list_directory');
  });

  it('posts to <gatewayUrl>/chat/completions with the key, model, tools and max_tokens', async () => {
    const { fetchImpl, bodies, urls, headers } = scriptedFetch([{ content: 'Done.' }]);
    await new AgentLoop(baseOptions({ fetchImpl })).run('Hello', []);

    expect(urls[0]).toBe('http://127.0.0.1:3001/v1/chat/completions');
    expect(headers[0].Authorization).toBe('Bearer test-key');
    expect(bodies[0].model).toBe('test-model');
    expect(bodies[0].max_tokens).toBe(8192);
    expect(bodies[0].tools.map((t: any) => t.function.name)).toHaveLength(9);

    const custom = scriptedFetch([{ content: 'Done.' }]);
    await new AgentLoop(baseOptions({ fetchImpl: custom.fetchImpl, maxTokens: 16384 })).run('Hello', []);
    expect(custom.bodies[0].max_tokens).toBe(16384);
  });

  it('continues from history: system prompt, then history, then the new prompt', async () => {
    const { fetchImpl, bodies } = scriptedFetch([{ content: 'Second answer.' }]);
    const loop = new AgentLoop(baseOptions({ fetchImpl, systemPrompt: 'Custom base prompt.' }));
    await loop.run('Second question', [
      { role: 'user', content: 'First question' },
      { role: 'assistant', content: 'First answer.' },
    ]);

    const msgs = bodies[0].messages;
    expect(msgs).toHaveLength(4);
    expect(msgs[0].role).toBe('system');
    expect(msgs[0].content.startsWith('Custom base prompt.')).toBe(true);
    expect(msgs.slice(1)).toEqual([
      { role: 'user', content: 'First question' },
      { role: 'assistant', content: 'First answer.' },
      { role: 'user', content: 'Second question' },
    ]);
  });

  it('returns the conversation it produced, without the system prompt, for the next turn', async () => {
    const { fetchImpl } = scriptedFetch([
      { content: '', tool_calls: [toolCall('call_1', 'list_directory', { path: '.' })] },
      { content: 'Done.' },
    ]);
    const loop = new AgentLoop(baseOptions({ fetchImpl }));
    const result = await loop.run('Look around', [{ role: 'user', content: 'Earlier' }]);

    const shape = result.messages.map((m) => ({ role: m.role, content: m.content, tool_call_id: m.tool_call_id }));
    expect(shape[0]).toEqual({ role: 'user', content: 'Earlier', tool_call_id: undefined });
    expect(shape[1]).toEqual({ role: 'user', content: 'Look around', tool_call_id: undefined });
    expect(result.messages[2].role).toBe('assistant');
    expect(result.messages[2].tool_calls?.[0].id).toBe('call_1');
    expect(shape[3].role).toBe('tool');
    expect(shape[3].tool_call_id).toBe('call_1');
    expect(shape[4]).toEqual({ role: 'assistant', content: 'Done.', tool_call_id: undefined });
    expect(result.messages).toHaveLength(5);
  });

  it('stops when the AbortSignal fires', async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn(async () => {
      controller.abort();
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '<tool_call name="read_file">{"path": "any"}</tool_call>' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const loop = new AgentLoop(baseOptions({ fetchImpl }));
    const toolCalls: string[] = [];
    loop.on('tool_call', (c) => toolCalls.push(c.name));
    const result = await loop.run('Execute task', [], controller.signal);

    expect(result.ok).toBe(false);
    expect(result.error).toContain('aborted');
    expect(toolCalls).toEqual([]);
  });

  it('pauses (rather than fails) at maxIterations', async () => {
    const { fetchImpl } = scriptedFetch([
      { tool_calls: [toolCall('c', 'list_directory', {})] },
    ]);
    const finish = vi.fn();
    const loop = new AgentLoop(baseOptions({ fetchImpl, maxIterations: 2 }));
    loop.on('finish', finish);
    const result = await loop.run('loop forever', []);

    expect(result).toEqual({
      ok: false,
      paused: true,
      error: 'Paused after 2 steps. Continue to let the agent keep going.',
      iterations: 2,
      messages: expect.any(Array),
      contextStart: 0,
      digest: '',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(finish).not.toHaveBeenCalled();
  });

  it('reports a gateway HTTP error and emits error without needing a listener', async () => {
    const fetchImpl = vi.fn(async () => new Response('Rate limit reached', { status: 429 })) as unknown as typeof fetch;

    const quiet = await new AgentLoop(baseOptions({ fetchImpl })).run('Hello', []);
    expect(quiet.ok).toBe(false);
    expect(quiet.error).toContain('HTTP 429');

    const loop = new AgentLoop(baseOptions({ fetchImpl }));
    const errors: Error[] = [];
    loop.on('error', (e) => errors.push(e));
    const result = await loop.run('Hello', []);
    expect(result).toEqual({
      ok: false,
      error: 'Failed to communicate with LLM gateway: Gateway returned HTTP 429: Rate limit reached',
      iterations: 1,
      messages: expect.any(Array),
      contextStart: 0,
      digest: '',
    });
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain('HTTP 429');
  });

  it('passes workspaceDir to the tool context', async () => {
    const seen: string[] = [];
    const { fetchImpl } = scriptedFetch([
      { tool_calls: [toolCall('c1', 'probe', {})] },
      { content: 'done' },
    ]);
    const loop = new AgentLoop(baseOptions({
      fetchImpl,
      tools: [{
        name: 'probe',
        description: 'records its context',
        parameters: { type: 'object', properties: {} },
        execute: (_args, ctx) => {
          seen.push(ctx?.workspaceDir ?? '');
          return { success: true, output: 'ok' };
        },
      }],
    }));
    await loop.run('probe', []);
    expect(seen).toEqual([tempDir]);
  });

  it('answers every native call left unrun by a cancel, so the saved history stays valid', async () => {
    const controller = new AbortController();
    const signals: Array<AbortSignal | undefined> = [];
    let secondRan = false;
    const { fetchImpl } = scriptedFetch([
      { content: '', tool_calls: [toolCall('call_a', 'first', {}), toolCall('call_b', 'second', {})] },
      { content: 'never reached' },
    ]);
    const loop = new AgentLoop(baseOptions({
      fetchImpl,
      tools: [
        {
          name: 'first',
          description: 'cancels the run while it works',
          parameters: { type: 'object', properties: {} },
          execute: (_args, ctx) => {
            signals.push(ctx?.signal);
            controller.abort();
            return { success: true, output: 'first done' };
          },
        },
        {
          name: 'second',
          description: 'must not run',
          parameters: { type: 'object', properties: {} },
          execute: () => {
            secondRan = true;
            return { success: true, output: 'second done' };
          },
        },
      ],
    }));
    const result = await loop.run('two calls', [], controller.signal);

    expect(result.ok).toBe(false);
    expect(secondRan).toBe(false);
    expect(signals).toEqual([controller.signal]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const tail = result.messages.slice(1).map((m) => ({ role: m.role, id: m.tool_call_id, content: m.content }));
    expect(result.messages[1].tool_calls?.map((c) => c.id)).toEqual(['call_a', 'call_b']);
    expect(tail).toEqual([
      { role: 'assistant', id: undefined, content: '' },
      { role: 'tool', id: 'call_a', content: 'first done' },
      { role: 'tool', id: 'call_b', content: 'Cancelled by the user.' },
    ]);
  });

  it('streams SSE deltas, extracts reasoning and X-Routed-Via model attribution', async () => {
    const encoder = new TextEncoder();
    const sseBody = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunks = [
          'data: {"model":"fallback-m","choices":[{"delta":{"reasoning_content":"Plan step 1. "}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"<think>Inspecting carefully.</think>Final "}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"answer."}}]}\n\n',
          'data: [DONE]\n\n',
        ];
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });
    const fetchImpl = vi.fn(async () => {
      return new Response(sseBody, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream', 'X-Routed-Via': 'groq/llama-3.3-70b' },
      });
    }) as unknown as typeof fetch;

    const phases: string[] = [];
    const rDeltas: string[] = [];
    const mDeltas: string[] = [];
    const emitted: Array<{ content: string; model?: string; reasoning?: string }> = [];

    const loop = new AgentLoop(baseOptions({ fetchImpl }));
    loop.on('phase', (p) => phases.push(p.phase));
    loop.on('reasoning_delta', (d) => rDeltas.push(d.text));
    loop.on('message_delta', (d) => mDeltas.push(d.text));
    loop.on('message', (m) => emitted.push({ content: m.content, model: m.model, reasoning: m.reasoning }));

    const result = await loop.run('Explain this', []);
    expect(result.ok).toBe(true);
    expect(result.output).toBe('Final answer.');
    expect(phases).toEqual(['thinking', 'responding']);
    expect(rDeltas.join('')).toBe('Plan step 1. Inspecting carefully.');
    expect(mDeltas.join('')).toBe('Final answer.');
    expect(emitted).toEqual([
      {
        content: 'Final answer.',
        model: 'groq/llama-3.3-70b',
        reasoning: 'Plan step 1. \nInspecting carefully.',
      },
    ]);
    const saved = result.messages.find((m: AgentMessage) => m.role === 'assistant');
    expect(saved?.model).toBe('groq/llama-3.3-70b');
    expect(saved?.reasoning).toBe('Plan step 1. \nInspecting carefully.');
  });

  it('runs consecutive read-only tool calls in parallel and preserves result order', async () => {
    await fs.writeFile(path.join(tempDir, 'a.txt'), 'alpha');
    await fs.writeFile(path.join(tempDir, 'b.txt'), 'beta');
    const started: string[] = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const slowRead = {
      name: 'read_file',
      description: 'read',
      parameters: { type: 'object' as const, properties: { path: { type: 'string' } } },
      execute: async (args: Record<string, unknown>) => {
        const p = String(args.path);
        started.push(p);
        if (p === 'a.txt') await gate;
        else releaseFirst();
        return { success: true, output: `read:${p}` };
      },
    };

    const { fetchImpl, bodies } = scriptedFetch([
      {
        tool_calls: [
          toolCall('c1', 'read_file', { path: 'a.txt' }),
          toolCall('c2', 'read_file', { path: 'b.txt' }),
        ],
      },
      { content: 'Both read.' },
    ]);

    const result = await new AgentLoop(baseOptions({ fetchImpl, tools: [slowRead] })).run('Read both', []);
    expect(result.ok).toBe(true);
    expect(started).toEqual(['a.txt', 'b.txt']);
    expect(bodies[1].messages.slice(-2).map((m: any) => m.content)).toEqual(['read:a.txt', 'read:b.txt']);
  });

  it('runs a read-only spawn_subagent loop and omits mutating tools', async () => {
    await fs.writeFile(path.join(tempDir, 'info.txt'), 'subagent-data');
    const seenToolNames: string[][] = [];
    let step = 0;
    const fetchImpl = vi.fn(async (_url: any, init: any) => {
      const body = JSON.parse(init.body);
      seenToolNames.push((body.tools ?? []).map((t: any) => t.function.name));
      step++;
      if (step === 1) {
        return new Response(
          JSON.stringify({
            choices: [{ message: { tool_calls: [toolCall('s1', 'read_file', { path: 'info.txt' })] } }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json', 'X-Routed-Via': 'openrouter/qwen' } },
        );
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'Found subagent-data in info.txt.' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json', 'X-Routed-Via': 'openrouter/qwen' } },
      );
    }) as unknown as typeof fetch;

    const tool = createSubagentTool({
      gatewayUrl: 'http://127.0.0.1:3001/v1',
      apiKey: 'k',
      defaultModel: 'auto',
      fetchImpl,
    });
    const out = await tool.execute({ task: 'Find info', role: 'explore' }, { workspaceDir: tempDir });
    expect(out.success).toBe(true);
    expect(out.output).toContain('[explore via openrouter/qwen]');
    expect(out.output).toContain('Found subagent-data in info.txt.');
    expect(seenToolNames[0]).toEqual(['read_file', 'glob_search', 'grep_search', 'list_directory']);

    const noRepo = await tool.execute({ task: 'Find info' }, { workspaceDir: '' });
    expect(noRepo.success).toBe(false);
  });
});
