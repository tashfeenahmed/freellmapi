// Tool formatting for the gateway request and tool-call parsing of its reply.
// Models that support native function calling return `tool_calls`; open-weight
// models that don't are taught a `<tool_call>` text dialect in the system prompt.

import { randomUUID } from 'node:crypto';
import type {
  ToolDefinition,
  OpenAIFunctionDefinition,
  OpenAIToolCall,
  ParsedToolCall,
} from './types.js';

export function formatOpenAITools(tools: ToolDefinition[]): OpenAIFunctionDefinition[] {
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

/**
 * Appends tool documentation and the `<tool_call>` text syntax to a base prompt,
 * so models without native function calling can still call tools.
 */
export function formatSystemPromptWithTools(
  tools: ToolDefinition[],
  basePrompt: string = 'You are an autonomous AI software engineering assistant.',
): string {
  const formatting = `## Response Formatting
Respond in GitHub-flavored Markdown:
- Use headings and bullet points where they help.
- Put code, configs, diffs and terminal output in fenced code blocks with a language identifier. When showing a file, put its path at the top of the block.
- Render directory structures as a tree inside a \`\`\`text block.
- End with a short summary of what you did and the outcome.`;

  if (tools.length === 0) {
    return `${basePrompt}\n\n${formatting}\n`;
  }

  // Native function calling already carries each tool's full JSON schema, so
  // the prompt only lists a compact signature per tool. That is enough for
  // models on the <tool_call> text dialect and saves thousands of tokens on
  // every request for the rest.
  const toolDescriptions = tools
    .map((t) => {
      const required = new Set(t.parameters.required ?? []);
      const params = Object.entries(t.parameters.properties)
        .map(([name, schema]) => `${name}${required.has(name) ? '' : '?'}: ${schema.enum ? schema.enum.join('|') : schema.type}`)
        .join(', ');
      return `### ${t.name}(${params})\n${t.description}`;
    })
    .join('\n\n');

  return `${basePrompt}

${formatting}

## Tool Calling Instructions
You have these tools to inspect, modify, and run things in the project (\`?\` marks an optional argument):

${toolDescriptions}

### How to Call Tools:
To invoke a tool, output a \`<tool_call>\` XML tag with the tool name attribute and a valid JSON object of arguments inside.
Example:
<tool_call name="read_file">
{"path": "package.json", "offset": 1, "limit": 50}
</tool_call>

You may include reasoning or explanation before or between tool calls. When you have satisfied the user's request and no more tool calls are needed, provide your final response directly without <tool_call> tags.
`;
}

/** Strips surrounding whitespace and a Markdown code fence. */
export function cleanJsonString(raw: string): string {
  let cleaned = raw.trim();
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```[a-zA-Z]*\n?/, '').replace(/\n?```$/, '').trim();
  }
  return cleaned;
}

/**
 * Parses tool arguments, tolerating trailing commas and unquoted keys.
 * Falls back to `{ raw }` when the text is not JSON at all.
 */
export function parseJsonSafe(raw: string): Record<string, unknown> {
  const cleaned = cleanJsonString(raw);
  try {
    const parsed = JSON.parse(cleaned);
    if (typeof parsed === 'object' && parsed !== null) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    const sanitized = cleaned
      .replace(/,\s*([}\]])/g, '$1')
      .replace(/([{,]\s*)([a-zA-Z0-9_$]+)\s*:/g, '$1"$2":');
    try {
      const parsed = JSON.parse(sanitized);
      if (typeof parsed === 'object' && parsed !== null) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // fall through
    }
    return { raw: cleaned };
  }
}

export interface ParseResult {
  thought: string;
  toolCalls: ParsedToolCall[];
}

/**
 * Returns the native `tool_calls` when the gateway sent any; otherwise extracts
 * calls from the text, in these forms:
 *   A: <tool_call name="tool">{...args}</tool_call>
 *   B: <tool_call>{"name": "tool", "arguments": {...}}</tool_call>
 *   C: <tool_call name="tool" arguments='{...}' />
 * `thought` is the text with the tags removed.
 */
export function parseToolCalls(
  content: string = '',
  nativeToolCalls?: OpenAIToolCall[],
): ParseResult {
  const toolCalls: ParsedToolCall[] = [];

  if (Array.isArray(nativeToolCalls) && nativeToolCalls.length > 0) {
    for (const nCall of nativeToolCalls) {
      if (nCall.type === 'function' && nCall.function) {
        toolCalls.push({
          id: nCall.id || `call_${randomUUID().slice(0, 8)}`,
          name: nCall.function.name,
          arguments: parseJsonSafe(nCall.function.arguments || '{}'),
          raw: nCall.function.arguments,
        });
      }
    }
    return { thought: content.trim(), toolCalls };
  }

  let remainingText = content;

  // Forms A and B.
  const tagRegex = /<tool_call(?:\s+name=["']([^"']+)["'])?>([\s\S]*?)<\/tool_call>/gi;
  let match: RegExpExecArray | null;

  while ((match = tagRegex.exec(content)) !== null) {
    const rawTag = match[0];
    let toolName = match[1]?.trim();
    const innerBody = match[2]?.trim() || '';
    let toolArgs: Record<string, unknown> = {};

    if (innerBody) {
      const parsedBody = parseJsonSafe(innerBody);
      if (!toolName) {
        if (typeof parsedBody.name === 'string') {
          toolName = parsedBody.name;
          toolArgs = (parsedBody.arguments || parsedBody.args || parsedBody.parameters || parsedBody) as Record<string, unknown>;
          if (toolArgs === parsedBody) {
            const { name: _omit, ...rest } = parsedBody;
            toolArgs = rest;
          }
        }
      } else if (parsedBody.arguments && typeof parsedBody.arguments === 'object') {
        toolArgs = parsedBody.arguments as Record<string, unknown>;
      } else if (parsedBody.args && typeof parsedBody.args === 'object') {
        toolArgs = parsedBody.args as Record<string, unknown>;
      } else {
        toolArgs = parsedBody;
      }
    }

    if (toolName) {
      toolCalls.push({
        id: `call_${randomUUID().slice(0, 8)}`,
        name: toolName,
        arguments: toolArgs,
        raw: rawTag,
      });
    }

    remainingText = remainingText.replace(rawTag, '');
  }

  // Form C.
  const selfClosingRegex = /<tool_call\s+([^>]*?)\/>/gi;
  while ((match = selfClosingRegex.exec(content)) !== null) {
    const rawTag = match[0];
    const attrsStr = match[1];
    const nameMatch = attrsStr.match(/\bname=(?:"([^"]+)"|'([^']+)')/i);
    const argsMatch = attrsStr.match(/\b(?:args|arguments)=(?:"([^"]*)"|'([^']*)')/i);
    const name = (nameMatch ? nameMatch[1] || nameMatch[2] : '')?.trim();
    const argsStr = (argsMatch ? argsMatch[1] || argsMatch[2] : '')?.trim();
    if (name) {
      toolCalls.push({
        id: `call_${randomUUID().slice(0, 8)}`,
        name,
        arguments: parseJsonSafe(argsStr || '{}'),
        raw: rawTag,
      });
      remainingText = remainingText.replace(rawTag, '');
    }
  }

  return { thought: remainingText.trim(), toolCalls };
}
