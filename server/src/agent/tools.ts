// The agent's built-in tools and the registry the loop dispatches through.
// Every path resolves inside `context.workspaceDir`; anything outside is refused.

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { execFile, type ChildProcess } from 'node:child_process';
import { statSync } from 'node:fs';
import type { ToolDefinition, ToolResult, ToolContext } from './types.js';
import { resolveInWorkspace } from './workspace.js';
import { buildCommandEnv } from './command-env.js';
import { availableShells, resolveShell, spawnInShell } from './shell.js';
import { readJob, startJob, stopJob } from './jobs.js';

type Located =
  | { ok: true; path: string; root: string }
  | { ok: false; result: ToolResult };

/** Resolves `target` (default: the workspace root) inside the tool's workspace. */
function locate(context: ToolContext | undefined, target = '.'): Located {
  const workspaceDir = context?.workspaceDir;
  if (!workspaceDir) {
    return { ok: false, result: { success: false, error: 'No workspace' } };
  }
  try {
    return {
      ok: true,
      path: resolveInWorkspace(workspaceDir, target),
      root: resolveInWorkspace(workspaceDir, '.'),
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, result: { success: false, error: message } };
  }
}

/** A worktree-relative, forward-slashed path for tool output. */
function toWorkspaceRelative(root: string, fullPath: string): string {
  return path.relative(root, fullPath).replace(/\\/g, '/') || '.';
}

// ---------------------------------------------------------------------------
// 1. run_command
// ---------------------------------------------------------------------------
export interface RunCommandArgs {
  command: string;
  timeoutMs?: number;
  cwd?: string;
  shell?: string;
  background?: boolean;
}

export type CommandCwd =
  | { ok: true; path: string; outside: boolean }
  | { ok: false; error: string };

/**
 * Where a command runs. A relative `cwd` must stay inside the worktree; an
 * absolute one may point anywhere that exists (the runtime always asks the
 * user before running a command outside the worktree).
 */
export function resolveCommandCwd(workspaceDir: string, cwd: unknown): CommandCwd {
  if (!workspaceDir) return { ok: false, error: 'No workspace' };
  const target = typeof cwd === 'string' && cwd.trim() ? cwd.trim() : '.';
  try {
    return { ok: true, path: resolveInWorkspace(workspaceDir, target), outside: false };
  } catch (err) {
    if (!path.isAbsolute(target)) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    try {
      if (statSync(target).isDirectory()) return { ok: true, path: path.resolve(target), outside: true };
    } catch {
      // fall through
    }
    return { ok: false, error: `Directory not found: ${target}` };
  }
}

export const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
/** The longest a command may run, whatever timeout the model asks for. */
export const MAX_COMMAND_TIMEOUT_MS = 10 * 60_000;
const MAX_COMMAND_OUTPUT_BYTES = 10 * 1024 * 1024;
// Once the process tree is killed, how long to wait for its pipes to close
// before reporting anyway.
const KILL_GRACE_MS = 2_000;
const COMMAND_CANCELLED = 'Command cancelled by the user.';

/** The model's `timeoutMs`, or the default when it is missing or not a positive number, capped at the maximum. */
export function commandTimeoutMs(value: unknown): number {
  if (typeof value !== 'number' || Number.isNaN(value) || value <= 0) return DEFAULT_COMMAND_TIMEOUT_MS;
  return Math.min(value, MAX_COMMAND_TIMEOUT_MS);
}

/**
 * Kills the shell and everything it started. Killing only the shell would
 * leave a grandchild (a dev server, a watcher) running with the output pipes
 * still open, so the command would never report back.
 */
function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL'); // the shell leads its own process group (detached)
  } catch {
    child.kill('SIGKILL');
  }
}

/** Lines kept from the start and the end of a long command output. Errors and summaries sit at the end. */
export const OUTPUT_HEAD_LINES = 30;
export const OUTPUT_TAIL_LINES = 80;

export function formatOutput(stdout: string, stderr: string): { text: string; truncated: boolean } {
  const fullOutput = stdout + (stderr ? (stdout ? '\n' : '') + stderr : '');
  const trimmedOutput = fullOutput.trimEnd();
  const lines = trimmedOutput ? trimmedOutput.split(/\r?\n/) : [];
  if (lines.length <= OUTPUT_HEAD_LINES + OUTPUT_TAIL_LINES) return { text: fullOutput, truncated: false };
  const cut = lines.length - OUTPUT_HEAD_LINES - OUTPUT_TAIL_LINES;
  return {
    text: [
      ...lines.slice(0, OUTPUT_HEAD_LINES),
      `[... ${cut} lines cut (${lines.length} total); rerun with a filter such as | grep or | tail if you need them ...]`,
      ...lines.slice(-OUTPUT_TAIL_LINES),
    ].join('\n'),
    truncated: true,
  };
}

