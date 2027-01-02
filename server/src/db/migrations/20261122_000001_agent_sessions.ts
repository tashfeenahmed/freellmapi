// Migration: agent workbench sessions
// Created: 2026-11-22
//
// DOWN: reversible (drops the table and its index; session history is lost)
//
// The Agent Workbench runs a coding agent against a local git repo inside a
// per-session git worktree. One row per session holds everything needed to
// resume it after a server restart: where the repo and worktree live, the
// branch and base commit the worktree was cut from, and the transcript.
//
// messages_json is a single opaque AgentMessage[] blob, like
// playground_conversations: the agent loop is the only reader and the shape is
// its own. Timestamps are epoch milliseconds.
//
// status is one of idle | running | waiting_approval | interrupted | error.
// It is not CHECK-constrained so adding a state never needs a table rebuild;
// the store module owns the type.

import type { Db } from '../types.js';

export function up(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'idle',
      model TEXT NOT NULL DEFAULT 'auto',
      repo_path TEXT NOT NULL,
      worktree_path TEXT NOT NULL,
      branch TEXT NOT NULL,
      base_commit TEXT NOT NULL,
      allow_commands INTEGER NOT NULL DEFAULT 0,
      messages_json TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    -- The session list's only query: most recently touched first.
    CREATE INDEX IF NOT EXISTS idx_agent_sessions_updated
      ON agent_sessions(updated_at DESC);
  `);
}

export function down(db: Db): void {
  db.exec(`
    DROP INDEX IF EXISTS idx_agent_sessions_updated;
    DROP TABLE IF EXISTS agent_sessions;
  `);
}
