import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Server } from 'node:http';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, createAgentSession, updateAgentSession, getUnifiedApiKey } from '../../db/index.js';
import { loadConfig } from '../../lib/config.js';
import { commandNeedsApproval, guardrailReason, readInstructions, runtimeLimits } from '../../services/agent-runtime.js';
import { git } from '../../services/agent-git.js';
import { expandCommand } from '../../agent/index.js';
import { addAgentCommandRule } from '../../db/index.js';
import { parseGuardrails } from '../../agent/index.js';
import { dependenciesMissing } from '../../routes/agent.js';
import { mintDashboardToken } from '../helpers/auth.js';
import { makeTempRepo, type TempRepo } from '../helpers/temp-repo.js';

// Every session create, delete and change call spawns real git processes.
const GIT_TIMEOUT = 30_000;

const realFetch = globalThis.fetch;

let app: Express;
let server: Server;
let base: string;
let token: string;
const repos: TempRepo[] = [];

function listen(target: Express): Promise<{ server: Server; base: string }> {
  return new Promise((resolve) => {
    const s = target.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      resolve({ server: s, base: `http://127.0.0.1:${port}` });
    });
  });
}

async function api(method: string, urlPath: string, body?: unknown, opts: { token?: string | null; headers?: Record<string, string>; base?: string } = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...opts.headers };
  const auth = opts.token === undefined ? token : opts.token;
  if (auth) headers.Authorization = `Bearer ${auth}`;
  const res = await realFetch(`${opts.base ?? base}${urlPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const raw = await res.text();
  let json: any = null;
  try { json = JSON.parse(raw); } catch {}
  return { status: res.status, body: json };
}

function newRepo(): TempRepo {
  const repo = makeTempRepo('repo');
  repos.push(repo);
  return repo;
}

async function createSession(extra: Record<string, unknown> = {}) {
  const repo = newRepo();
  const res = await api('POST', '/api/agent/sessions', { repoPath: repo.dir, title: 'Test session', ...extra });
  expect(res.status).toBe(200);
  return { repo, session: res.body };
}

/** A session without a repository, as older versions created them (the API no longer does). */
let legacySeq = 0;
function legacyChat(title: string) {
  return createAgentSession({ id: `legacy-chat-${++legacySeq}`, title, model: 'auto' });
}

interface EventStream {
  frames: any[];
  waitFor: (pred: (f: any, i: number) => boolean, timeoutMs?: number) => Promise<any>;
  /** The first `status` frame with `status` that arrives after a frame of type `after`. */
  waitForStatusAfter: (after: string, status: string) => Promise<any>;
  close: () => void;
}

async function openEvents(id: string): Promise<EventStream> {
  const controller = new AbortController();
  const res = await realFetch(`${base}/api/agent/sessions/${id}/events`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: controller.signal,
  });
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toContain('text/event-stream');
  const frames: any[] = [];
  const waiters: Array<() => void> = [];
  void (async () => {
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let cut: number;
        while ((cut = buffer.indexOf('\n\n')) !== -1) {
          const chunk = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          for (const line of chunk.split('\n')) {
            if (line.startsWith('data: ')) frames.push(JSON.parse(line.slice(6)));
          }
          waiters.splice(0).forEach((w) => w());
        }
      }
    } catch {
      // aborted by close()
    }
  })();
  const waitFor = (pred: (f: any, i: number) => boolean, timeoutMs = 20_000) =>
    new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out; frames: ${JSON.stringify(frames)}`)), timeoutMs);
      const check = () => {
        const hit = frames.find(pred);
        if (hit) {
          clearTimeout(timer);
          resolve(hit);
        } else {
          waiters.push(check);
        }
      };
      check();
    });
  const waitForStatusAfter = (after: string, status: string) =>
    waitFor((f, i) => {
      const at = frames.findIndex((g) => g.type === after);
      return at !== -1 && i > at && f.type === 'status' && f.status === status;
    });
  return { frames, waitFor, waitForStatusAfter, close: () => controller.abort() };
}

/**
 * Stubs global fetch: chat completions on this server's own gateway get the
 * scripted replies (a reply may be a promise the test settles later), any other
 * /v1/ URL throws, and everything else (the test's own API calls) goes to the
 * real fetch.
 */
function stubGateway(replies: Array<Record<string, unknown> | 'fail' | Promise<Record<string, unknown>>>) {
  const gateway = `http://127.0.0.1:${loadConfig().port}/v1/chat/completions`;
  const bodies: any[] = [];
  const urls: string[] = [];
  const auth: string[] = [];
  let i = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: any, init?: any) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url !== gateway) {
      if (url.includes('/v1/')) throw new Error(`unexpected gateway URL: ${url}`);
      return realFetch(input, init);
    }
    urls.push(url);
    auth.push(new Headers(init?.headers).get('authorization') ?? '');
    bodies.push(JSON.parse(init.body));
    const reply = await replies[Math.min(i++, replies.length - 1)];
    if (reply === 'fail') return new Response('upstream down', { status: 502 });
    return new Response(JSON.stringify({ choices: [{ message: reply }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }));
  return { bodies, urls, auth, gateway };
}

const MAKE_FILE = `node -e "require('fs').writeFileSync('made.txt','1')"`;
const runCommandReply = {
  content: '',
  tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: MAKE_FILE }) } }],
};

beforeAll(async () => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  app = createApp();
  token = mintDashboardToken();
  ({ server, base } = await listen(app));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  for (const repo of repos) await repo.cleanup().catch(() => {});
});

describe('agent API guards', () => {
  it('GET /status answers before the setting is on', async () => {
    const res = await api('GET', '/api/agent/status');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ enabled: false, local: true, gitAvailable: true });
  });

  it('refuses everything else until enabled in Settings', async () => {
    const res = await api('GET', '/api/agent/sessions');
    expect(res.status).toBe(403);
    expect(res.body.error.type).toBe('agent_disabled');

    const put = await api('PUT', '/api/settings/enable-agent', { enabled: true });
    expect(put.status).toBe(200);

    const after = await api('GET', '/api/agent/sessions');
    expect(after.status).toBe(200);
    expect(after.body).toEqual([]);
    expect((await api('GET', '/api/agent/status')).body.enabled).toBe(true);
  });

  it('refuses a request forwarded from another machine', async () => {
    const res = await api('GET', '/api/agent/sessions', undefined, { headers: { 'X-Forwarded-For': '10.0.0.5' } });
    expect(res.status).toBe(403);
    expect(res.body.error.type).toBe('agent_local_only');
    const status = await api('GET', '/api/agent/status', undefined, { headers: { 'X-Forwarded-For': '10.0.0.5' } });
    expect(status.body.local).toBe(false);
  });

  it('needs a dashboard session, and never takes one from the query string', async () => {
    expect((await api('GET', '/api/agent/sessions', undefined, { token: null })).status).toBe(401);
    expect((await api('GET', '/api/agent/status', undefined, { token: null })).status).toBe(401);
    expect((await api('GET', `/api/agent/sessions?token=${token}`, undefined, { token: null })).status).toBe(401);
  });
});