export const runCommandTool: ToolDefinition<RunCommandArgs> = {
  name: 'run_command',
  description:
    'Runs a shell command and returns its exit code and output (long output keeps the first 30 and last 80 lines). ' +
    'Runs in the repository copy unless cwd says otherwise; an absolute cwd outside it always needs the user\'s approval. ' +
    'Set background=true for servers, watchers and long builds: it returns a job id at once; read output with command_output and end it with stop_command.',
  parameters: {
    type: 'object',
    properties: {
      command: {
        type: 'string',
        description: 'The shell command to execute.',
      },
      timeoutMs: {
        type: 'number',
        description: `Timeout in milliseconds before terminating the command (default: ${DEFAULT_COMMAND_TIMEOUT_MS}, at most ${MAX_COMMAND_TIMEOUT_MS}).`,
      },
      cwd: {
        type: 'string',
        description: 'Working directory: relative to the repository copy, or an absolute path anywhere on this computer.',
      },
      shell: {
        type: 'string',
        enum: ['bash', 'powershell', 'cmd', 'sh'],
        description: 'Shell to use (default: the first one listed in the environment section).',
      },
      background: {
        type: 'boolean',
        description: 'Start without waiting for it to finish (servers, watchers). Returns a job id.',
      },
    },
    required: ['command'],
  },
  execute: async (args, context): Promise<ToolResult> => {
    const { command, cwd } = args;
    const timeoutMs = commandTimeoutMs(args.timeoutMs);
    if (!command || typeof command !== 'string') {
      return { success: false, error: 'Parameter "command" is required and must be a string.' };
    }

    const located = resolveCommandCwd(context?.workspaceDir ?? '', cwd);
    if (!located.ok) return { success: false, error: located.error };
    const workingDir = located.path;
    const shell = resolveShell(args.shell);
    if ('error' in shell) return { success: false, error: shell.error };

    const signal = context?.signal;
    if (signal?.aborted) return { success: false, error: COMMAND_CANCELLED };

    if (args.background) {
      if (!context?.sessionId) return { success: false, error: 'Background commands need a session.' };
      const job = startJob({ sessionId: context.sessionId, command, cwd: workingDir, shell });
      if ('error' in job) return { success: false, error: job.error };
      return {
        success: true,
        output: `Started in the background as ${job.id} (${shell.name}, in ${workingDir}). Check it with command_output {"id": "${job.id}"} and end it with stop_command.`,
        data: { jobId: job.id, background: true },
      };
    }

    return new Promise((resolve) => {
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let bytes = 0;
      let stopped: 'timeout' | 'cancelled' | 'overflow' | undefined;
      let settled = false;
      let grace: NodeJS.Timeout | undefined;

      const child = spawnInShell(shell, command, {
        cwd: workingDir,
        env: buildCommandEnv(process.env),
        windowsHide: true,
        // Its own process group, so the whole tree can be killed (POSIX).
        detached: process.platform !== 'win32',
      });

      const report = (code: number | null): ToolResult => {
        const rawStdout = Buffer.concat(stdout).toString('utf8');
        const rawStderr = Buffer.concat(stderr).toString('utf8');
        const { text, truncated } = formatOutput(rawStdout, rawStderr);
        if (stopped) {
          const error = stopped === 'timeout'
            ? `Command timed out after ${timeoutMs}ms`
            : stopped === 'cancelled'
              ? COMMAND_CANCELLED
              : `Command output exceeded ${MAX_COMMAND_OUTPUT_BYTES} bytes; the command was stopped.`;
          return { success: false, output: text, error, data: { exitCode: null, timedOut: stopped === 'timeout', truncated } };
        }
        const exitCode = code ?? 1;
        const success = exitCode === 0;
        return {
          success,
          output: text || (success ? '(Command executed with no output)' : `(Command exited with code ${exitCode})`),
          error: success ? undefined : `Process exited with code ${exitCode}`,
          data: { exitCode, stdout: rawStdout, stderr: rawStderr, truncated, timedOut: false },
        };
      };

      const finish = (result: ToolResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (grace) clearTimeout(grace);
        signal?.removeEventListener('abort', onAbort);
        resolve(result);
      };

      const stop = (reason: NonNullable<typeof stopped>) => {
        if (stopped || settled) return;
        stopped = reason;
        killTree(child);
        grace = setTimeout(() => finish(report(null)), KILL_GRACE_MS);
      };

      const timer = setTimeout(() => stop('timeout'), timeoutMs);
      const onAbort = () => stop('cancelled');
      signal?.addEventListener('abort', onAbort, { once: true });

      const collect = (chunks: Buffer[]) => (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_COMMAND_OUTPUT_BYTES) {
          stop('overflow');
          return;
        }
        chunks.push(chunk);
      };
      child.stdout?.on('data', collect(stdout));
      child.stderr?.on('data', collect(stderr));

      child.on('error', (err) => finish({ success: false, error: `Failed to spawn command: ${err.message}` }));
      child.on('close', (code) => finish(report(code)));
    });
  },
};

