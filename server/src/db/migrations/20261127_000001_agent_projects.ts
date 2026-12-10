// Migration: agent workbench projects
// Created: 2026-11-27
//
// DOWN: reversible (drops project_id from agent_sessions and drops agent_projects)
//
// Groups agent sessions (both independent chats and worktree sessions) into
// user-defined projects, with an optional repository path per project so chats
// can be organized before or after attaching a git repo.

import type { Db } from '../types.js';

export function up(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      repo_path TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_agent_projects_updated
      ON agent_projects(updated_at DESC);

    ALTER TABLE agent_sessions
      ADD COLUMN project_id TEXT NOT NULL DEFAULT '';
  `);
}

export function down(db: Db): void {
  db.exec(`
    ALTER TABLE agent_sessions DROP COLUMN project_id;
    DROP INDEX IF EXISTS idx_agent_projects_updated;
    DROP TABLE IF EXISTS agent_projects;
  `);
}
