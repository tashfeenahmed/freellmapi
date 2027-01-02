import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

import {
  resolveInWorkspace,
  WorkspaceEscapeError,
  writeFileTool,
  readFileTool,
  editFileTool,
  runCommandTool,
  globSearchTool,
  grepSearchTool,
  listDirectoryTool,
} from '../../agent/index.js';

// `parent/ws` is the workspace root; `parent` and `outside` are ours to inspect.
let parent: string;
let root: string;
let outside: string;

beforeEach(() => {
  parent = fs.mkdtempSync(path.join(os.tmpdir(), 'freellm-agent-ws-'));
  root = path.join(parent, 'ws');
  fs.mkdirSync(root);
  outside = fs.mkdtempSync(path.join(os.tmpdir(), 'freellm-agent-outside-'));
});

afterEach(() => {
  for (const dir of [parent, outside]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Windows file lock safety
    }
  }
});

function realRoot(): string {
  return fs.realpathSync.native(root);
}

function flipDriveCase(p: string): string {
  const first = p[0];
  const flipped = first === first.toUpperCase() ? first.toLowerCase() : first.toUpperCase();
  return flipped + p.slice(1);
}

describe('resolveInWorkspace', () => {
  it('resolves forward- and back-slashed relative paths under the root', () => {
    expect(resolveInWorkspace(root, 'server/src/x.ts')).toBe(path.join(realRoot(), 'server', 'src', 'x.ts'));
    const backslashed = resolveInWorkspace(root, 'server\\src\\x.ts');
    if (process.platform === 'win32') {
      expect(backslashed).toBe(path.join(realRoot(), 'server', 'src', 'x.ts'));
    } else {
      // On POSIX a backslash is an ordinary filename character.
      expect(backslashed).toBe(path.join(realRoot(), 'server\\src\\x.ts'));
    }
  });

  it('resolves the root itself', () => {
    expect(resolveInWorkspace(root, '.')).toBe(realRoot());
  });

  it('accepts an absolute path inside the root', () => {
    fs.writeFileSync(path.join(root, 'a.txt'), 'a');
    expect(resolveInWorkspace(root, path.join(root, 'a.txt'))).toBe(path.join(realRoot(), 'a.txt'));
  });

  it.skipIf(process.platform !== 'win32')('accepts an absolute path with the drive letter case flipped', () => {
    const abs = flipDriveCase(path.join(root, 'a.txt'));
    expect(abs).not.toBe(path.join(root, 'a.txt'));
    const resolved = resolveInWorkspace(root, abs);
    expect(resolved.toLowerCase()).toBe(path.join(realRoot(), 'a.txt').toLowerCase());
  });

  it('accepts a name that merely starts with two dots', () => {
    expect(resolveInWorkspace(root, '..hidden')).toBe(path.join(realRoot(), '..hidden'));
  });

  it('rejects ../ escapes', () => {
    expect(() => resolveInWorkspace(root, '../outside.txt')).toThrow(WorkspaceEscapeError);
    expect(() => resolveInWorkspace(root, 'a/../../outside.txt')).toThrow(WorkspaceEscapeError);
    expect(() => resolveInWorkspace(root, '..')).toThrow(WorkspaceEscapeError);
  });

  it('rejects an absolute path in the temp dir outside the root', () => {
    expect(() => resolveInWorkspace(root, path.join(outside, 'a.txt'))).toThrow(WorkspaceEscapeError);
    expect(() => resolveInWorkspace(root, path.join(os.tmpdir(), 'a.txt'))).toThrow(WorkspaceEscapeError);
  });

  it('rejects a sibling directory that shares the root as a prefix', () => {
    fs.mkdirSync(root + '-evil');
    expect(() => resolveInWorkspace(root, path.join(root + '-evil', 'a.txt'))).toThrow(WorkspaceEscapeError);
    expect(() => resolveInWorkspace(root, `../${path.basename(root)}-evil/a.txt`)).toThrow(WorkspaceEscapeError);
  });

  it('rejects a path through a junction that points outside the root', () => {
    fs.symlinkSync(outside, path.join(root, 'link'), 'junction');
    expect(() => resolveInWorkspace(root, 'link/a.txt')).toThrow(WorkspaceEscapeError);
    expect(() => resolveInWorkspace(root, 'link')).toThrow(WorkspaceEscapeError);
  });

  it('rejects a path through a dangling link', () => {
    const missing = path.join(outside, 'not-yet');
    fs.symlinkSync(missing, path.join(root, 'dangling'), 'junction');
    expect(() => resolveInWorkspace(root, 'dangling')).toThrow(WorkspaceEscapeError);
    expect(() => resolveInWorkspace(root, 'dangling/a.txt')).toThrow(WorkspaceEscapeError);
  });

  it('accepts a junction that stays inside the root', () => {
    fs.mkdirSync(path.join(root, 'real'));
    fs.symlinkSync(path.join(root, 'real'), path.join(root, 'alias'), 'junction');
    expect(resolveInWorkspace(root, 'alias/a.txt')).toBe(path.join(realRoot(), 'real', 'a.txt'));
  });

  it('rejects an empty workspace root', () => {
    expect(() => resolveInWorkspace('', 'a.txt')).toThrow(WorkspaceEscapeError);
    expect(() => resolveInWorkspace('   ', 'a.txt')).toThrow(WorkspaceEscapeError);
  });
});