// ---------------------------------------------------------------------------
// 2. read_file
// ---------------------------------------------------------------------------
export interface ReadFileArgs {
  path: string;
  offset?: number; // 1-based start line
  limit?: number;  // max lines to read
}

export const readFileTool: ToolDefinition<ReadFileArgs> = {
  name: 'read_file',
  description:
    'Reads the contents of a file with line numbers, supporting line slicing (offset & limit).',
  parameters: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'The path of the file to read (relative to workspace or absolute).',
      },
      offset: {
        type: 'number',
        description: '1-based line number to start reading from (default: 1).',
      },
      limit: {
        type: 'number',
        description: 'Maximum number of lines to read (default: 400). Read big files in slices.',
      },
    },
    required: ['path'],
  },
  execute: async (args, context): Promise<ToolResult> => {
    const { path: filePath, offset = 1, limit = 400 } = args;
    if (!filePath || typeof filePath !== 'string') {
      return { success: false, error: 'Parameter "path" is required and must be a string.' };
    }

    const located = locate(context, filePath);
    if (!located.ok) return located.result;
    const fullPath = located.path;

    try {
      const content = await fs.readFile(fullPath, 'utf8');
      const allLines = content.split(/\r?\n/);
      const totalLines = allLines.length;

      const startLine = Math.max(1, offset);
      const endLine = Math.min(totalLines, startLine + limit - 1);

      if (startLine > totalLines && totalLines > 0) {
        return {
          success: false,
          error: `Offset ${offset} is beyond total line count of ${totalLines}.`,
        };
      }

      const slicedLines = allLines.slice(startLine - 1, endLine);
      const numberedLines = slicedLines.map((line, idx) => `${startLine + idx}: ${line}`);

      let output = numberedLines.join('\n');
      if (startLine > 1 || endLine < totalLines) {
        output = `[Showing lines ${startLine}-${endLine} of ${totalLines}]\n${output}`;
      }

      return {
        success: true,
        output,
        data: {
          totalLines,
          startLine,
          endLine,
          lineCount: slicedLines.length,
        },
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        error: `Could not read file at "${filePath}": ${message}`,
      };
    }
  },
};

// ---------------------------------------------------------------------------
// 3. write_file
// ---------------------------------------------------------------------------
export interface WriteFileArgs {
  path: string;
  content: string;
  overwrite?: boolean;
}

export const writeFileTool: ToolDefinition<WriteFileArgs> = {
  name: 'write_file',
  description:
    'Writes content safely to a file, automatically creating any missing parent directories.',
  parameters: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'The destination file path.',
      },
      content: {
        type: 'string',
        description: 'The text content to write to the file.',
      },
      overwrite: {
        type: 'boolean',
        description: 'Whether to overwrite existing file (default: true).',
      },
    },
    required: ['path', 'content'],
  },
  execute: async (args, context): Promise<ToolResult> => {
    const { path: filePath, content, overwrite = true } = args;
    if (!filePath || typeof filePath !== 'string') {
      return { success: false, error: 'Parameter "path" is required and must be a string.' };
    }
    if (content === undefined || content === null || typeof content !== 'string') {
      return { success: false, error: 'Parameter "content" is required and must be a string.' };
    }

    const located = locate(context, filePath);
    if (!located.ok) return located.result;
    const fullPath = located.path;

    try {
      if (!overwrite) {
        try {
          await fs.access(fullPath);
          return {
            success: false,
            error: `File already exists at "${filePath}" and overwrite is false.`,
          };
        } catch {
          // File does not exist, proceed
        }
      }

      await fs.mkdir(path.dirname(fullPath), { recursive: true });
      await fs.writeFile(fullPath, content, 'utf8');

      const byteLength = Buffer.byteLength(content, 'utf8');
      return {
        success: true,
        output: `Successfully wrote ${byteLength} bytes to ${filePath}`,
        data: { path: filePath, bytesWritten: byteLength },
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        error: `Failed to write file at "${filePath}": ${message}`,
      };
    }
  },
};

// ---------------------------------------------------------------------------
// 4. edit_file
// ---------------------------------------------------------------------------
export interface EditFileArgs {
  path: string;
  target?: string;
  replacement?: string;
  patch?: string;
  edits?: Array<{ target: string; replacement: string }>;
}

