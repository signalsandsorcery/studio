/**
 * applyV1Schema: the frozen v1 music-DB schema (v1-schema.sql, see generate-v1-schema.ts for fixture provenance and how
 * it is regenerated) applied to an EMPTY database. TEST-ONLY (never shipped): the D-452 convert proof's v1 builders
 * (helpers/v1-fixture.ts, scripts/feature-census/album-shapes/build.ts, scripts/convert-e1/{synthetic,corpus}.ts) use it
 * in place of the legacy MigrationRunner, which equals it (v1-schema.pin.test.ts) while the migrations still exist.
 */
import * as fs from 'fs';
import * as path from 'path';
import type Database from 'better-sqlite3';

export const V1_SCHEMA_SQL_PATH = path.join(__dirname, 'v1-schema.sql');

/** Build the v1 schema on `db`, which must be empty (a fresh database, as the runner's first run saw it). */
export function applyV1Schema(db: Database.Database): void {
  const n = (db.prepare('SELECT count(*) AS n FROM sqlite_master').get() as { n: number }).n;
  if (n !== 0) throw new Error(`applyV1Schema: the database already has ${n} schema objects; the v1 snapshot builds an empty database only`);
  const sql = fs.readFileSync(V1_SCHEMA_SQL_PATH, 'utf8');
  db.transaction((): void => {
    db.exec(sql);
  })();
}
