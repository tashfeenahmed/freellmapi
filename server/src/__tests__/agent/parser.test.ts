import { describe, it, expect } from 'vitest';

import {
  createDefaultTools,
  formatOpenAITools,
  formatSystemPromptWithTools,
  parseToolCalls,
} from '../../agent/index.js';

describe('tool formatting', () => {
  const tools = createDefaultTools();

  it('formats tools as OpenAI function definitions', () => {
    const openAITools = formatOpenAITools(tools);
    expect(openAITools.length).toBe(9);
    expect(openAITools[0].type).toBe('function');
    expect(openAITools[0].function.name).toBe('run_command');
    expect(openAITools[0].function.parameters).toBe(tools[0].parameters);
  });

  it('documents every tool and the text call syntax in the system prompt', () => {
    const systemPrompt = formatSystemPromptWithTools(tools, 'Base prompt here.');
    expect(systemPrompt.startsWith('Base prompt here.')).toBe(true);
    for (const t of tools) expect(systemPrompt).toContain(`### ${t.name}(`);
    expect(systemPrompt).toContain('<tool_call name="read_file">');
  });

  it('omits tool calling instructions when no tools are available', () => {
    const systemPrompt = formatSystemPromptWithTools([], 'Chat prompt.');
    expect(systemPrompt.startsWith('Chat prompt.')).toBe(true);
    expect(systemPrompt).toContain('## Response Formatting');
    expect(systemPrompt).not.toContain('## Tool Calling Instructions');
    expect(systemPrompt).not.toContain('<tool_call');
  });
});

describe('parseToolCalls', () => {
  it('parses native OpenAI tool calls', () => {
    const nativeCalls = [
      {
        id: 'call_123',
        type: 'function' as const,
        function: {
          name: 'read_file',
          arguments: '{"path": "src/index.ts", "offset": 1, "limit": 20}',
        },
      },
    ];

    const result = parseToolCalls('I am going to inspect index.ts', nativeCalls);
    expect(result.thought).toBe('I am going to inspect index.ts');
    expect(result.toolCalls.length).toBe(1);
    expect(result.toolCalls[0].id).toBe('call_123');
    expect(result.toolCalls[0].name).toBe('read_file');
    expect(result.toolCalls[0].arguments).toEqual({ path: 'src/index.ts', offset: 1, limit: 20 });
  });

  it('prefers native tool calls over text tags', () => {
    const nativeCalls = [
      {
        id: 'native_1',
        type: 'function' as const,
        function: { name: 'write_file', arguments: '{"path": "native.txt", "content": "hello"}' },
      },
    ];

    const parsed = parseToolCalls('<tool_call name="read_file">{"path":"x"}</tool_call>', nativeCalls);
    expect(parsed.toolCalls.length).toBe(1);
    expect(parsed.toolCalls[0].id).toBe('native_1');
    expect(parsed.toolCalls[0].name).toBe('write_file');
    expect(parsed.toolCalls[0].arguments).toEqual({ path: 'native.txt', content: 'hello' });
  });

  it('parses <tool_call name="..."> tags from model text', () => {
    const llmOutput = `Let me check the repository files first.
<tool_call name="read_file">
{
  "path": "package.json",
  "offset": 1,
  "limit": 50
}
</tool_call>
And then I will check git status:
<tool_call name="run_command">
{"command": "git status"}
</tool_call>`;

    const parsed = parseToolCalls(llmOutput);
    expect(parsed.thought).toContain('Let me check the repository files first.');
    expect(parsed.thought).toContain('And then I will check git status:');
    expect(parsed.thought).not.toContain('<tool_call');
    expect(parsed.toolCalls.length).toBe(2);
    expect(parsed.toolCalls[0].name).toBe('read_file');
    expect(parsed.toolCalls[0].arguments).toEqual({ path: 'package.json', offset: 1, limit: 50 });
    expect(parsed.toolCalls[1].name).toBe('run_command');
    expect(parsed.toolCalls[1].arguments).toEqual({ command: 'git status' });
  });

  it('parses tags whose name is inside the JSON body', () => {
    const llmOutput = `Thinking about editing file.
<tool_call>
{
  "name": "edit_file",
  "arguments": {
    "path": "foo.ts",
    "target": "a",
    "replacement": "b"
  }
}
</tool_call>`;

    const parsed = parseToolCalls(llmOutput);
    expect(parsed.toolCalls.length).toBe(1);
    expect(parsed.toolCalls[0].name).toBe('edit_file');
    expect(parsed.toolCalls[0].arguments).toEqual({ path: 'foo.ts', target: 'a', replacement: 'b' });
  });

  it('parses self-closing tags with a single-quoted arguments attribute', () => {
    const llmOutput = `Running glob search for typescript files:
<tool_call name="glob_search" arguments='{"pattern": "*.ts"}' />
Done with search call.`;

    const parsed = parseToolCalls(llmOutput);
    expect(parsed.thought).toContain('Running glob search for typescript files:');
    expect(parsed.thought).toContain('Done with search call.');
    expect(parsed.thought).not.toContain('<tool_call');
    expect(parsed.toolCalls.length).toBe(1);
    expect(parsed.toolCalls[0].name).toBe('glob_search');
    expect(parsed.toolCalls[0].arguments).toEqual({ pattern: '*.ts' });
  });

  it('parses tags whose body is wrapped in a markdown code fence', () => {
    const raw = `I will run a command:
<tool_call name="run_command">
\`\`\`json
{
  "command": "npm test"
}
\`\`\`
</tool_call>`;

    const parsed = parseToolCalls(raw);
    expect(parsed.toolCalls.length).toBe(1);
    expect(parsed.toolCalls[0].name).toBe('run_command');
    expect(parsed.toolCalls[0].arguments).toEqual({ command: 'npm test' });
  });

  it('tolerates trailing commas and unquoted keys', () => {
    const raw = `<tool_call name="read_file">
{
  path: "test.txt",
  offset: 5,
}
</tool_call>`;

    const parsed = parseToolCalls(raw);
    expect(parsed.toolCalls.length).toBe(1);
    expect(parsed.toolCalls[0].name).toBe('read_file');
    expect(parsed.toolCalls[0].arguments).toEqual({ path: 'test.txt', offset: 5 });
  });

  it('returns no calls for plain text', () => {
    const parsed = parseToolCalls('  The answer is 42.  ');
    expect(parsed.toolCalls).toEqual([]);
    expect(parsed.thought).toBe('The answer is 42.');
  });
});