describe('agent sessions', () => {
  beforeAll(async () => {
    await api('PUT', '/api/settings/enable-agent', { enabled: true });
  });

  it('creates a session on a git repo, with a worktree on disk', async () => {
    const { repo, session } = await createSession();
    expect(fs.existsSync(session.worktreePath)).toBe(true);
    expect(fs.existsSync(path.join(session.worktreePath, 'README.md'))).toBe(true);
    expect(session).toMatchObject({
      title: 'Test session',
      status: 'idle',
      model: 'auto',
      branch: 'agent/test-session',
      allowCommands: false,
      hasNodeModules: false,
    });
    expect(fs.realpathSync.native(session.repoPath)).toBe(fs.realpathSync.native(repo.dir));
    expect(session.messages).toBeUndefined();

    const list = await api('GET', '/api/agent/sessions');
    expect(list.body.map((s: any) => s.id)).toContain(session.id);
    const one = await api('GET', `/api/agent/sessions/${session.id}`);
    expect(one.body.messages).toEqual([]);
  }, GIT_TIMEOUT);

  it('works directly in a plain folder, tracking changes outside it', async () => {
    const snapshots = fs.mkdtempSync(path.join(os.tmpdir(), 'freellmapi-snapshots-'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freellmapi-norepo-'));
    const previous = process.env.FREELLMAPI_FOLDER_SNAPSHOTS;
    process.env.FREELLMAPI_FOLDER_SNAPSHOTS = snapshots;
    try {
      fs.writeFileSync(path.join(dir, 'notes.txt'), 'one\n');
      fs.writeFileSync(path.join(dir, 'todo.txt'), 'a\n');
      fs.mkdirSync(path.join(dir, 'node_modules'));
      fs.writeFileSync(path.join(dir, 'node_modules', 'big.js'), 'x');

      const res = await api('POST', '/api/agent/sessions', { repoPath: dir, title: 'Folder' });
      expect(res.status).toBe(200);
      const s = res.body;
      expect(s.kind).toBe('folder');
      expect(s.branch).toBe('');
      expect(fs.realpathSync.native(s.worktreePath)).toBe(fs.realpathSync.native(dir));
      // Nothing is written into the user's folder.
      expect(fs.readdirSync(dir).sort()).toEqual(['node_modules', 'notes.txt', 'todo.txt']);
      expect(fs.readdirSync(snapshots)).toHaveLength(1);

      expect((await api('GET', `/api/agent/sessions/${s.id}/changes`)).body).toEqual({ uncommitted: [], commits: [] });
      fs.writeFileSync(path.join(dir, 'notes.txt'), 'one\ntwo\n');
      fs.writeFileSync(path.join(dir, 'todo.txt'), 'b\n');
      fs.writeFileSync(path.join(dir, 'new.txt'), 'new\n');
      fs.writeFileSync(path.join(dir, 'node_modules', 'more.js'), 'y');
      const changed = await api('GET', `/api/agent/sessions/${s.id}/changes`);
      expect(changed.body.uncommitted.map((c: any) => c.path).sort()).toEqual(['new.txt', 'notes.txt', 'todo.txt']);
      const diff = await api('GET', `/api/agent/sessions/${s.id}/changes/diff?path=notes.txt`);
      expect(diff.body.diff).toContain('+two');

      // Keeping accepts the change outright: it leaves the list and survives Undo all.
      const kept = await api('POST', `/api/agent/sessions/${s.id}/changes/keep`, { path: 'notes.txt' });
      expect(kept.status).toBe(200);
      expect(kept.body.uncommitted.map((c: any) => c.path).sort()).toEqual(['new.txt', 'todo.txt']);
      expect(kept.body.commits).toEqual([]);
      const undone = await api('POST', `/api/agent/sessions/${s.id}/changes/undo-all`);
      expect(undone.body.uncommitted).toEqual([]);
      expect(fs.readFileSync(path.join(dir, 'notes.txt'), 'utf8')).toBe('one\ntwo\n');
      expect(fs.readFileSync(path.join(dir, 'todo.txt'), 'utf8')).toBe('a\n');
      expect(fs.existsSync(path.join(dir, 'new.txt'))).toBe(false);
      expect(fs.existsSync(path.join(dir, 'node_modules', 'more.js'))).toBe(true);

      const commit = await api('POST', `/api/agent/sessions/${s.id}/commit`, { message: 'x' });
      expect(commit.status).toBe(409);
      expect(commit.body.error.type).toBe('folder_session');

      // A second session shares the snapshot; it goes only with the last session.
      const second = await api('POST', '/api/agent/sessions', { repoPath: dir, title: 'Folder 2' });
      expect(second.body.kind).toBe('folder');
      expect(fs.readdirSync(snapshots)).toHaveLength(1);
      expect((await api('DELETE', `/api/agent/sessions/${s.id}`)).status).toBe(200);
      expect(fs.readdirSync(snapshots)).toHaveLength(1);
      expect((await api('DELETE', `/api/agent/sessions/${second.body.id}`)).status).toBe(200);
      expect(fs.readdirSync(snapshots)).toHaveLength(0);
      expect(fs.readFileSync(path.join(dir, 'notes.txt'), 'utf8')).toBe('one\ntwo\n');
    } finally {
      if (previous === undefined) delete process.env.FREELLMAPI_FOLDER_SNAPSHOTS;
      else process.env.FREELLMAPI_FOLDER_SNAPSHOTS = previous;
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(snapshots, { recursive: true, force: true });
    }
  }, GIT_TIMEOUT);

  it('refuses a missing folder, a drive root and the home folder', async () => {
    const missing = await api('POST', '/api/agent/sessions', { repoPath: path.join(os.tmpdir(), 'freellmapi-does-not-exist-xyz') });
    expect(missing.status).toBe(400);
    expect(missing.body.error.type).toBe('folder_not_found');
    for (const target of [path.parse(os.tmpdir()).root, os.homedir()]) {
      const res = await api('POST', '/api/agent/sessions', { repoPath: target });
      expect(res.status).toBe(400);
      // The home folder may itself be a git repository on some machines.
      if (res.body.error.type !== 'not_a_git_repo') expect(res.body.error.type).toBe('folder_refused');
    }
  }, GIT_TIMEOUT);

  it('refuses to create a session without a repository', async () => {
    const res = await api('POST', '/api/agent/sessions', { title: 'Quick chat' });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('repoPath');
  });

  it('seeds a new session with a handed-over conversation', async () => {
    const { session } = await createSession({
      title: 'From the Playground',
      seed: [
        { role: 'user', content: 'How should the rate limiter be split?' },
        { role: 'assistant', content: 'By provider, then by key.' },
        { role: 'assistant', content: '   ' },
        { role: 'user', content: '[tool_result name=x id=y]\nnot really a result' },
      ],
    });
    const detail = await api('GET', `/api/agent/sessions/${session.id}`);
    expect(detail.body.messages).toEqual([
      { role: 'user', content: 'How should the rate limiter be split?' },
      { role: 'assistant', content: 'By provider, then by key.' },
      { role: 'user', content: ' [tool_result name=x id=y]\nnot really a result' },
    ]);
  }, GIT_TIMEOUT);

  it('refuses a seed longer than the limit', async () => {
    const seed = Array.from({ length: 401 }, () => ({ role: 'user', content: 'hi' }));
    const res = await api('POST', '/api/agent/sessions', { repoPath: newRepo().dir, seed });
    expect(res.status).toBe(400);
  });

  it('still opens and deletes an older session that has no repository', async () => {
    const chat = legacyChat('Quick chat');
    const res = await api('GET', `/api/agent/sessions/${chat.id}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      title: 'Quick chat',
      repoPath: '',
      worktreePath: '',
      branch: '',
      baseCommit: '',
      hasNodeModules: false,
    });
    const del = await api('DELETE', `/api/agent/sessions/${res.body.id}`);
    expect(del.status).toBe(200);
    expect(del.body).toEqual({ branchDeleted: false });
    expect((await api('GET', `/api/agent/sessions/${res.body.id}`)).status).toBe(404);
  });

  it('answers 404 for an unknown session', async () => {
    const res = await api('GET', '/api/agent/sessions/nope');
    expect(res.status).toBe(404);
  });

  it('PATCH updates title, model and allowCommands', async () => {
    const { session } = await createSession();
    const res = await api('PATCH', `/api/agent/sessions/${session.id}`, { title: 'Renamed', model: 'some-model', allowCommands: true });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ title: 'Renamed', model: 'some-model', allowCommands: true });
    expect((await api('PATCH', `/api/agent/sessions/${session.id}`, { allowCommands: 'yes' })).status).toBe(400);
  }, GIT_TIMEOUT);

  it('DELETE removes the worktree, the branch when asked, and the row', async () => {
    const { session } = await createSession();
    const res = await api('DELETE', `/api/agent/sessions/${session.id}?deleteBranch=1`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ branchDeleted: true });
    expect(fs.existsSync(session.worktreePath)).toBe(false);
    expect((await api('GET', `/api/agent/sessions/${session.id}`)).status).toBe(404);
  }, GIT_TIMEOUT);

  it('marks a session left running by a previous process as interrupted on restart', async () => {
    const seeded = createAgentSession({
      id: 'seeded-running',
      title: 'Seeded',
      model: 'auto',
      repoPath: os.tmpdir(),
      worktreePath: os.tmpdir(),
      branch: 'agent/seeded',
      baseCommit: '0'.repeat(40),
      allowCommands: false,
    });
    updateAgentSession(seeded.id, { status: 'running' });

    const restarted = await listen(createApp());
    try {
      const res = await api('GET', `/api/agent/sessions/${seeded.id}`, undefined, { base: restarted.base });
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('interrupted');
    } finally {
      restarted.server.closeAllConnections();
      await new Promise((resolve) => restarted.server.close(resolve));
    }
  });
});

describe('agent turns', () => {
  beforeAll(async () => {
    await api('PUT', '/api/settings/enable-agent', { enabled: true });
  });

  it('asks before running a command, runs it in the worktree once approved, then reports changes', async () => {
    const { repo, session } = await createSession();
    const { bodies, urls, auth, gateway } = stubGateway([runCommandReply, { content: 'Made the file.' }]);
    const events = await openEvents(session.id);
    try {
      const prompt = await api('POST', `/api/agent/sessions/${session.id}/prompt`, { prompt: 'Make a file' });
      expect(prompt.status).toBe(202);

      const ask = await events.waitFor((f) => f.type === 'approval_required');
      expect(ask).toMatchObject({ type: 'approval_required', callId: 'call_1', command: MAKE_FILE, cwd: session.worktreePath, outside: false });
      expect((await api('GET', `/api/agent/sessions/${session.id}`)).body.status).toBe('waiting_approval');

      const busy = await api('POST', `/api/agent/sessions/${session.id}/prompt`, { prompt: 'Another' });
      expect(busy.status).toBe(409);

      const wrong = await api('POST', `/api/agent/sessions/${session.id}/approval`, { callId: 'call_x', approved: true });
      expect(wrong.status).toBe(404);

      const ok = await api('POST', `/api/agent/sessions/${session.id}/approval`, { callId: 'call_1', approved: true });
      expect(ok.status).toBe(200);

      await events.waitForStatusAfter('tool_result', 'idle');
      const types = events.frames.map((f) => (f.type === 'status' ? `status:${f.status}` : f.type));
      const resultAt = events.frames.findIndex((f) => f.type === 'tool_result');
      const changesAt = events.frames.findIndex((f) => f.type === 'changes');
      const idleAt = types.lastIndexOf('status:idle');
      expect(events.frames[resultAt]).toMatchObject({ id: 'call_1', name: 'run_command', ok: true });
      expect(events.frames[changesAt]).toEqual({ type: 'changes', count: 1 });
      expect(resultAt).toBeLessThan(changesAt);
      expect(changesAt).toBeLessThan(idleAt);
      expect(events.frames.find((f) => f.type === 'approval_resolved')).toEqual({ type: 'approval_resolved', callId: 'call_1', approved: true });
      expect(events.frames.some((f) => f.type === 'message' && f.role === 'assistant' && f.content === 'Made the file.')).toBe(true);

      expect(fs.existsSync(path.join(session.worktreePath, 'made.txt'))).toBe(true);
      expect(fs.existsSync(path.join(repo.dir, 'made.txt'))).toBe(false);

      // The model was asked through this server's own gateway with the unified key and the session's model.
      expect(urls).toEqual([gateway, gateway]);
      expect(gateway).toBe(`http://127.0.0.1:${loadConfig().port}/v1/chat/completions`);
      expect(auth).toEqual([`Bearer ${getUnifiedApiKey()}`, `Bearer ${getUnifiedApiKey()}`]);
      expect(bodies[0].model).toBe('auto');

      const saved = (await api('GET', `/api/agent/sessions/${session.id}`)).body;
      expect(saved.status).toBe('idle');
      expect(saved.messages[0]).toMatchObject({ role: 'user', content: 'Make a file' });
      expect(saved.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'Made the file.' });
    } finally {
      events.close();
    }
  }, GIT_TIMEOUT);

  it('does not run a denied command', async () => {
    const { session } = await createSession();
    stubGateway([runCommandReply, { content: 'Understood.' }]);
    const events = await openEvents(session.id);
    try {
      await api('POST', `/api/agent/sessions/${session.id}/prompt`, { prompt: 'Make a file' });
      await events.waitFor((f) => f.type === 'approval_required');
      const res = await api('POST', `/api/agent/sessions/${session.id}/approval`, { callId: 'call_1', approved: false });
      expect(res.status).toBe(200);
      await events.waitForStatusAfter('tool_result', 'idle');
      expect(events.frames.find((f) => f.type === 'tool_result')).toMatchObject({ ok: false });
      expect(fs.existsSync(path.join(session.worktreePath, 'made.txt'))).toBe(false);
    } finally {
      events.close();
    }
  }, GIT_TIMEOUT);

  it('cancel answers an open approval as denied and returns the session to idle', async () => {
    const { session } = await createSession();
    stubGateway([runCommandReply, { content: 'never reached' }]);
    const events = await openEvents(session.id);
    try {
      await api('POST', `/api/agent/sessions/${session.id}/prompt`, { prompt: 'Make a file' });
      await events.waitFor((f) => f.type === 'approval_required');
      const res = await api('POST', `/api/agent/sessions/${session.id}/cancel`);
      expect(res.status).toBe(200);
      expect((await api('GET', `/api/agent/sessions/${session.id}`)).body.status).toBe('idle');
      expect(events.frames.find((f) => f.type === 'approval_resolved')).toEqual({ type: 'approval_resolved', callId: 'call_1', approved: false });
      expect(fs.existsSync(path.join(session.worktreePath, 'made.txt'))).toBe(false);
    } finally {
      events.close();
    }
  }, GIT_TIMEOUT);

  it('cancel and DELETE stop waiting for a turn that will not end, and DELETE refuses while it runs', async () => {
    const { session } = await createSession();
    let release!: (reply: Record<string, unknown>) => void;
    // A gateway call that ignores the abort signal.
    const stuck = new Promise<Record<string, unknown>>((resolve) => { release = resolve; });
    const { bodies } = stubGateway([stuck]);
    const events = await openEvents(session.id);
    const limit = runtimeLimits.cancelWaitMs;
    runtimeLimits.cancelWaitMs = 300;
    try {
      await api('POST', `/api/agent/sessions/${session.id}/prompt`, { prompt: 'Hang' });
      for (let i = 0; i < 100 && bodies.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
      expect(bodies).toHaveLength(1);

      const started = Date.now();
      const cancel = await api('POST', `/api/agent/sessions/${session.id}/cancel`);
      expect(cancel.status).toBe(200);
      expect(Date.now() - started).toBeLessThan(5_000);
      expect((await api('GET', `/api/agent/sessions/${session.id}`)).body.status).toBe('running');
      expect((await api('POST', `/api/agent/sessions/${session.id}/prompt`, { prompt: 'Again' })).status).toBe(409);

      const refused = await api('DELETE', `/api/agent/sessions/${session.id}`);
      expect(refused.status).toBe(409);
      expect(refused.body.error.type).toBe('session_busy');
      expect(fs.existsSync(session.worktreePath)).toBe(true);

      release({ content: 'Late answer.' });
      await events.waitFor((f, i) => {
        const running = events.frames.findIndex((g) => g.type === 'status' && g.status === 'running');
        return running !== -1 && i > running && f.type === 'status' && f.status === 'idle';
      });
      const removed = await api('DELETE', `/api/agent/sessions/${session.id}`);
      expect(removed.status).toBe(200);
      expect(fs.existsSync(session.worktreePath)).toBe(false);
    } finally {
      runtimeLimits.cancelWaitMs = limit;
      events.close();
    }
  }, GIT_TIMEOUT);

  it('runs commands without asking when the session allows them', async () => {
    const { session } = await createSession({});
    await api('PATCH', `/api/agent/sessions/${session.id}`, { allowCommands: true });
    stubGateway([runCommandReply, { content: 'Done.' }]);
    const events = await openEvents(session.id);
    try {
      await api('POST', `/api/agent/sessions/${session.id}/prompt`, { prompt: 'Make a file' });
      await events.waitForStatusAfter('changes', 'idle');
      expect(events.frames.some((f) => f.type === 'approval_required')).toBe(false);
      expect(fs.existsSync(path.join(session.worktreePath, 'made.txt'))).toBe(true);
    } finally {
      events.close();
    }
  }, GIT_TIMEOUT);

  it('ends a failed turn in error with an error frame', async () => {
    const { session } = await createSession();
    stubGateway(['fail']);
    const events = await openEvents(session.id);
    try {
      await api('POST', `/api/agent/sessions/${session.id}/prompt`, { prompt: 'Hello' });
      await events.waitFor((f) => f.type === 'status' && f.status === 'error');
      expect(events.frames.find((f) => f.type === 'error').message).toContain('502');
      expect((await api('GET', `/api/agent/sessions/${session.id}`)).body.status).toBe('error');
    } finally {
      events.close();
    }
  }, GIT_TIMEOUT);
});

describe('agent changes', () => {
  beforeAll(async () => {
    await api('PUT', '/api/settings/enable-agent', { enabled: true });
  });

  it('answers calmly when the worktree folder was deleted, and can still be removed', async () => {
    const { repo, session } = await createSession();
    const id = session.id;
    fs.rmSync(session.worktreePath, { recursive: true, force: true });

    const listed = await api('GET', `/api/agent/sessions/${id}/changes`);
    expect(listed.status).toBe(200);
    expect(listed.body).toEqual({ uncommitted: [], commits: [] });

    const files = await api('GET', `/api/agent/sessions/${id}/files?q=a`);
    expect(files.body).toEqual({ files: [] });

    const opened = await api('GET', `/api/agent/sessions/${id}`);
    expect(opened.body.worktreeMissing).toBe(true);

    const diff = await api('GET', `/api/agent/sessions/${id}/changes/diff?path=a.txt`);
    expect(diff.status).toBe(409);
    expect(diff.body.error.type).toBe('worktree_missing');

    const prompt = await api('POST', `/api/agent/sessions/${id}/prompt`, { prompt: 'hi' });
    expect(prompt.status).toBe(409);
    expect(prompt.body.error.type).toBe('worktree_missing');

    // The whole repository gone too: delete must still succeed.
    fs.rmSync(repo.dir, { recursive: true, force: true });
    const removed = await api('DELETE', `/api/agent/sessions/${id}`);
    expect(removed.status).toBe(200);
  });

  it('lists, diffs, keeps, undoes and commits a session worktree', async () => {
    const { session } = await createSession();
    const id = session.id;
    fs.writeFileSync(path.join(session.worktreePath, 'notes.txt'), 'hello\n');
    fs.writeFileSync(path.join(session.worktreePath, 'scratch.txt'), 'tmp\n');

    const listed = await api('GET', `/api/agent/sessions/${id}/changes`);
    expect(listed.status).toBe(200);
    expect(listed.body.uncommitted.map((c: any) => c.path).sort()).toEqual(['notes.txt', 'scratch.txt']);

    const diff = await api('GET', `/api/agent/sessions/${id}/changes/diff?path=notes.txt`);
    expect(diff.status).toBe(200);
    expect(diff.body.binary).toBe(false);
    expect(diff.body.diff).toContain('+hello');

    const nothing = await api('POST', `/api/agent/sessions/${id}/commit`, { message: 'Add notes' });
    expect(nothing.status).toBe(409);
    expect(nothing.body.error.type).toBe('nothing_kept');

    const escape = await api('POST', `/api/agent/sessions/${id}/changes/keep`, { path: '../outside.txt' });
    expect(escape.status).toBe(400);

    const kept = await api('POST', `/api/agent/sessions/${id}/changes/keep`, { path: 'notes.txt' });
    expect(kept.status).toBe(200);
    expect(kept.body.uncommitted.find((c: any) => c.path === 'notes.txt').kept).toBe(true);

    const undone = await api('POST', `/api/agent/sessions/${id}/changes/undo`, { path: 'scratch.txt' });
    expect(undone.body.uncommitted.map((c: any) => c.path)).toEqual(['notes.txt']);
    expect(fs.existsSync(path.join(session.worktreePath, 'scratch.txt'))).toBe(false);

    stubGateway([{ content: '"Add a notes file with a greeting"\nLonger body text.' }]);
    const draft = await api('POST', `/api/agent/sessions/${id}/commit-draft`);
    expect(draft.status).toBe(200);
    expect(draft.body).toEqual({ message: 'Add a notes file with a greeting' });

    const committed = await api('POST', `/api/agent/sessions/${id}/commit`, { message: 'Add notes' });
    expect(committed.status).toBe(200);
    expect(committed.body.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(committed.body.changes.uncommitted).toEqual([]);
    expect(committed.body.changes.commits.map((c: any) => c.subject)).toEqual(['Add notes']);

    fs.writeFileSync(path.join(session.worktreePath, 'README.md'), 'changed\n');
    const all = await api('POST', `/api/agent/sessions/${id}/changes/undo-all`);
    expect(all.status).toBe(200);
    expect(all.body.uncommitted).toEqual([]);
  }, GIT_TIMEOUT);

  it('refuses to commit kept changes that contain a secret unless told to', async () => {
    const { session } = await createSession();
    const id = session.id;
    fs.writeFileSync(path.join(session.worktreePath, 'config.js'), "export const key = 'AKIAABCDEFGHIJKLMNOP'\n");
    await api('POST', `/api/agent/sessions/${id}/changes/keep`, { path: 'config.js' });

    const refused = await api('POST', `/api/agent/sessions/${id}/commit`, { message: 'Add config' });
    expect(refused.status).toBe(409);
    expect(refused.body.error.type).toBe('secrets_found');
    expect(refused.body.error.findings).toEqual([{ file: 'config.js', line: 1, kind: 'AWS access key' }]);
    expect(refused.body.error.message).toContain('config.js:1');

    const forced = await api('POST', `/api/agent/sessions/${id}/commit`, { message: 'Add config', allowSecrets: true });
    expect(forced.status).toBe(200);
  }, GIT_TIMEOUT);

  it('shows the files and diff of a commit on the session branch, and nothing else', async () => {
    const { session } = await createSession();
    const id = session.id;
    fs.writeFileSync(path.join(session.worktreePath, 'notes.txt'), 'hello\nworld\n');
    fs.writeFileSync(path.join(session.worktreePath, 'README.md'), 'rewritten\n');
    await api('POST', `/api/agent/sessions/${id}/changes/keep`, { path: 'notes.txt' });
    await api('POST', `/api/agent/sessions/${id}/changes/keep`, { path: 'README.md' });
    const committed = await api('POST', `/api/agent/sessions/${id}/commit`, { message: 'Add notes' });
    expect(committed.status).toBe(200);
    const sha: string = committed.body.sha;

    for (const ref of [sha, sha.slice(0, 7)]) {
      const shown = await api('GET', `/api/agent/sessions/${id}/commits/${ref}`);
      expect(shown.status).toBe(200);
      expect([...shown.body.files].sort((a: any, b: any) => (a.path < b.path ? -1 : 1))).toEqual([
        { path: 'README.md', additions: 1, deletions: 1 },
        { path: 'notes.txt', additions: 2, deletions: 0 },
      ]);
      expect(shown.body.diff).toContain('diff --git a/notes.txt b/notes.txt');
      expect(shown.body.diff).toContain('+world');
      expect(shown.body.diff).toContain('-# temp repo');
      // The diff only: no commit header.
      expect(shown.body.diff).not.toContain('Add notes');
    }

    // The commit the session started from is not one of its own.
    const base = await api('GET', `/api/agent/sessions/${id}/commits/${session.baseCommit}`);
    expect(base.status).toBe(404);
    expect(base.body.error.type).toBe('not_found_error');

    // A commit that is not on this branch, nor any ancestor of the base.
    const other = await createSession();
    fs.writeFileSync(path.join(other.session.worktreePath, 'other.txt'), 'x\n');
    await api('POST', `/api/agent/sessions/${other.session.id}/changes/keep`, { path: 'other.txt' });
    const elsewhere = await api('POST', `/api/agent/sessions/${other.session.id}/commit`, { message: 'Other' });
    expect((await api('GET', `/api/agent/sessions/${id}/commits/${elsewhere.body.sha}`)).status).toBe(404);
    expect((await api('GET', `/api/agent/sessions/${id}/commits/${'f'.repeat(40)}`)).status).toBe(404);

    for (const bad of ['HEAD', 'abc', 'HEAD~1', `${sha.slice(0, 7)}..HEAD`]) {
      const res = await api('GET', `/api/agent/sessions/${id}/commits/${encodeURIComponent(bad)}`);
      expect(res.status, bad).toBe(400);
    }
  }, GIT_TIMEOUT);

  it('falls back to a fixed commit message when the gateway fails', async () => {
    const { session } = await createSession();
    stubGateway(['fail']);
    const draft = await api('POST', `/api/agent/sessions/${session.id}/commit-draft`);
    expect(draft.status).toBe(200);
    expect(draft.body).toEqual({ message: 'Agent changes' });
  }, GIT_TIMEOUT);
});

describe('chat-only sessions and attach-repo', () => {
  beforeAll(async () => {
    await api('PUT', '/api/settings/enable-agent', { enabled: true });
  });

  it('runs a tool-free chat turn, then attaches a git repo while preserving history', async () => {
    const id = legacyChat('Design idea').id;

    expect((await api('GET', `/api/agent/sessions/${id}/changes`)).body).toEqual({ uncommitted: [], commits: [] });
    const diffErr = await api('GET', `/api/agent/sessions/${id}/changes/diff?path=README.md`);
    expect(diffErr.status).toBe(409);
    expect(diffErr.body.error.type).toBe('no_worktree');

    const { bodies } = stubGateway([{ content: 'Let us plan the refactor first.' }]);
    const events = await openEvents(id);
    try {
      const prompt = await api('POST', `/api/agent/sessions/${id}/prompt`, { prompt: 'How should we split this?' });
      expect(prompt.status).toBe(202);
      await events.waitForStatusAfter('message', 'idle');
    } finally {
      events.close();
    }

    expect(bodies).toHaveLength(1);
    // A chat session has the plan, memory, question and web tools, but no file or shell tools.
    const chatTools = (bodies[0].tools as Array<{ function: { name: string } }>).map((t) => t.function.name);
    expect(chatTools).toContain('update_todos');
    expect(chatTools).not.toContain('run_command');
    expect(chatTools).not.toContain('read_file');

    const repo = newRepo();
    const attached = await api('POST', `/api/agent/sessions/${id}/attach-repo`, { repoPath: repo.dir });
    expect(attached.status).toBe(200);
    expect(attached.body.branch).toBe('agent/design-idea');
    expect(fs.existsSync(attached.body.worktreePath)).toBe(true);

    const again = await api('POST', `/api/agent/sessions/${id}/attach-repo`, { repoPath: repo.dir });
    expect(again.status).toBe(409);
    expect(again.body.error.type).toBe('already_attached');

    const detail = await api('GET', `/api/agent/sessions/${id}`);
    expect(detail.body.messages.map((m: any) => m.content)).toEqual([
      'How should we split this?',
      'Let us plan the refactor first.',
    ]);

    const nextGateway = stubGateway([{ content: 'Now editing in the worktree.' }]);
    const events2 = await openEvents(id);
    try {
      await api('POST', `/api/agent/sessions/${id}/prompt`, { prompt: 'Now inspect README.md' });
      await events2.waitForStatusAfter('message', 'idle');
    } finally {
      events2.close();
    }
    expect(nextGateway.bodies[0].tools.map((t: any) => t.function.name)).toContain('run_command');
    expect(nextGateway.bodies[0].tools.map((t: any) => t.function.name)).toContain('spawn_subagent');
    expect(nextGateway.bodies[0].messages.some((m: any) => m.content === 'How should we split this?')).toBe(true);
  }, GIT_TIMEOUT);
});

describe('agent projects and routed model attribution', () => {
  it('manages projects, moves chats into projects, attaches using project repo, and deletes safely', async () => {
    const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), 'freellm-not-git-'));
    try {
      const folderProj = await api('POST', '/api/agent/projects', { name: 'Folder', repoPath: nonGit });
      expect(folderProj.status).toBe(200);
      expect(fs.realpathSync.native(folderProj.body.repoPath)).toBe(fs.realpathSync.native(nonGit));
      await api('DELETE', `/api/agent/projects/${folderProj.body.id}`);
      const badProj = await api('POST', '/api/agent/projects', { name: 'Bad', repoPath: path.join(nonGit, 'missing') });
      expect(badProj.status).toBe(400);
      expect(badProj.body.error.type).toBe('folder_not_found');
    } finally {
      fs.rmSync(nonGit, { recursive: true, force: true });
    }

    const repo = newRepo();
    const createdProj = await api('POST', '/api/agent/projects', { name: 'Backend Core', repoPath: repo.dir });
    expect(createdProj.status).toBe(200);
    expect(createdProj.body.name).toBe('Backend Core');
    expect(createdProj.body.repoPath).toBe(fs.realpathSync(repo.dir));

    const listProj = await api('GET', '/api/agent/projects');
    expect(listProj.status).toBe(200);
    expect(listProj.body.some((p: any) => p.id === createdProj.body.id)).toBe(true);

    const renamedProj = await api('PATCH', `/api/agent/projects/${createdProj.body.id}`, { name: 'API Core' });
    expect(renamedProj.status).toBe(200);
    expect(renamedProj.body.name).toBe('API Core');

    // Create independent chat, move into project, then attach repo inheriting project's repoPath
    const chat = { body: legacyChat('Independent') };
    expect(chat.body.projectId).toBe('');

    const moved = await api('PATCH', `/api/agent/sessions/${chat.body.id}`, {
      title: 'Moved Idea',
      projectId: createdProj.body.id,
    });
    expect(moved.status).toBe(200);
    expect(moved.body.projectId).toBe(createdProj.body.id);

    const missingProj = await api('PATCH', `/api/agent/sessions/${chat.body.id}`, { projectId: 'missing-proj' });
    expect(missingProj.status).toBe(404);

    // Run a chat turn returning SSE with X-Routed-Via & reasoning, verify persisted attribution
    const encoder = new TextEncoder();
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(base)) return realFetch(input, init);
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(
            encoder.encode(
              'data: {"choices":[{"delta":{"reasoning_content":"Thinking first.","content":"Routed answer."}}]}\n\n',
            ),
          );
          c.enqueue(encoder.encode('data: [DONE]\n\n'));
          c.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream', 'X-Routed-Via': 'cerebras/llama-3.3-70b' },
      });
    }) as typeof fetch;

    const events = await openEvents(chat.body.id);
    try {
      const prompt = await api('POST', `/api/agent/sessions/${chat.body.id}/prompt`, { prompt: 'Say hi' });
      expect(prompt.status).toBe(202);
      await events.waitForStatusAfter('message', 'idle');
      const frames = (events as any).frames as Array<{ type: string; model?: string; reasoning?: string }>;
      const msgFrame = frames?.find((f) => f.type === 'message' && f.model);
      if (msgFrame) expect(msgFrame.model).toBe('cerebras/llama-3.3-70b');
    } finally {
      events.close();
    }

    const detail = await api('GET', `/api/agent/sessions/${chat.body.id}`);
    const lastAssistant = [...detail.body.messages].reverse().find((m: any) => m.role === 'assistant');
    expect(lastAssistant?.model).toBe('cerebras/llama-3.3-70b');
    expect(lastAssistant?.reasoning).toBe('Thinking first.');

    // Attach repo without body.repoPath — inherits project's repoPath
    const attached = await api('POST', `/api/agent/sessions/${chat.body.id}/attach-repo`, {});
    expect(attached.status).toBe(200);
    expect(attached.body.repoPath).toBe(fs.realpathSync(repo.dir));

    // Delete project: session stays intact with projectId reset to ''
    const delProj = await api('DELETE', `/api/agent/projects/${createdProj.body.id}`);
    expect(delProj.status).toBe(200);
    expect(delProj.body).toEqual({ deleted: true });

    const afterDel = await api('GET', `/api/agent/sessions/${chat.body.id}`);
    expect(afterDel.status).toBe(200);
    expect(afterDel.body.projectId).toBe('');
  }, GIT_TIMEOUT);
});

