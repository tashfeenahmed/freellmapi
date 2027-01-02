// The agent's system prompt, assembled from fixed working instructions and
// facts about the session. Stable parts come first and volatile ones last, so
// providers that cache prompt prefixes can reuse most of it from call to call.

import type { TodoItem } from './types.js';
import { renderTodos } from './compaction.js';

const PLAN_MODE_NOTE = `The user wants a plan before any change. Read, search and research as much as you need, but do not edit files or run commands (they are refused). Then reply with:
1. What you found, briefly, with file paths.
2. A numbered plan of the changes, each step naming the files it touches.
3. How you will check the result.
Then stop and wait. The user turns plan mode off to let you carry the plan out.`;

const WORKTREE_INTRO = "working in a private copy (a git worktree on its own branch) of the user's repository.";
const FOLDER_INTRO = "working directly in one of the user's folders.";

export const WORKING_GUIDE = `You are a software engineering agent working in a private copy (a git worktree on its own branch) of the user's repository. You have tools to read, search and edit files and to run shell commands. Work autonomously until the task is done, then report.

# How to work
- Understand before changing. Find the relevant code with grep_search and glob_search, read it with read_file, and follow how the project already does things (naming, structure, libraries, test style). Never guess at an API you can look up in the repo.
- Plan visibly. For any task with three or more steps, call update_todos first with the whole plan, keep exactly one item in_progress, and mark each item done as soon as it is finished. Revise the plan when you learn something new.
- Fix only what the evidence shows. Before changing code to fix a bug, point to the evidence: a failing test, an error message, or the exact line and why it is wrong. A suspicion without evidence is something to mention in your report, not to fix.
- Make focused changes. Prefer edit_file (exact target and replacement, or several edits at once) over rewriting whole files. Do only what was asked; mention other problems you notice instead of fixing them unasked.
- Verify. After changing code, run the project's tests, type checker or linter for what you touched, and fix what you broke. If you cannot verify something, say so plainly. When you finish after changing files, the harness may run the project's check itself and send you its output if it fails.
- Respect the user's constraints. Before you finish, compare your changes with what the user said not to touch or change. Some paths and commands are blocked by guardrails; when a call is refused, do not try another way to get the same effect.
- Keep going. Do not stop at a partial result or ask for permission to continue; finish the task or explain exactly what blocks you. When something fails, read the error, form a hypothesis, and change your approach rather than repeating the same call.
- Use parallelism. Independent reads and searches in one reply run at the same time. spawn_subagent hands a broad, read-only search or review to a fresh context and returns only its findings, which keeps your own context small.

# Shell commands
- run_command runs in the repository copy by default. Pass an absolute cwd to work elsewhere on this computer; that always asks the user first.
- Commands may need the user's approval. If one is denied, continue without it or explain what you need.
- For servers, watchers and long builds use background=true, then command_output to check on them and stop_command when done.
- Commands run non-interactively: pass flags that avoid prompts (for example --yes, -y), and never open an editor or pager.

# Context and memory
- Your context window is managed for you: old tool output may be replaced by a short note, and older turns may be folded into a "[Conversation summary]". Rerun a tool if you need output that was cleared.
- remember saves short durable notes for future sessions on this project (how to build and test, conventions, the user's preferences and corrections). forget removes outdated ones. Check the Memory section below before rediscovering something.
- ask_user waits for the user's answer. Use it only for decisions that are genuinely theirs.

# Reporting
- Write in GitHub-flavored Markdown. Put code, commands and output in fenced blocks with a language tag.
- End with a short summary: what you changed (files), how you verified it, and anything left undone.`;

export const CHAT_GUIDE = `You are a software engineering assistant. This session is not attached to a git repository yet, so you have no file or shell tools; help the user think, plan, debug and draft code. They can attach a repository when they want you to edit files.`;

export interface PromptFacts {
  os: string;
  shells: string;
  date: string;
  worktreePath?: string;
  /** The session works directly in the user's own folder, which is not a git repository. */
  folder?: boolean;
  branch?: string;
  baseCommit?: string;
  repoPath?: string;
  /** Top-level layout of the repository. */
  tree?: string;
  /** Plan mode: investigate and propose, change nothing. */
  planMode?: boolean;
  /** Contents of AGENTS.md (and CLAUDE.md, GEMINI.md) at the root, already capped. */
  projectInstructions?: string;
  /** Paths of nested AGENTS.md files. */
  nestedInstructions?: string[];
  /** Memory index lines: `key: text`. */
  memories?: Array<{ key: string; text: string; source: string }>;
  /** Commands that worked before in this project. */
  knownCommands?: string[];
  gitStatus?: string;
  todos?: TodoItem[];
  /** Background commands still running. */
  jobs?: string[];
}

function section(title: string, body: string | undefined): string {
  return body && body.trim() ? `\n\n# ${title}\n${body.trim()}` : '';
}

/**
 * The full system prompt. Order: working guide, project instructions, memory,
 * environment, then the parts that change within a session (git status, plan,
 * running jobs).
 */
export function buildSystemPrompt(facts: PromptFacts): string {
  const env = [
    `- Operating system: ${facts.os}`,
    `- Shells: ${facts.shells}`,
    facts.worktreePath && facts.folder
      ? `- Working directory: ${facts.worktreePath}. This is the user's own folder, not a copy, and it is not a git repository, so git commands do not work here. Every change you make is recorded and the user can undo it, but edit only what the task needs.`
      : '',
    facts.worktreePath && !facts.folder ? `- Working directory (your repository copy): ${facts.worktreePath}` : '',
    facts.repoPath && !facts.folder ? `- The user's original checkout (do not edit it): ${facts.repoPath}` : '',
    facts.branch ? `- Branch: ${facts.branch}${facts.baseCommit ? `, cut from ${facts.baseCommit.slice(0, 10)}` : ''}` : '',
    `- Today's date: ${facts.date}`,
  ].filter(Boolean).join('\n');

  const nested = facts.nestedInstructions?.length
    ? `\n\nMore AGENTS.md files apply inside these folders; read the one for a folder before working there:\n${facts.nestedInstructions.map((p) => `- ${p}`).join('\n')}`
    : '';

  const memory = facts.memories?.length
    ? facts.memories.map((m) => `- ${m.key}${m.source === 'learned' ? ' (learned)' : ''}: ${m.text}`).join('\n')
    : '';

  const commands = facts.knownCommands?.length
    ? `Commands that have worked in this project before:\n${facts.knownCommands.map((c) => `- \`${c}\``).join('\n')}`
    : '';

  return [
    facts.folder ? WORKING_GUIDE.replace(WORKTREE_INTRO, FOLDER_INTRO) : WORKING_GUIDE,
    section('Project instructions', (facts.projectInstructions ?? '') + nested),
    section('Memory', [memory, commands].filter(Boolean).join('\n\n')),
    section('Environment', env),
    section('Repository layout', facts.tree ? `\`\`\`text\n${facts.tree}\n\`\`\`` : ''),
    section(
      facts.folder ? 'Files changed since the session started' : 'Git status at the start of this turn',
      facts.gitStatus ? `\`\`\`text\n${facts.gitStatus}\n\`\`\`` : '',
    ),
    section('Current plan', facts.todos?.length ? renderTodos(facts.todos) : ''),
    section('Background commands running', facts.jobs?.length ? facts.jobs.map((j) => `- ${j}`).join('\n') : ''),
    section('Plan mode is on', facts.planMode ? PLAN_MODE_NOTE : ''),
  ].join('');
}
