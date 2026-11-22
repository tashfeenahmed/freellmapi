import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initDb } from '../../db/index.js';
import {
  createAgentSession,
  deleteAgentSession,
  getAgentSession,
  listAgentSessions,
  markInterruptedSessions,
  updateAgentSession,
} from '../../db/agent-store.js';

const base = {
  id: 's1',
  title: 'Fix the bug',
  model: 'auto',
  repoPath: '/repo',
  worktreePath: '/repo/.wt/s1',
  branch: 'agent/s1',
  baseCommit: 'abc123',
  allowCommands: true,
};

describe('agent-store', () => {
  beforeEach(() => {
    initDb(':memory:');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('round-trips every field through create/get', () => {
    const created = createAgentSession(base);
    expect(created.status).toBe('idle');
    expect(created.messages).toEqual([]);
    expect(created.createdAt).toBe(created.updatedAt);
    const got = getAgentSession('s1');
    expect(got).toEqual(created);
    expect(got).toMatchObject(base);
  });

  it('returns undefined for unknown ids and false on delete', () => {
    expect(getAgentSession('nope')).toBeUndefined();
    expect(deleteAgentSession('nope')).toBe(false);
  });

  it('updates fields, persists messages and strictly bumps updatedAt', () => {
    const created = createAgentSession(base);
    const messages = [{ role: 'user', content: 'hi' }] as never;
    const updated = updateAgentSession('s1', { title: 'New', status: 'running', model: 'm', allowCommands: false, messages });
    expect(updated.updatedAt).toBeGreaterThan(created.updatedAt);
    expect(updated).toMatchObject({ title: 'New', status: 'running', model: 'm', allowCommands: false, messages });
    expect(getAgentSession('s1')).toEqual(updated);
    expect(() => updateAgentSession('missing', { title: 'x' })).toThrow('Agent session not found: missing');
  });

  it('lists newest first and deletes', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    createAgentSession({ ...base, id: 'a' });
    vi.setSystemTime(2000);
    createAgentSession({ ...base, id: 'b' });
    expect(listAgentSessions().map(s => s.id)).toEqual(['b', 'a']);
    vi.setSystemTime(3000);
    updateAgentSession('a', { title: 'touched' });
    expect(listAgentSessions().map(s => s.id)).toEqual(['a', 'b']);
    expect(deleteAgentSession('a')).toBe(true);
    expect(listAgentSessions().map(s => s.id)).toEqual(['b']);
  });

  it('marks running and waiting_approval sessions interrupted, leaving others', () => {
    createAgentSession({ ...base, id: 'r' });
    createAgentSession({ ...base, id: 'w' });
    createAgentSession({ ...base, id: 'i' });
    updateAgentSession('r', { status: 'running' });
    updateAgentSession('w', { status: 'waiting_approval' });
    expect(markInterruptedSessions()).toBe(2);
    expect(getAgentSession('r')!.status).toBe('interrupted');
    expect(getAgentSession('w')!.status).toBe('interrupted');
    expect(getAgentSession('i')!.status).toBe('idle');
  });
});
