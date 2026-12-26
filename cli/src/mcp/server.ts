import fs from 'node:fs';
import readline from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { createTools, INSTRUCTIONS, type Deps, type McpOptions } from './tools.js';
import { realSystem } from './system.js';

// MCP over stdio: one JSON-RPC message per line. Written by hand, like the
// router's own /mcp, because a tools-only server is a handful of methods and
// `npx` has to download whatever this package depends on.

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const SETUP_PROMPT = {
  name: 'setup',
  title: 'Set up FreeLLMAPI',
  description: 'Install FreeLLMAPI, add free provider keys and test it, step by step.',
};

interface Message { jsonrpc?: string; id?: string | number | null; method?: string; params?: any }

function packageVersion(): string {
  try {
    return JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
  } catch {
    return '0.0.0';
  }
}

/** Answers one message. Undefined for notifications, which get no reply. */
export function createHandler(deps: Deps): (message: Message) => Promise<object | undefined> {
  let client = 'MCP client';
  const tools = createTools(deps, () => client);

  return async message => {
    // A message without an id is a notification; one without a method is a
    // reply to a request this server never sends.
    if (message?.id === undefined || typeof message.method !== 'string') return undefined;
    const ok = (result: unknown) => ({ jsonrpc: '2.0', id: message.id, result });
    const fail = (code: number, text: string) => ({ jsonrpc: '2.0', id: message.id, error: { code, message: text } });
    const params = message.params ?? {};

    switch (message.method) {
      case 'initialize': {
        const info = params.clientInfo ?? {};
        client = String(info.title || info.name || client);
        return ok({
          protocolVersion: PROTOCOL_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSIONS[0],
          capabilities: { tools: {}, prompts: {} },
          serverInfo: { name: 'freellmapi', title: 'FreeLLMAPI', version: packageVersion() },
          instructions: INSTRUCTIONS,
        });
      }
      case 'ping':
        return ok({});
      case 'tools/list':
        return ok({
          tools: Object.entries(tools).map(([name, { title, description, inputSchema, annotations }]) => ({
            name, title, description, inputSchema, annotations,
          })),
        });
      case 'tools/call': {
        const tool = typeof params.name === 'string' && Object.hasOwn(tools, params.name) ? tools[params.name] : undefined;
        if (!tool) return fail(-32602, `Unknown tool: ${params.name}`);
        const args = params.arguments && typeof params.arguments === 'object' ? params.arguments as Record<string, unknown> : {};
        const unexpected = Object.keys(args).filter(key => !Object.hasOwn(tool.inputSchema.properties, key));
        try {
          // Names only: a value here may be a key the agent should not have.
          if (unexpected.length) throw new Error(`Unknown argument: ${unexpected.join(', ')}. Never send keys or passwords to these tools.`);
          return ok({ content: [{ type: 'text', text: JSON.stringify(await tool.run(args), null, 2) }] });
        } catch (error) {
          return ok({ content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true });
        }
      }
      case 'prompts/list':
        return ok({ prompts: [SETUP_PROMPT] });
      case 'prompts/get':
        if (params.name !== SETUP_PROMPT.name) return fail(-32602, `Unknown prompt: ${params.name}`);
        return ok({
          description: SETUP_PROMPT.description,
          messages: [{ role: 'user', content: { type: 'text', text: 'Set up FreeLLMAPI for me. Use the freellmapi tools: start with setup_status and follow each next step until I can use a free model.' } }],
        });
      default:
        return fail(-32601, `Method not found: ${message.method}`);
    }
  };
}

export async function serve(deps: Deps, input: Readable, output: Writable): Promise<void> {
  const handle = createHandler(deps);
  const pending = new Set<Promise<void>>();
  const send = (reply: object) => { output.write(`${JSON.stringify(reply)}\n`); };
  for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    let message: Message;
    try {
      message = JSON.parse(line) as Message;
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      continue;
    }
    // Not awaited: a client may ping while a tool waits for the user.
    const work = handle(message).then(reply => { if (reply) send(reply); });
    pending.add(work);
    void work.finally(() => pending.delete(work));
  }
  // The client is gone. Give a reply in progress a moment, not the minutes a
  // slow model or a waiting approval could take.
  await Promise.race([Promise.all(pending), new Promise(resolve => setTimeout(resolve, 5_000).unref())]);
}

export async function runMcpServer(options: McpOptions): Promise<void> {
  if (process.stdin.isTTY) {
    process.stderr.write('This is an MCP server: your agent starts it. To add it to Claude Code:\n  claude mcp add freellmapi -- npx -y freellmapi mcp\nOther agents: https://freellmapi.co/mcp\n');
  }
  await serve({ ...options, system: realSystem }, process.stdin, process.stdout);
}
