// Learning from finished turns. Two mechanisms:
//
// 1. Command stats (cheap, always on): every command's success or failure is
//    counted per project, and the commands that keep working are listed in the
//    system prompt, so the agent stops rediscovering how to build and test.
// 2. Reflection (one small model call): after a turn where tools failed or the
//    agent needed many steps, the model is asked what durable lessons the turn
//    taught (a command that works, a path, a convention, a correction from the
//    user). Lessons are saved as memories marked "learned".

import type { AgentMessage } from './types.js';

export interface Lesson {
  key: string;
  text: string;
}

const REFLECTION_PROMPT = `You review one turn of a coding agent's work in a repository and extract lessons that will help it in FUTURE sessions on the same repository.

A lesson is a durable, specific fact, for example:
- the command that actually runs the tests or build here (after other attempts failed)
- a path, script, or config that is not where one would expect
- a project convention the agent got wrong at first
- a preference or correction the user stated

Not lessons: details of this one task, things obvious from reading the code, generic programming advice, anything already in the existing memory.

Reply with JSON only: an array of at most 3 objects {"key": "short-kebab-case", "text": "one or two sentences"}. Reply [] when there is nothing worth keeping (that is the usual case).`;

/** Whether a turn is worth reflecting on: tool failures, many steps, or a user correction. */
export function shouldReflect(turn: AgentMessage[], iterations: number): boolean {
  const failures = turn.filter((m) =>
    (m.role === 'tool' || (m.role === 'user' && m.content.startsWith('[tool_result '))) &&
    /\b(error|failed|exited with code [1-9]|not found|denied|No such file|cannot find)\b/i.test(m.content.slice(0, 2000)),
  ).length;
  const prompt = turn.find((m) => m.role === 'user')?.content ?? '';
  const correction = /\b(no,|don't|do not|instead|wrong|actually|stop doing|always|never)\b/i.test(prompt.slice(0, 2000));
  return failures > 0 || iterations >= 12 || correction;
}

function compactTurn(turn: AgentMessage[]): string {
  const parts: string[] = [];
  for (const m of turn) {
    const calls = (m.tool_calls ?? []).map((c) => `-> ${c.function.name} ${c.function.arguments.slice(0, 300)}`).join('\n');
    const body = m.content.length > 1500 ? `${m.content.slice(0, 500)}\n[...]\n${m.content.slice(-1000)}` : m.content;
    parts.push(`[${m.role === 'tool' ? `tool ${m.name ?? ''}` : m.role}] ${[body, calls].filter(Boolean).join('\n')}`);
  }
  const text = parts.join('\n\n');
  return text.length > 60_000 ? text.slice(-60_000) : text;
}

export function parseLessons(raw: string): Lesson[] {
  const match = raw.replace(/<think>[\s\S]*?<\/think>/g, '').match(/\[[\s\S]*\]/);
  if (!match) return [];
  try {
    const parsed = JSON.parse(match[0]) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((l): l is { key: string; text: string } =>
        !!l && typeof l === 'object' && typeof (l as Lesson).key === 'string' && typeof (l as Lesson).text === 'string')
      .map((l) => ({
        key: l.key.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').slice(0, 60),
        text: l.text.trim().slice(0, 500),
      }))
      .filter((l) => l.key && l.text.length >= 10)
      .slice(0, 3);
  } catch {
    return [];
  }
}

export async function reflectOnTurn(opts: {
  gatewayUrl: string;
  apiKey: string;
  model: string;
  turn: AgentMessage[];
  existingMemory: string[];
  fetchImpl?: typeof fetch;
}): Promise<Lesson[]> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const res = await fetchImpl(`${opts.gatewayUrl.replace(/\/+$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opts.apiKey}` },
    body: JSON.stringify({
      model: opts.model,
      messages: [
        { role: 'system', content: REFLECTION_PROMPT },
        {
          role: 'user',
          content: `Existing memory:\n${opts.existingMemory.join('\n') || '(none)'}\n\nThe turn:\n${compactTurn(opts.turn)}`,
        },
      ],
      temperature: 0.1,
      max_tokens: 800,
      stream: false,
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) return [];
  const json = (await res.json()) as { choices?: Array<{ message?: { content?: string | null } }> };
  return parseLessons(json.choices?.[0]?.message?.content ?? '');
}

/** The form a command is counted under: trimmed, single-spaced, capped. */
export function normalizeCommand(command: string): string {
  return command.trim().replace(/\s+/g, ' ').slice(0, 200);
}
