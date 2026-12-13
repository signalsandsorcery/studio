/**
 * The goal ledger's tables (S-388): `goals`, `goal_events`, `goal_scope_claims` and `memories`, as the core goal
 * fold (core-goal-ledger.ts) builds them in its private in-memory database.
 *
 * This SQL is the shape migration 096 created in the legacy music DB, copied here so the fold no longer depends on
 * the migrations (sas-platform #591 part C: the legacy DB layer is being retired). `goal-ledger-schema.s591c.test.ts`
 * pins it to migration 096's `up()` (tables, columns, indexes) while the migrations still exist.
 *
 *   goals              the materialised head, one row per goal; every column is a pure function of that goal's
 *                      `goal_events` (`goal_rebuild` replays the log and reproduces the row byte for byte).
 *   goal_events        append-only; `seq` is monotonic (AUTOINCREMENT).
 *   goal_scope_claims  scene / track / project claims, derived from the scope.claimed / .released events.
 *   memories           facts, preferences, know-how, rejected options and constraints, scoped to a goal or the project.
 */

import type Database from 'better-sqlite3';

export const GOAL_LEDGER_SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS goals (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      brief TEXT NOT NULL,
      origin TEXT NOT NULL CHECK (origin IN ('chat', 'ui-inferred', 'cli', 'harness', 'participant')),
      status TEXT NOT NULL CHECK (status IN ('proposed', 'active', 'paused', 'blocked', 'achieved', 'abandoned')),
      status_reason TEXT,
      parent_goal_id TEXT,
      outcome_json TEXT,
      outcome_version INTEGER NOT NULL DEFAULT 0,
      thresholds_version TEXT,
      head_seq INTEGER NOT NULL,
      park_note TEXT,
      pinned_checkpoint_ids_json TEXT NOT NULL DEFAULT '[]',
      blockers_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_goals_project_status ON goals (project_id, status, head_seq);
    CREATE INDEX IF NOT EXISTS idx_goals_project_parent ON goals (project_id, parent_goal_id);

    CREATE TABLE IF NOT EXISTS goal_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      goal_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      participant_id TEXT,
      provenance TEXT,
      actor_json TEXT,
      run_id TEXT,
      source TEXT NOT NULL DEFAULT 'local' CHECK (source IN ('local', 'remote', 'harness')),
      synced INTEGER NOT NULL DEFAULT 0 CHECK (synced IN (0, 1)),
      created_at TEXT NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_goal_events_goal ON goal_events (project_id, goal_id, seq);
    CREATE INDEX IF NOT EXISTS idx_goal_events_kind ON goal_events (project_id, kind, seq);
    CREATE INDEX IF NOT EXISTS idx_goal_events_unsynced ON goal_events (project_id, synced, seq);

    CREATE TABLE IF NOT EXISTS goal_scope_claims (
      goal_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      scope_kind TEXT NOT NULL CHECK (scope_kind IN ('scene', 'track', 'project')),
      scope_id TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('shared', 'exclusive')),
      claimed_seq INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      released_at TEXT,
      PRIMARY KEY (goal_id, scope_kind, scope_id, claimed_seq),
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_goal_scope_claims_scope
      ON goal_scope_claims (project_id, scope_kind, scope_id, released_at);

    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      scope TEXT NOT NULL CHECK (scope IN ('goal', 'project', 'producer', 'room')),
      goal_id TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('fact', 'preference', 'know_how', 'rejected_option', 'constraint')),
      subject_json TEXT,
      tags_json TEXT NOT NULL DEFAULT '[]',
      statement TEXT NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('user_said', 'user_action', 'brain_inferred', 'verifier')),
      confidence REAL CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
      evidence_json TEXT NOT NULL DEFAULT '[]',
      superseded_by TEXT,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'retired')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK ((scope = 'goal') = (goal_id IS NOT NULL)),
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_memories_project_scope ON memories (project_id, status, scope, goal_id);
  `;

/** Creates the goal ledger's tables and indexes in `db` (idempotent: every statement is IF NOT EXISTS). */
export function createGoalLedgerTables(db: Database.Database): void {
  db.exec(GOAL_LEDGER_SCHEMA_SQL);
}