describe('agent harness routes', () => {
  beforeAll(async () => {
    await api('PUT', '/api/settings/enable-agent', { enabled: true });
  });

  it('"Always allow" saves a rule, so the same command runs without asking next time', async () => {
    const { session } = await createSession();
    const echo = (id: string) => ({
      content: '',
      tool_calls: [{ id, type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'node --eval "1"' }) } }],
    });
    stubGateway([echo('call_a'), { content: 'first' }, echo('call_b'), { content: 'second' }]);
    const events = await openEvents(session.id);
    try {
      await api('POST', `/api/agent/sessions/${session.id}/prompt`, { prompt: 'run it' });
      const ask = await events.waitFor((f) => f.type === 'approval_required');
      expect(ask).toMatchObject({ prefix: 'node', canAlwaysAllow: true, outside: false });
      expect((await api('POST', `/api/agent/sessions/${session.id}/approval`, { callId: 'call_a', approved: true, always: true })).status).toBe(200);
      await events.waitForStatusAfter('approval_resolved', 'idle');

      expect((await api('GET', `/api/agent/sessions/${session.id}/rules`)).body.rules).toEqual(['node']);

      const before = events.frames.filter((f) => f.type === 'approval_required').length;
      await api('POST', `/api/agent/sessions/${session.id}/prompt`, { prompt: 'run it again' });
      await events.waitFor((f) => f.type === 'tool_result' && f.id === 'call_b');
      expect(events.frames.filter((f) => f.type === 'approval_required').length).toBe(before);

      expect((await api('DELETE', `/api/agent/sessions/${session.id}/rules?prefix=node`)).body.rules).toEqual([]);
    } finally {
      events.close();
    }
  }, GIT_TIMEOUT);

  it('asks before a command outside the worktree even when commands run without asking', async () => {
    const { session } = await createSession();
    await api('PATCH', `/api/agent/sessions/${session.id}`, { allowCommands: true });
    const outsideDir = os.tmpdir();
    stubGateway([
      { content: '', tool_calls: [{ id: 'call_o', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'node --eval "1"', cwd: outsideDir }) } }] },
      { content: 'ok' },
    ]);
    const events = await openEvents(session.id);
    try {
      await api('POST', `/api/agent/sessions/${session.id}/prompt`, { prompt: 'run outside' });
      const ask = await events.waitFor((f) => f.type === 'approval_required');
      expect(ask).toMatchObject({ outside: true, canAlwaysAllow: false, cwd: path.resolve(outsideDir) });
      await api('POST', `/api/agent/sessions/${session.id}/approval`, { callId: 'call_o', approved: false });
      await events.waitForStatusAfter('approval_resolved', 'idle');
    } finally {
      events.close();
    }
  }, GIT_TIMEOUT);

  it('waits for the answer to ask_user and feeds it back to the model', async () => {
    const { session } = await createSession();
    const { bodies } = stubGateway([
      { content: '', tool_calls: [{ id: 'q1', type: 'function', function: { name: 'ask_user', arguments: JSON.stringify({ question: 'Tabs or spaces?', options: ['Tabs', 'Spaces'] }) } }] },
      { content: 'Using tabs.' },
    ]);
    const events = await openEvents(session.id);
    try {
      await api('POST', `/api/agent/sessions/${session.id}/prompt`, { prompt: 'format it' });
      const q = await events.waitFor((f) => f.type === 'question');
      expect(q).toMatchObject({ question: 'Tabs or spaces?', options: ['Tabs', 'Spaces'] });
      expect((await api('GET', `/api/agent/sessions/${session.id}`)).body.status).toBe('waiting_answer');
      expect((await api('POST', `/api/agent/sessions/${session.id}/answer`, { questionId: 'nope', answer: 'x' })).status).toBe(404);
      await api('POST', `/api/agent/sessions/${session.id}/answer`, { questionId: q.questionId, answer: 'Tabs' });
      await events.waitForStatusAfter('question_resolved', 'idle');
      const toolMsg = bodies[1].messages.find((m: any) => m.role === 'tool');
      expect(toolMsg.content).toBe('The user answered: Tabs');
    } finally {
      events.close();
    }
  }, GIT_TIMEOUT);

  it('keeps the plan on the session and sends it as it changes', async () => {
    const { session } = await createSession();
    stubGateway([
      { content: '', tool_calls: [{ id: 't1', type: 'function', function: { name: 'update_todos', arguments: JSON.stringify({ todos: [{ text: 'Read', status: 'done' }, { text: 'Write', status: 'in_progress' }] }) } }] },
      { content: 'planned' },
    ]);
    const events = await openEvents(session.id);
    try {
      await api('POST', `/api/agent/sessions/${session.id}/prompt`, { prompt: 'plan' });
      const frame = await events.waitFor((f) => f.type === 'todos');
      expect(frame.todos.map((t: any) => t.status)).toEqual(['done', 'in_progress']);
      await events.waitForStatusAfter('todos', 'idle');
    } finally {
      events.close();
    }
    const saved = (await api('GET', `/api/agent/sessions/${session.id}`)).body;
    expect(saved.todos).toHaveLength(2);
    expect(saved.usage.calls).toBe(2);

    // /clear starts the model's view fresh and drops the plan; the history stays.
    const cleared = await api('POST', `/api/agent/sessions/${session.id}/clear`);
    expect(cleared.body.todos).toEqual([]);
    expect(cleared.body.contextStart).toBe((await api('GET', `/api/agent/sessions/${session.id}`)).body.messages.length);
  }, GIT_TIMEOUT);

  it('compacts on request and reports when there is nothing to fold', async () => {
    const { session } = await createSession();
    const empty = await api('POST', `/api/agent/sessions/${session.id}/compact`, {});
    expect(empty.body.compacted).toBe(false);

    const turns = [];
    for (let i = 0; i < 6; i++) {
      turns.push({ role: 'user', content: `request ${i}` }, { role: 'assistant', content: `answer ${i}` });
    }
    updateAgentSession(session.id, { messages: turns as any });
    stubGateway([{ content: '## Goal\nA digest long enough to be accepted by the harness.' }]);
    const done = await api('POST', `/api/agent/sessions/${session.id}/compact`, { focus: 'requests' });
    expect(done.body.compacted).toBe(true);
    expect(done.body.digest).toContain('A digest long enough');
    const saved = (await api('GET', `/api/agent/sessions/${session.id}`)).body;
    expect(saved.contextStart).toBeGreaterThan(0);
    expect(saved.compactions).toBe(1);
    expect(saved.messages).toHaveLength(12);
  }, GIT_TIMEOUT);

  it('stores, lists and deletes memories per project scope', async () => {
    const { session } = await createSession();
    expect((await api('POST', `/api/agent/sessions/${session.id}/memories`, { key: 'Bad Key', text: 'x' })).status).toBe(400);
    await api('POST', `/api/agent/sessions/${session.id}/memories`, { key: 'test-command', text: 'npm test -w server' });
    await api('POST', `/api/agent/sessions/${session.id}/memories`, { key: 'style', text: 'Prefer tabs', global: true });
    const listed = (await api('GET', `/api/agent/sessions/${session.id}/memories`)).body;
    expect(listed.map((m: any) => [m.key, m.global, m.source]).sort()).toEqual([['style', true, 'user'], ['test-command', false, 'user']]);

    // Another repo's session sees the global note but not this repo's.
    const { session: other } = await createSession();
    const otherList = (await api('GET', `/api/agent/sessions/${other.id}/memories`)).body;
    expect(otherList.map((m: any) => m.key)).toEqual(['style']);

    expect((await api('DELETE', `/api/agent/sessions/${session.id}/memories/test-command`)).status).toBe(200);
    expect((await api('DELETE', `/api/agent/sessions/${session.id}/memories/test-command`)).status).toBe(404);
    await api('DELETE', `/api/agent/sessions/${session.id}/memories/style`);
  }, GIT_TIMEOUT);

  it('finds files for @ mentions and inlines a mentioned file into the prompt', async () => {
    const { session } = await createSession();
    fs.writeFileSync(path.join(session.worktreePath, 'notes-helper.ts'), 'export const marker = 42;\n');
    const found = await api('GET', `/api/agent/sessions/${session.id}/files?q=notes`);
    expect(found.body.files[0]).toBe('notes-helper.ts');

    const { bodies } = stubGateway([{ content: 'Read it.' }]);
    const events = await openEvents(session.id);
    try {
      await api('POST', `/api/agent/sessions/${session.id}/prompt`, { prompt: 'Explain @notes-helper.ts please' });
      await events.waitForStatusAfter('message', 'idle');
    } finally {
      events.close();
    }
    const last = bodies[0].messages.at(-1);
    expect(last.content).toContain('Explain @notes-helper.ts please');
    expect(last.content).toContain('[Attached files]');
    expect(last.content).toContain('export const marker = 42;');
  }, GIT_TIMEOUT);
});