export const editFileTool: ToolDefinition<EditFileArgs> = {
  name: 'edit_file',
  description:
    'Performs find-and-replace or diff-patch edits on an existing file.',
  parameters: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'The path of the file to edit.',
      },
      target: {
        type: 'string',
        description: 'Exact text segment to find and replace.',
      },
      replacement: {
        type: 'string',
        description: 'The new text to replace the target segment with.',
      },
      patch: {
        type: 'string',
        description: 'Optional unified diff patch content to apply.',
      },
      edits: {
        type: 'array',
        description: 'Optional list of multiple target-replacement pairs to apply in sequence.',
        items: {
          type: 'object',
          properties: {
            target: { type: 'string' },
            replacement: { type: 'string' },
          },
          required: ['target', 'replacement'],
        },
      },
    },
    required: ['path'],
  },
  execute: async (args, context): Promise<ToolResult> => {
    const { path: filePath, target, replacement, patch, edits } = args;
    if (!filePath || typeof filePath !== 'string') {
      return { success: false, error: 'Parameter "path" is required.' };
    }

    const located = locate(context, filePath);
    if (!located.ok) return located.result;
    const fullPath = located.path;

    let originalContent: string;
    try {
      originalContent = await fs.readFile(fullPath, 'utf8');
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return { success: false, error: `Could not read file for editing at "${filePath}": ${message}` };
    }

    // Match on LF text whatever the file uses, so a CRLF checkout (git's
    // autocrlf on Windows) takes the same targets the model reads back, then
    // write the file back with its own line endings.
    const crlf = originalContent.includes('\r\n');
    const toLf = (text: string) => (crlf ? text.replace(/\r\n/g, '\n') : text);
    let modifiedContent = toLf(originalContent);
    let replacementsMade = 0;

    // Apply batch edits if provided
    if (Array.isArray(edits) && edits.length > 0) {
      for (const edit of edits) {
        if (!edit.target) continue;
        const editTarget = toLf(edit.target);
        if (!modifiedContent.includes(editTarget)) {
          return {
            success: false,
            error: `Target text not found in "${filePath}":\n"""\n${edit.target}\n"""`,
          };
        }
        // A replacer function keeps `$&`, `$$` and friends in the replacement literal.
        const editReplacement = toLf(edit.replacement ?? '');
        modifiedContent = modifiedContent.replace(editTarget, () => editReplacement);
        replacementsMade++;
      }
    }
    // Apply single target/replacement
    else if (target !== undefined && replacement !== undefined) {
      const lfTarget = toLf(target);
      if (!modifiedContent.includes(lfTarget)) {
        return {
          success: false,
          error: `Target text not found in "${filePath}". Ensure exact whitespace and newline matches.\nTarget snippet:\n"""\n${target}\n"""`,
        };
      }
      const lfReplacement = toLf(replacement);
      modifiedContent = modifiedContent.replace(lfTarget, () => lfReplacement);
      replacementsMade = 1;
    }
    // Apply unified diff patch
    else if (patch) {
      try {
        const applied = applyUnifiedPatch(modifiedContent, toLf(patch));
        modifiedContent = applied.text;
        replacementsMade = applied.hunks;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return { success: false, error: `Failed to apply diff patch: ${message}` };
      }
    } else {
      return {
        success: false,
        error: 'Either ("target" and "replacement"), "patch", or "edits" must be provided.',
      };
    }

    if (crlf) modifiedContent = modifiedContent.replace(/\n/g, '\r\n');
    try {
      await fs.writeFile(fullPath, modifiedContent, 'utf8');
      const diff = computeUnifiedDiff(filePath, originalContent, modifiedContent);
      return {
        success: true,
        output: `Successfully applied ${replacementsMade} edit(s) to "${filePath}".`,
        data: {
          path: filePath,
          replacementsMade,
          originalContent,
          modifiedContent,
          diff,
        },
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return { success: false, error: `Failed to save edited file at "${filePath}": ${message}` };
    }
  },
};

interface PatchHunk {
  /** 1-based start line from the `@@ -start,count` header. */
  oldStart: number;
  /** Context and removed lines, in order: what must be found in the file. */
  oldLines: string[];
  /** Context and added lines, in order: what replaces `oldLines`. */
  newLines: string[];
}

