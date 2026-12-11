import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';

import {
  createDefaultTools,
  ToolRegistry,
  runCommandTool,
  readFileTool,
  writeFileTool,
  editFileTool,
  globSearchTool,
  grepSearchTool,
  computeUnifiedDiff,
  commandTimeoutMs,
  MAX_COMMAND_TIMEOUT_MS,
} from '../../agent/index.js';

let tempDir: string;

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'freellm-agent-tools-'));
});

afterEach(async () => {
  try {
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Windows file lock safety
  }
});

describe('agent tools', () => {
  it('write_file and read_file create and slice files', async () => {
    const context = { workspaceDir: tempDir };
    const filePath = 'nested/dir/test.txt';
    const content = ['line 1', 'line 2', 'line 3', 'line 4', 'line 5'].join('\n');

    const writeRes = await writeFileTool.execute({ path: filePath, content }, context);
    expect(writeRes.success).toBe(true);

    const readFull = await readFileTool.execute({ path: filePath }, context);
    expect(readFull.success).toBe(true);
    expect(readFull.output).toContain('1: line 1');
    expect(readFull.output).toContain('5: line 5');

    const readSliced = await readFileTool.execute({ path: filePath, offset: 2, limit: 2 }, context);
    expect(readSliced.success).toBe(true);
    expect(readSliced.output).toContain('2: line 2');
    expect(readSliced.output).toContain('3: line 3');
    expect(readSliced.output).not.toContain('1: line 1');
    expect(readSliced.output).not.toContain('4: line 4');
  });

  it('edit_file performs find-and-replace', async () => {
    const context = { workspaceDir: tempDir };
    const filePath = 'edit-test.txt';
    await writeFileTool.execute({ path: filePath, content: 'Hello World! Foo Bar.' }, context);

    const editRes = await editFileTool.execute(
      { path: filePath, target: 'Foo Bar', replacement: 'Agent Core' },
      context,
    );
    expect(editRes.success).toBe(true);

    const readBack = await readFileTool.execute({ path: filePath }, context);
    expect(readBack.output).toContain('Hello World! Agent Core.');

    const failedEdit = await editFileTool.execute(
      { path: filePath, target: 'NonExistingString', replacement: 'X' },
      context,
    );
    expect(failedEdit.success).toBe(false);
    expect(failedEdit.error).toContain('Target text not found');
  });

  it('run_command executes a command and truncates long output', async () => {
    const context = { workspaceDir: tempDir };

    const res = await runCommandTool.execute({ command: 'node -e "console.log(\'test output\')"' }, context);
    expect(res.success).toBe(true);
    expect(res.output).toContain('test output');

    const largeCommand = 'node -e "for(let i=1; i<=150; i++) console.log(\'Line \' + i);"';
    const truncRes = await runCommandTool.execute({ command: largeCommand }, context);
    expect(truncRes.success).toBe(true);
    // The head and the tail are kept; the middle is cut.
    const lines = (truncRes.output ?? '').split(/\r?\n/);
    expect(lines).toContain('Line 1');
    expect(lines).toContain('Line 30');
    expect(lines).not.toContain('Line 31');
    expect(lines).not.toContain('Line 70');
    expect(lines).toContain('Line 71');
    expect(lines).toContain('Line 150');
    expect(truncRes.output).toContain('40 lines cut (150 total)');
    expect(truncRes.data?.truncated).toBe(true);
  }, 15000);

  it('glob_search and grep_search find matching files and patterns', async () => {
    const context = { workspaceDir: tempDir };
    await writeFileTool.execute({ path: 'src/main.ts', content: 'console.log("target_string");' }, context);
    await writeFileTool.execute({ path: 'src/util.ts', content: 'export const helper = 42;' }, context);
    await writeFileTool.execute({ path: 'docs/readme.md', content: 'A markdown file with target_string' }, context);

    const globRes = await globSearchTool.execute({ pattern: '**/*.ts' }, context);
    expect(globRes.success).toBe(true);
    expect(globRes.data?.files).toContain('src/main.ts');
    expect(globRes.data?.files).toContain('src/util.ts');
    expect(globRes.data?.files).not.toContain('docs/readme.md');

    const grepRes = await grepSearchTool.execute({ query: 'target_string' }, context);
    expect(grepRes.success).toBe(true);
    expect(grepRes.data?.count).toBe(2);
    expect(grepRes.output).toContain('src/main.ts:1');
    expect(grepRes.output).toContain('docs/readme.md:1');
  });

  it('createDefaultTools returns the 9 core tools and ToolRegistry holds them', () => {
    const tools = createDefaultTools();
    expect(tools.map((t) => t.name)).toEqual([
      'run_command',
      'read_file',
      'write_file',
      'edit_file',
      'glob_search',
      'grep_search',
      'list_directory',
      'command_output',
      'stop_command',
    ]);
    const registry = new ToolRegistry(tools);
    for (const t of tools) expect(registry.has(t.name)).toBe(true);
    expect(registry.getAll().length).toBe(9);
  });

  it('ToolRegistry reports an unregistered tool', async () => {
    const registry = new ToolRegistry(createDefaultTools());
    const res = await registry.execute('nope', {}, { workspaceDir: tempDir });
    expect(res.success).toBe(false);
    expect(res.error).toContain('Tool "nope" is not registered');
  });
});

