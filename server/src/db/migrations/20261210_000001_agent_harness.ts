// Migration: agent harness state
// Created: 2026-12-10
//
// DOWN: reversible (drops the added session columns and the three tables)
//
// Context retention and learning for the agent workbench:
// - agent_sessions gains where the model's view of the conversation starts
//   (context_start), the summary of everything before it (digest), the plan
//   (todos_json), token accounting (usage_json) and a compaction count.
// - agent_memories: notes the agent keeps across sessions, per scope (a
//   project id, `repo:<path>` or `global`). source is 'agent' when the agent
//   saved it with the remember tool, 'learned' when the harness derived it
//   after a turn, 'user' when added by hand.
// - agent_command_rules: command prefixes the user chose to always allow.
// - agent_command_stats: how often each command succeeded or failed in a
//   scope, so the agent is told which build/test commands work there.

import type { Db } from '../types.js';

const SESSION_COLUMNS: Array<[string, string]> = [
  ['context_start', 'INTEGER NOT NULL DEFAULT 0'],
  ['digest', "TEXT NOT NULL DEFAULT ''"],
  ['todos_json', "TEXT NOT NULL DEFAULT '[]'"],
  ['usage_json', "TEXT NOT NULL DEFAULT '{}'"],
  ['compactions', 'INTEGER NOT NULL DEFAULT 0'],
];

function hasColumn(db: Db, table: string, column: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === column);
}

export function up(db: Db): void {
  // Guarded so a re-run of the migrations (catalog-sync does one) is harmless.
  for (const [column, type] of SESSION_COLUMNS) {
    if (!hasColumn(db, 'agent_sessions', column)) db.exec(`ALTER TABLE agent_sessions ADD COLUMN ${column} ${type}`);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_memories (
      scope TEXT NOT NULL,
      key TEXT NOT NULL,
      text TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'agent',
      uses INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (scope, key)
    );

    CREATE TABLE IF NOT EXISTS agent_command_rules (
      scope TEXT NOT NULL,
      prefix TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (scope, prefix)
    );

    CREATE TABLE IF NOT EXISTS agent_command_stats (
      scope TEXT NOT NULL,
      command TEXT NOT NULL,
      ok INTEGER NOT NULL DEFAULT 0,
      fail INTEGER NOT NULL DEFAULT 0,
      last_used INTEGER NOT NULL,
      PRIMARY KEY (scope, command)
    );
  `);
}

export function down(db: Db): void {
  db.exec(`
    DROP TABLE IF EXISTS agent_command_stats;
    DROP TABLE IF EXISTS agent_command_rules;
    DROP TABLE IF EXISTS agent_memories;
    ALTER TABLE agent_sessions DROP COLUMN compactions;
    ALTER TABLE agent_sessions DROP COLUMN usage_json;
    ALTER TABLE agent_sessions DROP COLUMN todos_json;
    ALTER TABLE agent_sessions DROP COLUMN digest;
    ALTER TABLE agent_sessions DROP COLUMN context_start;
  `);
}