function parseHunks(patch: string): PatchHunk[] {
  const patchLines = patch.split(/\r?\n/);
  const hunks: PatchHunk[] = [];
  let i = 0;
  while (i < patchLines.length) {
    const header = patchLines[i].match(/^@@\s+-(\d+)(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@/);
    i++;
    if (!header) continue;

    const body: string[] = [];
    while (i < patchLines.length) {
      const line = patchLines[i];
      if (line.startsWith('@@')) break;
      // A `--- a/x` line followed by `+++ b/x` starts the next file's header.
      if (line.startsWith('--- ') && patchLines[i + 1]?.startsWith('+++ ')) break;
      body.push(line);
      i++;
    }
    // Trailing blank lines are the patch's own final newline, not context.
    while (body.length > 0 && body[body.length - 1] === '') body.pop();

    const hunk: PatchHunk = { oldStart: parseInt(header[1], 10), oldLines: [], newLines: [] };
    for (const line of body) {
      if (line.startsWith('\\')) continue; // "\ No newline at end of file"
      const kind = line[0];
      const text = line.slice(1);
      if (kind === '-') hunk.oldLines.push(text);
      else if (kind === '+') hunk.newLines.push(text);
      else {
        // ' ' context, or an empty context line whose leading space was stripped.
        hunk.oldLines.push(text);
        hunk.newLines.push(text);
      }
    }
    hunks.push(hunk);
  }
  return hunks;
}

function indexOfLines(haystack: string[], needle: string[], from: number): number {
  for (let start = from; start + needle.length <= haystack.length; start++) {
    let ok = true;
    for (let k = 0; k < needle.length; k++) {
      if (haystack[start + k] !== needle[k]) {
        ok = false;
        break;
      }
    }
    if (ok) return start;
  }
  return -1;
}

/**
 * Applies every hunk of a unified diff in order. A hunk applies where its
 * context and removed lines appear (searching forward from the previous hunk),
 * so slightly wrong line numbers are tolerated but missing text is not: any
 * hunk that cannot be placed throws. The file's line ending is preserved.
 */
function applyUnifiedPatch(originalText: string, patch: string): { text: string; hunks: number } {
  const hunks = parseHunks(patch);
  if (hunks.length === 0) {
    throw new Error('No "@@ -a,b +c,d @@" hunk headers found in the patch.');
  }

  const eol = originalText.includes('\r\n') ? '\r\n' : '\n';
  const lines = originalText === '' ? [] : originalText.split(/\r?\n/);

  let cursor = 0; // hunks apply in order; never search before the previous one
  let delta = 0; // line shift caused by earlier hunks
  hunks.forEach((hunk, n) => {
    let at: number;
    if (hunk.oldLines.length === 0) {
      // Pure insertion: `@@ -k,0` inserts after line k.
      at = Math.min(Math.max(hunk.oldStart + delta, cursor), lines.length);
    } else {
      at = indexOfLines(lines, hunk.oldLines, cursor);
      if (at === -1) {
        const preview = hunk.oldLines.slice(0, 5).join('\n');
        throw new Error(`Hunk ${n + 1} of ${hunks.length} did not apply: these lines were not found in order:\n"""\n${preview}\n"""`);
      }
    }
    lines.splice(at, hunk.oldLines.length, ...hunk.newLines);
    cursor = at + hunk.newLines.length;
    delta += hunk.newLines.length - hunk.oldLines.length;
  });

  const text = lines.join(eol);
  if (text === originalText) {
    throw new Error('The patch applied but changed nothing.');
  }
  return { text, hunks: hunks.length };
}

/**
 * Computes a standard unified diff between oldContent and newContent.
 */
export function computeUnifiedDiff(
  filePath: string,
  oldContent: string,
  newContent: string,
  contextLines: number = 3
): string {
  if (oldContent === newContent) {
    return '';
  }

  const oldLines = oldContent.length === 0 ? [] : oldContent.split(/\r?\n/);
  const newLines = newContent.length === 0 ? [] : newContent.split(/\r?\n/);

  // Trim common prefix
  let start = 0;
  while (
    start < oldLines.length &&
    start < newLines.length &&
    oldLines[start] === newLines[start]
  ) {
    start++;
  }

  // Trim common suffix
  let oldEnd = oldLines.length - 1;
  let newEnd = newLines.length - 1;
  while (
    oldEnd >= start &&
    newEnd >= start &&
    oldLines[oldEnd] === newLines[newEnd]
  ) {
    oldEnd--;
    newEnd--;
  }

  const trimmedOld = oldLines.slice(start, oldEnd + 1);
  const trimmedNew = newLines.slice(start, newEnd + 1);

  type DiffOp = { type: 'keep' | 'del' | 'add'; line: string };
  const diffOps: DiffOp[] = [];

  const m = trimmedOld.length;
  const n = trimmedNew.length;

  if (m * n > 1000000) {
    for (const l of trimmedOld) diffOps.push({ type: 'del', line: l });
    for (const l of trimmedNew) diffOps.push({ type: 'add', line: l });
  } else {
    const dp: number[][] = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));

    for (let i = 1; i <= m; i++) {
      for (let j = 1; j <= n; j++) {
        if (trimmedOld[i - 1] === trimmedNew[j - 1]) {
          dp[i][j] = dp[i - 1][j - 1] + 1;
        } else {
          dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1]);
        }
      }
    }

    let i = m;
    let j = n;
    const revOps: DiffOp[] = [];
    while (i > 0 || j > 0) {
      if (i > 0 && j > 0 && trimmedOld[i - 1] === trimmedNew[j - 1]) {
        revOps.push({ type: 'keep', line: trimmedOld[i - 1] });
        i--;
        j--;
      } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
        revOps.push({ type: 'add', line: trimmedNew[j - 1] });
        j--;
      } else if (i > 0 && (j === 0 || dp[i][j - 1] < dp[i - 1][j])) {
        revOps.push({ type: 'del', line: trimmedOld[i - 1] });
        i--;
      }
    }
    revOps.reverse();
    diffOps.push(...revOps);
  }

  // Include context lines before and after the change
  const prefixContextStart = Math.max(0, start - contextLines);
  const prefixContext = oldLines.slice(prefixContextStart, start).map((l) => ({ type: 'keep' as const, line: l }));

  const suffixContextEnd = Math.min(oldLines.length, oldEnd + 1 + contextLines);
  const suffixContext = oldLines.slice(oldEnd + 1, suffixContextEnd).map((l) => ({ type: 'keep' as const, line: l }));

  const allOps: DiffOp[] = [...prefixContext, ...diffOps, ...suffixContext];

  let oldHunkCount = 0;
  let newHunkCount = 0;

  const hunkLines: string[] = [];
  for (const op of allOps) {
    if (op.type === 'keep') {
      hunkLines.push(` ${op.line}`);
      oldHunkCount++;
      newHunkCount++;
    } else if (op.type === 'del') {
      hunkLines.push(`-${op.line}`);
      oldHunkCount++;
    } else if (op.type === 'add') {
      hunkLines.push(`+${op.line}`);
      newHunkCount++;
    }
  }

  const oldHunkStart = oldLines.length === 0 ? 0 : prefixContextStart + 1;
  const newHunkStart = newLines.length === 0 ? 0 : prefixContextStart + 1;
  const cleanPath = filePath.replace(/\\/g, '/');
  const header = `--- a/${cleanPath}\n+++ b/${cleanPath}`;
  const hunkHeader = `@@ -${oldHunkStart},${oldHunkCount} +${newHunkStart},${newHunkCount} @@`;

  return `${header}\n${hunkHeader}\n${hunkLines.join('\n')}`;
}

