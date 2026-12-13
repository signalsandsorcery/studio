/**
 * TEST-ONLY frozen fixture: the intent log tables (S-387/S-391) on a stub projects table.
 * Copied verbatim from the legacy music-DB migration 095_session_intents.ts up() at sas-platform fa61ac5c (the last commit with the
 * migrations; identical at the pre-scrub tag pre-scrub-2026-12-04, d76c7921). The migrations are deleted (D-879); this
 * is the partial schema level the tests below build on a stub database, where the full frozen v1 schema
 * (convert/__tests__/helpers/v1-schema) does not fit. Pinned against that snapshot by
 * src/test/helpers/__tests__/v1-partial-fixtures.pin.test.ts. Used by: the six intent suites on a stub projects(id[, name]) (intent-log.s387, intent-log-undo.s391, intent-log-core-sqlite, core-intent-sink.s731, api-server-intents-core.s731, scripts core-proof-intent-rows.s731).
 */
import type Database from 'better-sqlite3';

export const SESSION_INTENTS_095_SQL = `
    CREATE TABLE IF NOT EXISTS session_intents (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      intent_id TEXT NOT NULL UNIQUE,
      project_id TEXT,
      participant_id TEXT NOT NULL,
      actor_json TEXT NOT NULL,
      tool TEXT NOT NULL,
      params_json TEXT,
      status TEXT NOT NULL CHECK (status IN ('pending', 'applied', 'failed', 'refused')),
      error TEXT,
      event_types_json TEXT,
      job_id TEXT,
      inverse_json TEXT,
      checkpoint_id TEXT,
      field_keys_json TEXT,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_session_intents_project_seq ON session_intents (project_id, seq);
    CREATE INDEX IF NOT EXISTS idx_session_intents_participant ON session_intents (participant_id, seq);
    CREATE TABLE IF NOT EXISTS session_intent_checkpoints (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      intent_id TEXT NOT NULL,
      scope_json TEXT NOT NULL,
      groups_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_session_intent_checkpoints_intent ON session_intent_checkpoints (intent_id);
  `;

/** session_intents + session_intent_checkpoints and their indexes (095's level), on a database with `projects`. */
export function applySessionIntents095(db: Database.Database): void {
  db.exec(SESSION_INTENTS_095_SQL);
}
