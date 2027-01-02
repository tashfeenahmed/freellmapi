// Project slash commands: markdown prompt files the project keeps for its
// agents. The same files Claude Code (.claude/commands) and Antigravity
// (.agent/workflows) read work here, plus FreeLLMAPI's own folder. A file
// `review-pr.md` becomes `/review-pr`; `$ARGUMENTS` in it is replaced by
// whatever follows the command.

import * as fs from 'node:fs';
import * as path from 'node:path';

export const COMMAND_DIRS = ['.freellmapi/commands', '.claude/commands', '.agent/workflows', '.agents/workflows'];

const MAX_COMMANDS = 100;
const MAX_COMMAND_BYTES = 50_000;
const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface CustomCommand {
  name: string;
  description: string;
  /** The prompt, front matter removed. */
  body: string;
  /** Where it came from, relative to the workspace. */
  source: string;
}

/** Splits optional `---` front matter from the body and reads its `description:`. */
function parse(text: string): { description: string; body: string } {
  const normalized = text.replace(/\r\n/g, '\n');
  const front = /^---\n([\s\S]*?)\n---\n?/.exec(normalized);
  const body = (front ? normalized.slice(front[0].length) : normalized).trim();
  const declared = front ? /^description:\s*(.+)$/m.exec(front[1])?.[1].trim().replace(/^["']|["']$/g, '') : undefined;
  const firstLine = body.split('\n').find((l) => l.trim())?.replace(/^#+\s*/, '').trim() ?? '';
  return { description: (declared || firstLine).slice(0, 200), body };
}

/** The project's commands, first folder winning on a name clash. Unreadable files are skipped. */
export function listCustomCommands(workspace: string): CustomCommand[] {
  const found = new Map<string, CustomCommand>();
  for (const dir of COMMAND_DIRS) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(workspace, dir), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
      const name = entry.name.slice(0, -3).toLowerCase();
      if (!NAME.test(name) || found.has(name)) continue;
      const file = path.join(workspace, dir, entry.name);
      try {
        if (fs.statSync(file).size > MAX_COMMAND_BYTES) continue;
        const { description, body } = parse(fs.readFileSync(file, 'utf8'));
        if (body) found.set(name, { name, description, body, source: `${dir}/${entry.name}` });
      } catch {
        // Unreadable: skip it.
      }
      if (found.size >= MAX_COMMANDS) break;
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** The prompt a command sends: `$ARGUMENTS` replaced, or the arguments appended when it has none. */
export function expandCommand(body: string, args: string): string {
  if (body.includes('$ARGUMENTS')) return body.split('$ARGUMENTS').join(args);
  return args ? `${body}\n\n${args}` : body;
}