// ---------------------------------------------------------------------------
// 5. glob_search
// ---------------------------------------------------------------------------
export interface GlobSearchArgs {
  pattern: string;
  path?: string;
  ignore?: string[];
  maxResults?: number;
}

export const globSearchTool: ToolDefinition<GlobSearchArgs> = {
  name: 'glob_search',
  description:
    'Searches for files matching a glob pattern (e.g. "**/*.ts", "*.json") within a directory.',
  parameters: {
    type: 'object',
    properties: {
      pattern: {
        type: 'string',
        description: 'Glob pattern to match (e.g. "**/*.ts", "src/**/*.tsx").',
      },
      path: {
        type: 'string',
        description: 'Directory path to search in (default: workspace directory).',
      },
      ignore: {
        type: 'array',
        description: 'Directories or patterns to ignore (default: ["node_modules", ".git", "dist", "build"]).',
        items: { type: 'string' },
      },
      maxResults: {
        type: 'number',
        description: 'Maximum number of results to return (default: 100).',
      },
    },
    required: ['pattern'],
  },
  execute: async (args, context): Promise<ToolResult> => {
    const { pattern, path: searchPath, ignore, maxResults = 100 } = args;
    if (!pattern || typeof pattern !== 'string') {
      return { success: false, error: 'Parameter "pattern" is required and must be a string.' };
    }

    const located = locate(context, searchPath || '.');
    if (!located.ok) return located.result;
    const rootDir = located.path;
    const workspaceRoot = located.root;
    const defaultIgnore = ['node_modules', '.git', 'dist', 'build', '.next', '.cache', 'coverage'];
    const ignoreList = ignore ? [...defaultIgnore, ...ignore] : defaultIgnore;

    const regex = globToRegex(pattern);
    const results: string[] = [];

    async function walk(dir: string) {
      if (results.length >= maxResults) return;

      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }

      for (const entry of entries) {
        if (results.length >= maxResults) break;
        if (ignoreList.includes(entry.name)) continue;

        const fullEntryPath = path.join(dir, entry.name);
        const relPath = path.relative(rootDir, fullEntryPath).replace(/\\/g, '/');

        if (entry.isDirectory()) {
          await walk(fullEntryPath);
        } else if (entry.isFile()) {
          if (regex.test(relPath) || regex.test(entry.name)) {
            results.push(toWorkspaceRelative(workspaceRoot, fullEntryPath));
          }
        }
      }
    }

    try {
      await walk(rootDir);
      if (results.length === 0) {
        return {
          success: true,
          output: `No files matched pattern "${pattern}" in ${rootDir}`,
          data: { files: [], count: 0 },
        };
      }

      const output = results.slice(0, maxResults).join('\n');
      return {
        success: true,
        output: `Found ${results.length} file(s) matching "${pattern}":\n${output}`,
        data: { files: results, count: results.length },
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return { success: false, error: `Error during glob search: ${message}` };
    }
  },
};

function globToRegex(glob: string): RegExp {
  const normalized = glob.replace(/\\/g, '/');
  let regexStr = '^';
  let i = 0;
  while (i < normalized.length) {
    const char = normalized[i];
    if (char === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regexStr += '(?:.+/)?';
          i += 3;
        } else {
          regexStr += '.*';
          i += 2;
        }
      } else {
        regexStr += '[^/]*';
        i++;
      }
    } else if (char === '?') {
      regexStr += '[^/]';
      i++;
    } else if (['.', '+', '^', '$', '(', ')', '[', ']', '{', '}', '|', '\\'].includes(char)) {
      regexStr += `\\${char}`;
      i++;
    } else {
      regexStr += char;
      i++;
    }
  }
  regexStr += '$';
  return new RegExp(regexStr);
}

