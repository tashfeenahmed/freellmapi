// Background commands: dev servers, watchers and long builds the agent starts
// and checks on later. Each job belongs to one session, keeps the tail of its
// output, and dies with the session's cancel, after a long idle spell, or when
// the server shuts down.

import { EventEmitter } from 'node:events';
import { execFile, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { ShellInfo } from './shell.js';
import { spawnInShell } from './shell.js';
import { buildCommandEnv } from './command-env.js';

export const MAX_JOBS_PER_SESSION = 4;
const MAX_BUFFER_CHARS = 1_000_000;
export const JOB_IDLE_MS = 30 * 60_000;

export interface JobInfo {
  id: string;
  sessionId: string;
  command: string;
  cwd: string;
  shell: string;
  startedAt: number;
  running: boolean;
  exitCode: number | null;
}

interface Job extends JobInfo {
  child: ChildProcess;
  buffer: string;
  /** Characters dropped from the front of `buffer` so far. */
  dropped: number;
  /** Absolute output offset the agent has read up to. */
  readOffset: number;
  lastTouched: number;
}

export interface JobEvents {
  output: [{ sessionId: string; jobId: string; text: string }];
  exit: [{ sessionId: string; jobId: string; exitCode: number | null }];
  start: [JobInfo];
}

export const jobEvents = new EventEmitter<JobEvents>();
const jobs = new Map<string, Job>();

function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

function info(job: Job): JobInfo {
  const { id, sessionId, command, cwd, shell, startedAt, running, exitCode } = job;
  return { id, sessionId, command, cwd, shell, startedAt, running, exitCode };
}

export function listJobs(sessionId: string): JobInfo[] {
  return [...jobs.values()].filter((j) => j.sessionId === sessionId).map(info);
}

export function startJob(opts: { sessionId: string; command: string; cwd: string; shell: ShellInfo }): JobInfo | { error: string } {
  const running = [...jobs.values()].filter((j) => j.sessionId === opts.sessionId && j.running);
  if (running.length >= MAX_JOBS_PER_SESSION) {
    return { error: `At most ${MAX_JOBS_PER_SESSION} background commands can run at once. Stop one with stop_command first.` };
  }
  const child = spawnInShell(opts.shell, opts.command, {
    cwd: opts.cwd,
    env: buildCommandEnv(process.env),
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
  const job: Job = {
    id: `job_${randomUUID().slice(0, 8)}`,
    sessionId: opts.sessionId,
    command: opts.command,
    cwd: opts.cwd,
    shell: opts.shell.name,
    startedAt: Date.now(),
    running: true,
    exitCode: null,
    child,
    buffer: '',
    dropped: 0,
    readOffset: 0,
    lastTouched: Date.now(),
  };
  jobs.set(job.id, job);
  const onData = (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    job.buffer += text;
    if (job.buffer.length > MAX_BUFFER_CHARS) {
      const cut = job.buffer.length - MAX_BUFFER_CHARS;
      job.buffer = job.buffer.slice(cut);
      job.dropped += cut;
    }
    jobEvents.emit('output', { sessionId: job.sessionId, jobId: job.id, text });
  };
  child.stdout?.on('data', onData);
  child.stderr?.on('data', onData);
  const finish = (code: number | null) => {
    if (!job.running) return;
    job.running = false;
    job.exitCode = code;
    jobEvents.emit('exit', { sessionId: job.sessionId, jobId: job.id, exitCode: code });
  };
  child.on('error', (err) => {
    onData(Buffer.from(`\n[failed to start: ${err.message}]\n`));
    finish(null);
  });
  child.on('close', (code) => finish(code));
  const result = info(job);
  jobEvents.emit('start', result);
  return result;
}

/** Output since the agent last read (or since `since`), capped to the newest `maxChars`. */
export function readJob(sessionId: string, jobId: string, maxChars = 8_000): string | { error: string } {
  const job = jobs.get(jobId);
  if (!job || job.sessionId !== sessionId) return { error: `No background command with id ${jobId}.` };
  job.lastTouched = Date.now();
  const start = Math.max(job.readOffset - job.dropped, 0);
  let fresh = job.buffer.slice(start);
  job.readOffset = job.dropped + job.buffer.length;
  let note = '';
  if (fresh.length > maxChars) {
    note = `[${fresh.length - maxChars} earlier characters skipped]\n`;
    fresh = fresh.slice(-maxChars);
  }
  const status = job.running ? 'still running' : `exited with code ${job.exitCode ?? 'unknown'}`;
  return `[${job.id}: ${job.command} — ${status}]\n${note}${fresh || '(no new output)'}`;
}

export function stopJob(sessionId: string, jobId: string): boolean {
  const job = jobs.get(jobId);
  if (!job || job.sessionId !== sessionId) return false;
  killTree(job.child);
  jobs.delete(jobId);
  if (job.running) {
    job.running = false;
    jobEvents.emit('exit', { sessionId, jobId, exitCode: null });
  }
  return true;
}

export function stopSessionJobs(sessionId: string): void {
  for (const job of [...jobs.values()]) if (job.sessionId === sessionId) stopJob(sessionId, job.id);
}

export function stopAllJobs(): void {
  for (const job of [...jobs.values()]) stopJob(job.sessionId, job.id);
}

const reaper = setInterval(() => {
  const now = Date.now();
  for (const job of [...jobs.values()]) {
    if (now - job.lastTouched > JOB_IDLE_MS) stopJob(job.sessionId, job.id);
  }
}, 60_000);
reaper.unref();

process.once('exit', stopAllJobs);