describe('file tools are confined to the workspace', () => {
  const ctx = () => ({ workspaceDir: root });

  it('write_file with ../x fails and writes nothing outside the root', async () => {
    const result = await writeFileTool.execute({ path: '../x', content: 'escaped' }, ctx());
    expect(result.success).toBe(false);
    expect(result.error).toContain('outside the workspace');
    expect(fs.existsSync(path.join(parent, 'x'))).toBe(false);
  });

  it('write_file through an escaping junction writes nothing outside the root', async () => {
    fs.symlinkSync(outside, path.join(root, 'link'), 'junction');
    const result = await writeFileTool.execute({ path: 'link/a.txt', content: 'escaped' }, ctx());
    expect(result.success).toBe(false);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it('read_file and edit_file refuse a file outside the root', async () => {
    const secret = path.join(outside, 'secret.txt');
    fs.writeFileSync(secret, 'secret');
    const read = await readFileTool.execute({ path: secret }, ctx());
    expect(read.success).toBe(false);
    expect(read.output).toBeUndefined();
    const edit = await editFileTool.execute({ path: secret, target: 'secret', replacement: 'pwned' }, ctx());
    expect(edit.success).toBe(false);
    expect(fs.readFileSync(secret, 'utf8')).toBe('secret');
  });

  it('run_command refuses a cwd outside the root', async () => {
    const result = await runCommandTool.execute({ command: 'node -e "1"', cwd: '..' }, ctx());
    expect(result.success).toBe(false);
    expect(result.error).toContain('outside the workspace');
  });

  it('glob_search, grep_search and list_directory refuse a search path outside the root', async () => {
    fs.writeFileSync(path.join(outside, 'leak.ts'), 'const LEAK = 1;');
    const glob = await globSearchTool.execute({ pattern: '**/*.ts', path: outside }, ctx());
    const grep = await grepSearchTool.execute({ query: 'LEAK', path: outside }, ctx());
    const list = await listDirectoryTool.execute({ path: '..' }, ctx());
    for (const result of [glob, grep, list]) {
      expect(result.success).toBe(false);
      expect(result.error).toContain('outside the workspace');
    }
  });

  it('search results are relative to the workspace root', async () => {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'main.ts'), 'const NEEDLE = 1;');
    const glob = await globSearchTool.execute({ pattern: '*.ts', path: 'src' }, ctx());
    expect(glob.data?.files).toEqual(['src/main.ts']);
    const grep = await grepSearchTool.execute({ query: 'NEEDLE', path: 'src' }, ctx());
    expect(grep.data?.matches.map((m: { file: string }) => m.file)).toEqual(['src/main.ts']);
    const grepFile = await grepSearchTool.execute({ query: 'NEEDLE', path: 'src/main.ts' }, ctx());
    expect(grepFile.data?.matches.map((m: { file: string }) => m.file)).toEqual(['src/main.ts']);
  });

  it('every tool returns "No workspace" without a workspace', async () => {
    const noWorkspace = { workspaceDir: '' };
    const results = await Promise.all([
      runCommandTool.execute({ command: 'node -e "1"' }, noWorkspace),
      readFileTool.execute({ path: 'a.txt' }, noWorkspace),
      writeFileTool.execute({ path: 'a.txt', content: 'a' }, noWorkspace),
      editFileTool.execute({ path: 'a.txt', target: 'a', replacement: 'b' }, noWorkspace),
      globSearchTool.execute({ pattern: '*' }, noWorkspace),
      grepSearchTool.execute({ query: 'a' }, noWorkspace),
      listDirectoryTool.execute({}, noWorkspace),
    ]);
    for (const result of results) {
      expect(result).toEqual({ success: false, error: 'No workspace' });
    }
  });
});