// ---------------------------------------------------------------------------
// 6. grep_search
// ---------------------------------------------------------------------------
export interface GrepSearchArgs {
  query: string;
  path?: string;
  isRegex?: boolean;
  caseSensitive?: boolean;
  filePattern?: string;
  maxResults?: number;
}

export interface GrepMatch {
  file: string;
  line: number;
  content: string;
}

export const grepSearchTool: ToolDefinition<GrepSearchArgs> = {
  name: 'grep_search',
  description:
    'Searches for a text pattern or regular expression across files in a directory.',
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'The search string or regex pattern.',
      },
      path: {
        type: 'string',
        description: 'Directory or file path to search in (default: workspace directory).',
      },
      isRegex: {
        type: 'boolean',
        description: 'Whether query should be treated as a regular expression (default: false).',
      },
      caseSensitive: {
        type: 'boolean',
        description: 'Whether the search is case-sensitive (default: false).',
      },
      filePattern: {
        type: 'string',
        description: 'Optional glob pattern to restrict searched files (e.g. "*.ts").',
      },
      maxResults: {
        type: 'number',
        description: 'Maximum number of matching lines to return (default: 100).',
      },
    },
    required: ['query'],
  },
  execute: async (args, context): Promise<ToolResult> => {
    const {
      query,
      path: searchPath,
      isRegex = false,
      caseSensitive = false,
      filePattern,
      maxResults = 100,
    } = args;

    if (!query || typeof query !== 'string') {
      return { success: false, error: 'Parameter "query" is required and must be a string.' };
    }

    const located = locate(context, searchPath || '.');
    if (!located.ok) return located.result;
    const rootDir = located.path;
    const workspaceRoot = located.root;
    const ignoreList = ['node_modules', '.git', 'dist', 'build', '.next', '.cache', 'coverage'];
    const fileRegex = filePattern ? globToRegex(filePattern) : null;

    let searchRegex: RegExp;
    try {
      const flags = caseSensitive ? '' : 'i';
      searchRegex = isRegex ? new RegExp(query, flags) : new RegExp(escapeRegex(query), flags);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return { success: false, error: `Invalid regular expression "${query}": ${message}` };
    }

    const matches: GrepMatch[] = [];

    async function searchInFile(filePath: string, relPath: string) {
      try {
        const content = await fs.readFile(filePath, 'utf8');
        const lines = content.split(/\r?\n/);
        for (let idx = 0; idx < lines.length; idx++) {
          if (matches.length >= maxResults) break;
          const line = lines[idx];
          if (searchRegex.test(line)) {
            matches.push({
              file: relPath,
              line: idx + 1,
              content: line.trimEnd(),
            });
          }
        }
      } catch {
        // Skip binary or unreadable files
      }
    }

    async function walk(dir: string) {
      if (matches.length >= maxResults) return;

      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }

      for (const entry of entries) {
        if (matches.length >= maxResults) break;
        if (ignoreList.includes(entry.name)) continue;

        const fullEntryPath = path.join(dir, entry.name);
        const relPath = path.relative(rootDir, fullEntryPath).replace(/\\/g, '/');

        if (entry.isDirectory()) {
          await walk(fullEntryPath);
        } else if (entry.isFile()) {
          if (fileRegex && !fileRegex.test(relPath) && !fileRegex.test(entry.name)) {
            continue;
          }
          await searchInFile(fullEntryPath, toWorkspaceRelative(workspaceRoot, fullEntryPath));
        }
      }
    }

    try {
      const stat = await fs.stat(rootDir);
      if (stat.isFile()) {
        await searchInFile(rootDir, toWorkspaceRelative(workspaceRoot, rootDir));
      } else {
        await walk(rootDir);
      }

      if (matches.length === 0) {
        return {
          success: true,
          output: `No matches found for "${query}" in ${rootDir}`,
          data: { matches: [], count: 0 },
        };
      }

      const formatted = matches
        .map((m) => `${m.file}:${m.line}: ${m.content}`)
        .join('\n');

      return {
        success: true,
        output: `Found ${matches.length} match(es) for "${query}":\n${formatted}`,
        data: { matches, count: matches.length },
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return { success: false, error: `Error during grep search: ${message}` };
    }
  },
};

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ---------------------------------------------------------------------------
// 7. list_directory
// ---------------------------------------------------------------------------
export interface ListDirectoryArgs {
  path?: string;
  maxDepth?: number;
  ignore?: string[];
}