describe('read_file edge cases', () => {
  it('returns an error when the file does not exist', async () => {
    const result = await readFileTool.execute({ path: 'non-existent.txt' }, { workspaceDir: tempDir });
    expect(result.success).toBe(false);
    expect(result.error).toContain('Could not read file at "non-existent.txt"');
  });

  it('returns an error when path is missing', async () => {
    const result = await readFileTool.execute({} as any, { workspaceDir: tempDir });
    expect(result.success).toBe(false);
    expect(result.error).toContain('Parameter "path" is required');
  });

  it('rejects an offset beyond the line count', async () => {
    await fs.writeFile(path.join(tempDir, 'sample.txt'), 'line 1\nline 2\n');
    const result = await readFileTool.execute({ path: 'sample.txt', offset: 10 }, { workspaceDir: tempDir });
    expect(result.success).toBe(false);
    expect(result.error).toContain('is beyond total line count');
  });

  it('reads an absolute file path inside the workspace', async () => {
    const absPath = path.join(tempDir, 'absolute.txt');
    await fs.writeFile(absPath, 'absolute content');
    const result = await readFileTool.execute({ path: absPath }, { workspaceDir: tempDir });
    expect(result.success).toBe(true);
    expect(result.output).toContain('1: absolute content');
  });
});

describe('write_file edge cases', () => {
  it('respects overwrite: false when the file exists', async () => {
    const filePath = 'existing.txt';
    await fs.writeFile(path.join(tempDir, filePath), 'initial');
    const result = await writeFileTool.execute(
      { path: filePath, content: 'new content', overwrite: false },
      { workspaceDir: tempDir },
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain('File already exists');
    expect(await fs.readFile(path.join(tempDir, filePath), 'utf8')).toBe('initial');
  });

  it('overwrites by default', async () => {
    const filePath = 'existing.txt';
    await fs.writeFile(path.join(tempDir, filePath), 'initial');
    const result = await writeFileTool.execute(
      { path: filePath, content: 'updated content' },
      { workspaceDir: tempDir },
    );
    expect(result.success).toBe(true);
    expect(await fs.readFile(path.join(tempDir, filePath), 'utf8')).toBe('updated content');
  });

  it('creates nested directories', async () => {
    const filePath = 'a/b/c/d/deep.txt';
    const result = await writeFileTool.execute(
      { path: filePath, content: 'deep content' },
      { workspaceDir: tempDir },
    );
    expect(result.success).toBe(true);
    expect(await fs.readFile(path.join(tempDir, filePath), 'utf8')).toBe('deep content');
  });
});

describe('edit_file edge cases', () => {
  it('matches LF targets in a CRLF file and keeps the file CRLF', async () => {
    const filePath = 'cart.js';
    await fs.writeFile(path.join(tempDir, filePath), 'export function a() {\r\n  return 1\r\n}\r\n')

    const single = await editFileTool.execute(
      { path: filePath, target: '  return 1\n}', replacement: '  return 2\n}\n\nexport const b = 3' },
      { workspaceDir: tempDir },
    );
    expect(single.success).toBe(true);
    expect(await fs.readFile(path.join(tempDir, filePath), 'utf8')).toBe(
      'export function a() {\r\n  return 2\r\n}\r\n\r\nexport const b = 3\r\n',
    );

    const batch = await editFileTool.execute(
      { path: filePath, edits: [{ target: 'a() {\n', replacement: 'a(): number {\n' }] },
      { workspaceDir: tempDir },
    );
    expect(batch.success).toBe(true);
    expect(await fs.readFile(path.join(tempDir, filePath), 'utf8')).toContain('a(): number {\r\n');
  });

  it('applies batch edits in sequence', async () => {
    const filePath = 'batch.txt';
    await fs.writeFile(path.join(tempDir, filePath), 'foo bar baz qux');

    const result = await editFileTool.execute(
      {
        path: filePath,
        edits: [
          { target: 'foo', replacement: 'one' },
          { target: 'bar', replacement: 'two' },
          { target: 'baz', replacement: 'three' },
        ],
      },
      { workspaceDir: tempDir },
    );

    expect(result.success).toBe(true);
    expect(await fs.readFile(path.join(tempDir, filePath), 'utf8')).toBe('one two three qux');
  });

  it('applies a unified diff patch', async () => {
    const filePath = 'patch-me.txt';
    await fs.writeFile(path.join(tempDir, filePath), ['line 1', 'line 2 - old', 'line 3'].join('\n'));

    const diffPatch = `--- a/patch-me.txt
+++ b/patch-me.txt
@@ -1,3 +1,3 @@
 line 1
-line 2 - old
+line 2 - patched
 line 3`;

    const result = await editFileTool.execute({ path: filePath, patch: diffPatch }, { workspaceDir: tempDir });

    expect(result.success).toBe(true);
    const patched = await fs.readFile(path.join(tempDir, filePath), 'utf8');
    expect(patched).toContain('line 2 - patched');
    expect(patched).not.toContain('line 2 - old');
  });

  it('writes $-patterns in a replacement byte-for-byte', async () => {
    const replacement = "a $$ b $& c $` d $' e $1";
    await fs.writeFile(path.join(tempDir, 'single.txt'), 'before TARGET after');
    await fs.writeFile(path.join(tempDir, 'batch.txt'), 'before TARGET after');

    const single = await editFileTool.execute(
      { path: 'single.txt', target: 'TARGET', replacement },
      { workspaceDir: tempDir },
    );
    const batch = await editFileTool.execute(
      { path: 'batch.txt', edits: [{ target: 'TARGET', replacement }] },
      { workspaceDir: tempDir },
    );

    expect(single.success).toBe(true);
    expect(batch.success).toBe(true);
    const expected = `before ${replacement} after`;
    expect(await fs.readFile(path.join(tempDir, 'single.txt'), 'utf8')).toBe(expected);
    expect(await fs.readFile(path.join(tempDir, 'batch.txt'), 'utf8')).toBe(expected);
  });

  it('applies every hunk of a multi-hunk patch, including a pure insertion', async () => {
    const initial = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', ''].join('\n');
    await fs.writeFile(path.join(tempDir, 'multi.txt'), initial);

    const diffPatch = `--- a/multi.txt
+++ b/multi.txt
@@ -1,3 +1,3 @@
 one
-two
+TWO $& kept
 three
@@ -5,0 +6,1 @@
+inserted after five
@@ -8,3 +9,3 @@
 eight
-nine
+NINE
 ten
`;

    const result = await editFileTool.execute({ path: 'multi.txt', patch: diffPatch }, { workspaceDir: tempDir });

    expect(result.success).toBe(true);
    expect(result.output).toContain('Successfully applied 3 edit(s)');
    expect(await fs.readFile(path.join(tempDir, 'multi.txt'), 'utf8')).toBe(
      ['one', 'TWO $& kept', 'three', 'four', 'five', 'inserted after five', 'six', 'seven', 'eight', 'NINE', 'ten', ''].join('\n'),
    );
  });

  it('fails without writing when any hunk does not apply', async () => {
    const initial = 'alpha\nbeta\ngamma\n';
    await fs.writeFile(path.join(tempDir, 'nf.txt'), initial);

    const diffPatch = `@@ -1,2 +1,2 @@
 alpha
-beta
+BETA
@@ -3,1 +3,1 @@
-not in the file
+whatever`;

    const result = await editFileTool.execute({ path: 'nf.txt', patch: diffPatch }, { workspaceDir: tempDir });

    expect(result.success).toBe(false);
    expect(result.error).toContain('Hunk 2 of 2 did not apply');
    expect(result.error).toContain('not in the file');
    expect(await fs.readFile(path.join(tempDir, 'nf.txt'), 'utf8')).toBe(initial);
  });

  it('fails when the context lines do not match, even if the removed line exists', async () => {
    await fs.writeFile(path.join(tempDir, 'ctx.txt'), 'x\nbeta\ny\n');
    const diffPatch = `@@ -1,3 +1,3 @@
 alpha
-beta
+BETA
 gamma`;
    const result = await editFileTool.execute({ path: 'ctx.txt', patch: diffPatch }, { workspaceDir: tempDir });
    expect(result.success).toBe(false);
    expect(await fs.readFile(path.join(tempDir, 'ctx.txt'), 'utf8')).toBe('x\nbeta\ny\n');
  });

  it('fails on a patch with no hunk headers', async () => {
    await fs.writeFile(path.join(tempDir, 'nohunk.txt'), 'a\n');
    const result = await editFileTool.execute(
      { path: 'nohunk.txt', patch: '-a\n+b' },
      { workspaceDir: tempDir },
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain('No "@@ -a,b +c,d @@" hunk headers');
    expect(await fs.readFile(path.join(tempDir, 'nohunk.txt'), 'utf8')).toBe('a\n');
  });

  it('keeps CRLF line endings when patching', async () => {
    await fs.writeFile(path.join(tempDir, 'crlf.txt'), 'line 1\r\nline 2\r\nline 3\r\n');
    const diffPatch = '@@ -1,3 +1,3 @@\n line 1\n-line 2\n+line two\n line 3\n';

    const result = await editFileTool.execute({ path: 'crlf.txt', patch: diffPatch }, { workspaceDir: tempDir });

    expect(result.success).toBe(true);
    expect(await fs.readFile(path.join(tempDir, 'crlf.txt'), 'utf8')).toBe('line 1\r\nline two\r\nline 3\r\n');
  });

  it('fails when no edit form is given', async () => {
    const filePath = 'empty-edit.txt';
    await fs.writeFile(path.join(tempDir, filePath), 'content');
    const result = await editFileTool.execute({ path: filePath }, { workspaceDir: tempDir });
    expect(result.success).toBe(false);
    expect(result.error).toContain('Either ("target" and "replacement"), "patch", or "edits" must be provided');
  });
});

describe('run_command edge cases', () => {
  it('runs in a custom cwd', async () => {
    const subDir = path.join(tempDir, 'subdir');
    await fs.mkdir(subDir, { recursive: true });

    const res = await runCommandTool.execute(
      { command: 'node -e "console.log(process.cwd())"', cwd: 'subdir' },
      { workspaceDir: tempDir },
    );
    expect(res.success).toBe(true);
    expect(res.output?.toLowerCase()).toContain('subdir');
  }, 15000);

  it('reports the exit code on a non-zero exit', async () => {
    const res = await runCommandTool.execute({ command: 'node -e "process.exit(42)"' }, { workspaceDir: tempDir });
    expect(res.success).toBe(false);
    expect(res.data?.exitCode).toBe(42);
  }, 15000);

  it('captures stderr in the output', async () => {
    const res = await runCommandTool.execute(
      { command: 'node -e "console.error(\'custom stderr error\'); process.exit(1);"' },
      { workspaceDir: tempDir },
    );
    expect(res.success).toBe(false);
    expect(res.output).toContain('custom stderr error');
  }, 15000);
});

// A command whose child starts a grandchild that shares its stdio pipes; both
// sleep for a minute. Killing only the shell (or only the child) leaves the
// pipes open, so the command would never report back.
const TREE_SCRIPT = [
  "const { spawn } = require('child_process');",
  "const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'inherit' });",
  "require('fs').writeFileSync('gc.pid', String(gc.pid));",
  'setTimeout(() => {}, 60000);',
].join('\n');

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function grandchildGone(dir: string): Promise<boolean> {
  const pid = Number(await fs.readFile(path.join(dir, 'gc.pid'), 'utf8'));
  for (let i = 0; i < 30 && isAlive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  return !isAlive(pid);
}

async function waitForFile(file: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    try {
      await fs.access(file);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error(`${file} never appeared`);
}

describe('run_command limits', () => {
  it('kills the whole process tree when the command times out', async () => {
    await fs.writeFile(path.join(tempDir, 'tree.js'), TREE_SCRIPT);
    const started = Date.now();
    const res = await runCommandTool.execute({ command: 'node tree.js', timeoutMs: 1500 }, { workspaceDir: tempDir });
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(res.success).toBe(false);
    expect(res.data?.timedOut).toBe(true);
    expect(res.error).toContain('timed out after 1500ms');
    expect(await grandchildGone(tempDir)).toBe(true);
  }, 30_000);

  it('kills the whole process tree when the run is cancelled', async () => {
    await fs.writeFile(path.join(tempDir, 'tree.js'), TREE_SCRIPT);
    const controller = new AbortController();
    const pending = runCommandTool.execute({ command: 'node tree.js' }, { workspaceDir: tempDir, signal: controller.signal });
    await waitForFile(path.join(tempDir, 'gc.pid'));
    const started = Date.now();
    controller.abort();
    const res = await pending;
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(res.success).toBe(false);
    expect(res.error).toContain('cancelled');
    expect(await grandchildGone(tempDir)).toBe(true);
  }, 30_000);

  it('does not start a command when the run is already cancelled', async () => {
    const controller = new AbortController();
    controller.abort();
    const res = await runCommandTool.execute(
      { command: `node -e "require('fs').writeFileSync('ran.txt','1')"` },
      { workspaceDir: tempDir, signal: controller.signal },
    );
    expect(res.success).toBe(false);
    await expect(fs.access(path.join(tempDir, 'ran.txt'))).rejects.toThrow();
  });

  it('clamps the timeout the model asks for', () => {
    expect(MAX_COMMAND_TIMEOUT_MS).toBe(600_000);
    expect(commandTimeoutMs(undefined)).toBe(30_000);
    expect(commandTimeoutMs(5_000)).toBe(5_000);
    expect(commandTimeoutMs(1e12)).toBe(600_000);
    expect(commandTimeoutMs(Number.POSITIVE_INFINITY)).toBe(600_000);
    expect(commandTimeoutMs(-1)).toBe(30_000);
    expect(commandTimeoutMs(Number.NaN)).toBe(30_000);
    expect(commandTimeoutMs('9000')).toBe(30_000);
  });
});

describe('glob_search and grep_search edge cases', () => {
  it('glob_search honours custom ignore entries', async () => {
    await fs.mkdir(path.join(tempDir, 'ignore_me'), { recursive: true });
    await fs.writeFile(path.join(tempDir, 'ignore_me', 'test.ts'), 'export const a = 1;');
    await fs.writeFile(path.join(tempDir, 'keep.ts'), 'export const b = 2;');

    const result = await globSearchTool.execute(
      { pattern: '**/*.ts', ignore: ['ignore_me'] },
      { workspaceDir: tempDir },
    );

    expect(result.success).toBe(true);
    expect(result.data?.files).toContain('keep.ts');
    expect(result.data?.files).not.toContain('ignore_me/test.ts');
  });

  it('grep_search supports regex, case sensitivity and filePattern', async () => {
    await fs.writeFile(path.join(tempDir, 'code.ts'), 'const MATCH_ME = 100;\nconst match_me = 200;');
    await fs.writeFile(path.join(tempDir, 'notes.txt'), 'const MATCH_ME in text file = 300;');

    const caseRes = await grepSearchTool.execute({ query: 'MATCH_ME', caseSensitive: true }, { workspaceDir: tempDir });
    expect(caseRes.success).toBe(true);
    expect(caseRes.output).toContain('MATCH_ME');
    expect(caseRes.output).not.toContain('match_me = 200');

    const filePatternRes = await grepSearchTool.execute(
      { query: 'MATCH_ME', filePattern: '*.ts' },
      { workspaceDir: tempDir },
    );
    expect(filePatternRes.success).toBe(true);
    expect(filePatternRes.data?.matches.some((m: any) => m.file === 'code.ts')).toBe(true);
    expect(filePatternRes.data?.matches.some((m: any) => m.file === 'notes.txt')).toBe(false);

    const regexRes = await grepSearchTool.execute(
      { query: 'match_me\\s*=\\s*\\d+', isRegex: true },
      { workspaceDir: tempDir },
    );
    expect(regexRes.success).toBe(true);
    expect(regexRes.data?.count).toBeGreaterThanOrEqual(1);
  });
});

describe('computeUnifiedDiff', () => {
  it('returns an empty string for identical content', () => {
    const content = 'line 1\nline 2\nline 3';
    expect(computeUnifiedDiff('test.ts', content, content)).toBe('');
  });

  it('produces a diff for a replaced line', () => {
    const oldContent = 'const a = 1;\nconst b = 2;\nconst c = 3;';
    const newContent = 'const a = 1;\nconst b = 20;\nconst c = 3;';
    const diff = computeUnifiedDiff('src/math.ts', oldContent, newContent);

    expect(diff).toContain('--- a/src/math.ts');
    expect(diff).toContain('+++ b/src/math.ts');
    expect(diff).toContain('@@ -1,3 +1,3 @@');
    expect(diff).toContain('-const b = 2;');
    expect(diff).toContain('+const b = 20;');
    expect(diff).toContain(' const a = 1;');
  });

  it('produces diffs for added and deleted lines', () => {
    const oldContent = 'first\nsecond\nthird';
    const newContent = 'first\nsecond\ninserted\nthird';
    expect(computeUnifiedDiff('doc.txt', oldContent, newContent)).toContain('+inserted');
    expect(computeUnifiedDiff('doc.txt', newContent, oldContent)).toContain('-inserted');
  });
});