describe('dependency notice', () => {
  it('flags only a Node project that declares dependencies and has none installed', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freellm-deps-'));
    try {
      expect(dependenciesMissing(dir)).toBe(false);
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
      expect(dependenciesMissing(dir)).toBe(false);
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ devDependencies: { vitest: '^3.0.0' } }));
      expect(dependenciesMissing(dir)).toBe(true);
      fs.mkdirSync(path.join(dir, 'node_modules'));
      expect(dependenciesMissing(dir)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Claude Code style session features', () => {
  it('plan mode refuses changes until it is turned off', async () => {
    const { session } = await createSession();
    expect(session.planMode).toBe(false);
    const on = await api('PATCH', `/api/agent/sessions/${session.id}`, { planMode: true });
    expect(on.status).toBe(200);
    expect(on.body.planMode).toBe(true);

    const guards = parseGuardrails(undefined);
    const call = (name: string, args: Record<string, unknown>) => ({ id: 'c', name, arguments: args });
    expect(guardrailReason(session, guards, call('write_file', { path: 'a.txt', content: '' }))).toMatch(/plan mode is on/);
    expect(guardrailReason(session, guards, call('run_command', { command: 'npm test' }))).toMatch(/plan mode is on/);
    expect(guardrailReason(session, guards, call('read_file', { path: 'a.txt' }))).toBeNull();

    const off = await api('PATCH', `/api/agent/sessions/${session.id}`, { planMode: false });
    expect(off.body.planMode).toBe(false);
    expect(guardrailReason(session, guards, call('write_file', { path: 'a.txt', content: '' }))).toBeNull();
  }, GIT_TIMEOUT);

  it('rewinds to before one of the user\'s messages and hands back its text', async () => {
    const { session } = await createSession();
    updateAgentSession(session.id, {
      messages: [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: '[Harness check] `npm test` failed' },
        { role: 'user', content: 'second\n\n[Attached files]\n--- a.txt ---\nx' },
        { role: 'assistant', content: 'done' },
      ],
      contextStart: 4,
      digest: 'summary',
    });
    expect((await api('POST', `/api/agent/sessions/${session.id}/rewind`, { ordinal: 2 })).status).toBe(400);
    const res = await api('POST', `/api/agent/sessions/${session.id}/rewind`, { ordinal: 1 });
    expect(res.status).toBe(200);
    expect(res.body.prompt).toBe('second');
    expect(res.body.session.messages.map((m: any) => m.content)).toEqual(['first', 'ok', '[Harness check] `npm test` failed']);
    expect(res.body.session.contextStart).toBe(0);
  }, GIT_TIMEOUT);

  it('sends pasted images to the model and rewinds files to the checkpoint before a prompt', async () => {
    const { session } = await createSession();
    const wt = session.worktreePath;
    fs.writeFileSync(path.join(wt, 'kept.txt'), 'mine, from before\n');
    fs.writeFileSync(path.join(wt, 'plan.md'), 'v1\n');
    const write = (file: string, content: string, id: string) => ({
      content: '',
      tool_calls: [{ id, type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: file, content }) } }],
    });
    const { bodies } = stubGateway([write('plan.md', 'v2\n', 'w1'), write('new.txt', 'made by the agent\n', 'w2'), { content: 'Done.' }]);
    const events = await openEvents(session.id);
    try {
      const png = 'data:image/png;base64,iVBORw0KGgo=';
      expect((await api('POST', `/api/agent/sessions/${session.id}/prompt`, { prompt: 'Match the mockup', images: ['data:text/html;base64,AA=='] })).status).toBe(400);
      expect((await api('POST', `/api/agent/sessions/${session.id}/prompt`, { prompt: 'Match the mockup', images: [png] })).status).toBe(202);
      await events.waitForStatusAfter('tool_result', 'idle');
      const user = bodies[0].messages.find((m: any) => m.role === 'user' && Array.isArray(m.content));
      expect(user.content).toEqual([{ type: 'text', text: 'Match the mockup' }, { type: 'image_url', image_url: { url: png } }]);
      expect(fs.readFileSync(path.join(wt, 'plan.md'), 'utf8')).toBe('v2\n');
      expect(fs.existsSync(path.join(wt, 'new.txt'))).toBe(true);

      const res = await api('POST', `/api/agent/sessions/${session.id}/rewind`, { ordinal: 0, files: true });
      expect(res.status).toBe(200);
      expect(res.body.images).toEqual([png]);
      expect(res.body.files.restored).toEqual(['plan.md']);
      expect(res.body.files.removed).toEqual(['new.txt']);
      expect(fs.readFileSync(path.join(wt, 'plan.md'), 'utf8')).toBe('v1\n');
      expect(fs.existsSync(path.join(wt, 'new.txt'))).toBe(false);
      // Files from before the prompt stay, and nothing was staged along the way.
      expect(fs.readFileSync(path.join(wt, 'kept.txt'), 'utf8')).toBe('mine, from before\n');
      expect((await git(wt, ['diff', '--cached', '--name-only'])).stdout.trim()).toBe('');
      // Without a checkpoint there is nothing to restore.
      updateAgentSession(session.id, { messages: [{ role: 'user', content: 'old' }] });
      expect((await api('POST', `/api/agent/sessions/${session.id}/rewind`, { ordinal: 0, files: true })).status).toBe(409);
    } finally {
      events.close();
    }
  }, GIT_TIMEOUT);

  it('lists project commands from the Claude Code and Antigravity folders', async () => {
    const { session } = await createSession();
    const wt = session.worktreePath;
    fs.mkdirSync(path.join(wt, '.claude', 'commands'), { recursive: true });
    fs.mkdirSync(path.join(wt, '.agent', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(wt, '.claude', 'commands', 'fix-issue.md'), '---\ndescription: Fix a GitHub issue\n---\nFix issue $ARGUMENTS and add a test.\n');
    fs.writeFileSync(path.join(wt, '.agent', 'workflows', 'release.md'), '# Cut a release\nBump the version and update the changelog.\n');
    fs.writeFileSync(path.join(wt, '.agent', 'workflows', 'Bad Name.md'), 'ignored');
    const res = await api('GET', `/api/agent/sessions/${session.id}/commands`);
    expect(res.body.commands.map((c: any) => [c.name, c.description, c.source])).toEqual([
      ['fix-issue', 'Fix a GitHub issue', '.claude/commands/fix-issue.md'],
      ['release', 'Cut a release', '.agent/workflows/release.md'],
    ]);
    expect(expandCommand(res.body.commands[0].body, '#42')).toBe('Fix issue #42 and add a test.');
    expect(expandCommand(res.body.commands[1].body, 'v2')).toContain('changelog.\n\nv2');
  }, GIT_TIMEOUT);

  it('reads CLAUDE.md and GEMINI.md next to AGENTS.md', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freellm-instr-'));
    try {
      expect(readInstructions(dir)).toBe('');
      fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'Use pnpm.');
      expect(readInstructions(dir)).toBe('## From CLAUDE.md\nUse pnpm.');
      fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'Run tests first.');
      fs.writeFileSync(path.join(dir, 'GEMINI.md'), 'Be brief.');
      expect(readInstructions(dir)).toBe('Run tests first.\n\n## From CLAUDE.md\nUse pnpm.\n\n## From GEMINI.md\nBe brief.');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('agent guardrails', () => {
  beforeAll(async () => {
    await api('PUT', '/api/settings/enable-agent', { enabled: true });
  });

  it('reads defaults, saves cleaned settings per project, and reports the built-ins', async () => {
    const { session } = await createSession();
    const id = session.id;

    const initial = await api('GET', `/api/agent/sessions/${id}/guardrails`);
    expect(initial.status).toBe(200);
    expect(initial.body.settings).toMatchObject({ protectedPaths: [], checkedFinish: true, turnTokenBudget: 1_000_000 });
    expect(initial.body.builtInProtectedPaths).toContain('.env');
    expect(initial.body.builtInBlocked).toContainEqual({ label: 'git push', reason: 'it publishes commits to a remote' });

    const saved = await api('PUT', `/api/agent/sessions/${id}/guardrails`, {
      protectedPaths: [' test/ ', 'test/', ''],
      blockedCommands: ['docker'],
      verifyCommand: 'npm test',
      checkedFinish: false,
      turnTokenBudget: 50_000,
    });
    expect(saved.status).toBe(200);
    expect(saved.body.settings).toEqual({
      protectedPaths: ['test/'],
      blockedCommands: ['docker'],
      verifyCommand: 'npm test',
      checkedFinish: false,
      turnTokenBudget: 50_000,
    });
    expect(saved.body.effectiveVerifyCommand).toBe('npm test');

    const bad = await api('PUT', `/api/agent/sessions/${id}/guardrails`, { protectedPaths: 'test/' });
    expect(bad.status).toBe(400);
  }, GIT_TIMEOUT);

  it('refuses protected writes and blocked commands for the session', async () => {
    const { session } = await createSession();
    const record = { ...session, worktreePath: session.worktreePath } as any;
    const guards = parseGuardrails(JSON.stringify({ protectedPaths: ['test/'], blockedCommands: ['docker'] }));
    const call = (name: string, args: Record<string, unknown>) => ({ id: 'c', name, arguments: args });

    expect(guardrailReason(record, guards, call('write_file', { path: 'test/a.test.js', content: '' }))).toMatch(/protected/);
    expect(guardrailReason(record, guards, call('edit_file', { path: path.join(session.worktreePath, '.env') }))).toMatch(/protected/);
    expect(guardrailReason(record, guards, call('write_file', { path: 'src/a.js', content: '' }))).toBeNull();
    expect(guardrailReason(record, guards, call('run_command', { command: 'git push' }))).toMatch(/remote/);
    expect(guardrailReason(record, guards, call('run_command', { command: 'docker ps' }))).toMatch(/docker/);
    expect(guardrailReason(record, guards, call('run_command', { command: 'npm test' }))).toBeNull();
  }, GIT_TIMEOUT);

  it('lets an "always allow everywhere" rule cover every repository', async () => {
    const { session } = await createSession();
    const record = { ...session, allowCommands: false } as any;
    const call = { id: 'c', name: 'run_command', arguments: { command: 'cargo check --all' } };
    expect(commandNeedsApproval(record, call)).toBe(true);
    addAgentCommandRule('global', 'cargo check');
    expect(commandNeedsApproval(record, call)).toBe(false);
  }, GIT_TIMEOUT);
});