export const listDirectoryTool: ToolDefinition<ListDirectoryArgs> = {
  name: 'list_directory',
  description:
    'Lists contents of a directory in hierarchical tree format showing file types, subdirectories, and counts.',
  parameters: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'Directory path to list (default: workspace root).',
      },
      maxDepth: {
        type: 'number',
        description: 'Maximum recursion depth (default: 3).',
      },
      ignore: {
        type: 'array',
        description: 'Folder or file names to ignore (default: node_modules, .git, dist, build).',
        items: { type: 'string' },
      },
    },
  },
  execute: async (args, context): Promise<ToolResult> => {
    const { path: dirPath, maxDepth = 3, ignore } = args;
    const located = locate(context, dirPath || '.');
    if (!located.ok) return located.result;
    const rootDir = located.path;
    const defaultIgnore = ['node_modules', '.git', 'dist', 'build', '.next', '.cache', 'coverage'];
    const ignoreList = ignore ? [...defaultIgnore, ...ignore] : defaultIgnore;

    const lines: string[] = [];
    let fileCount = 0;
    let dirCount = 0;

    async function buildTree(currentDir: string, prefix: string, depth: number) {
      if (depth > maxDepth) return;

      let entries;
      try {
        entries = await fs.readdir(currentDir, { withFileTypes: true });
      } catch {
        return;
      }

      // Sort directories first, then alphabetical
      entries.sort((a, b) => {
        if (a.isDirectory() && !b.isDirectory()) return -1;
        if (!a.isDirectory() && b.isDirectory()) return 1;
        return a.name.localeCompare(b.name);
      });

      const filtered = entries.filter((e) => !ignoreList.includes(e.name));

      for (let i = 0; i < filtered.length; i++) {
        const entry = filtered[i];
        const isLast = i === filtered.length - 1;
        const pointer = isLast ? '└── ' : '├── ';
        const childPrefix = prefix + (isLast ? '    ' : '│   ');

        if (entry.isDirectory()) {
          dirCount++;
          lines.push(`${prefix}${pointer}${entry.name}/`);
          await buildTree(path.join(currentDir, entry.name), childPrefix, depth + 1);
        } else {
          fileCount++;
          lines.push(`${prefix}${pointer}${entry.name}`);
        }
      }
    }

    try {
      const baseName = path.basename(rootDir) || rootDir;
      lines.push(`${baseName}/`);
      await buildTree(rootDir, '', 1);

      const treeOutput = lines.join('\n');
      return {
        success: true,
        output: `${treeOutput}\n\n${dirCount} directories, ${fileCount} files`,
        data: { rootDir, dirCount, fileCount, tree: treeOutput },
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return { success: false, error: `Failed to list directory: ${message}` };
    }
  },
};

// ---------------------------------------------------------------------------
// 8-9. command_output / stop_command (background jobs)
// ---------------------------------------------------------------------------
export const commandOutputTool: ToolDefinition<{ id: string }> = {
  name: 'command_output',
  description: 'Returns new output from a background command since you last checked, and whether it is still running.',
  parameters: {
    type: 'object',
    properties: { id: { type: 'string', description: 'The job id run_command returned.' } },
    required: ['id'],
  },
  execute: (args, context) => {
    if (!context?.sessionId) return { success: false, error: 'No session.' };
    const out = readJob(context.sessionId, String(args.id ?? ''));
    return typeof out === 'string' ? { success: true, output: out } : { success: false, error: out.error };
  },
};

export const stopCommandTool: ToolDefinition<{ id: string }> = {
  name: 'stop_command',
  description: 'Stops a background command and everything it started.',
  parameters: {
    type: 'object',
    properties: { id: { type: 'string', description: 'The job id run_command returned.' } },
    required: ['id'],
  },
  execute: (args, context) => {
    if (!context?.sessionId) return { success: false, error: 'No session.' };
    return stopJob(context.sessionId, String(args.id ?? ''))
      ? { success: true, output: `Stopped ${String(args.id)}.` }
      : { success: false, error: `No background command with id ${String(args.id)}.` };
  },
};

/** One line for the environment section: which shells exist, default first. */
export function describeShells(): string {
  return availableShells().map((s, i) => `${s.name}${i === 0 ? ' (default)' : ''}`).join(', ');
}

// ---------------------------------------------------------------------------
// Tool Suite Registry & Factory
// ---------------------------------------------------------------------------
export class ToolRegistry {
  private tools = new Map<string, ToolDefinition>();

  constructor(initialTools: ToolDefinition[] = []) {
    for (const tool of initialTools) {
      this.register(tool);
    }
  }

  register(tool: ToolDefinition): void {
    this.tools.set(tool.name, tool);
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  getAll(): ToolDefinition[] {
    return Array.from(this.tools.values());
  }

  async execute(name: string, args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      return {
        success: false,
        error: `Tool "${name}" is not registered. Available tools: ${Array.from(this.tools.keys()).join(', ')}`,
      };
    }
    try {
      return await tool.execute(args, context);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        error: `Tool "${name}" encountered an unhandled error: ${message}`,
      };
    }
  }
}

/**
 * The core tools: shell (with background jobs) and file tools.
 */
export function createDefaultTools(): ToolDefinition[] {
  return [
    runCommandTool,
    readFileTool,
    writeFileTool,
    editFileTool,
    globSearchTool,
    grepSearchTool,
    listDirectoryTool,
    commandOutputTool,
    stopCommandTool,
  ];
}
