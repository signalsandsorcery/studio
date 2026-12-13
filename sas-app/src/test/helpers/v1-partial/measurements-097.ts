/**
 * TEST-ONLY frozen fixture: the measurements table (S-389 measurement envelopes) on stub tables.
 * Copied verbatim from the legacy music-DB migration 097_measurements.ts up() at sas-platform fa61ac5c (the last commit with the
 * migrations; identical at the pre-scrub tag pre-scrub-2026-12-04, d76c7921). The migrations are deleted (D-879); this
 * is the partial schema level the tests below build on a stub database, where the full frozen v1 schema
 * (convert/__tests__/helpers/v1-schema) does not fit. Pinned against that snapshot by
 * src/test/helpers/__tests__/v1-partial-fixtures.pin.test.ts. Used by: mir/__tests__/mir-test-db.ts, mir/__tests__/measurement-envelope-store.test.ts.
 */
import type Database from 'better-sqlite3';

export const MEASUREMENTS_097_SQL = `
    CREATE TABLE IF NOT EXISTS measurements (
      project_id TEXT NOT NULL,
      subject_sha256 TEXT NOT NULL,
      id TEXT NOT NULL,
      params_hash TEXT NOT NULL,
      subject_kind TEXT NOT NULL,
      scene_id TEXT,
      track_id TEXT,
      recipe TEXT,
      content_hash TEXT,
      status TEXT NOT NULL,
      envelope_json TEXT NOT NULL,
      measured_at TEXT NOT NULL,
      PRIMARY KEY (project_id, subject_sha256, id, params_hash),
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_measurements_scene ON measurements (project_id, scene_id, id, measured_at);
    CREATE INDEX IF NOT EXISTS idx_measurements_content ON measurements (project_id, content_hash, recipe, id);
  `;

/** The measurements table and its two indexes (097's level), on a database that has a `projects` table. */
export function applyMeasurements097(db: Database.Database): void {
  db.exec(MEASUREMENTS_097_SQL);
}
