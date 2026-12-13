/**
 * TEST-ONLY frozen fixture: samples.origin + samples.imported_at on a pre-085 samples table.
 * Copied verbatim from the legacy music-DB migration 085_sample_origin.ts up() at sas-platform fa61ac5c (the last commit with the
 * migrations; identical at the pre-scrub tag pre-scrub-2026-12-04, d76c7921). The migrations are deleted (D-879); this
 * is the partial schema level the tests below build on a stub database, where the full frozen v1 schema
 * (convert/__tests__/helpers/v1-schema) does not fit. Pinned against that snapshot by
 * src/test/helpers/__tests__/v1-partial-fixtures.pin.test.ts. Used by: main/services/__tests__/sample-origin.test.ts (its samples table is empty when this runs, so 085's pack backfill had nothing to mark).
 */
import type Database from 'better-sqlite3';

export const SAMPLE_ORIGIN_085_SQL = `
    ALTER TABLE samples ADD COLUMN origin TEXT NOT NULL DEFAULT 'import';
    ALTER TABLE samples ADD COLUMN imported_at TEXT;
  `;

/** The two columns 085 adds to a pre-085 `samples` table (which must not have them yet). */
export function applySampleOrigin085(db: Database.Database): void {
  db.exec(SAMPLE_ORIGIN_085_SQL);
}
