/**
 * @jest-environment node
 *
 * Pin for the frozen partial-level fixtures (src/test/helpers/v1-partial): each one, applied on the stub its tests
 * use, creates exactly the objects the frozen v1 schema snapshot holds under the same names (sqlite_master SQL, every
 * column, index, index column and foreign key). Both were taken from the legacy migrations at sas-platform fa61ac5c;
 * the migrations themselves are deleted (D-879), so the snapshot is what keeps these fixtures honest.
 */
import Database from 'better-sqlite3';
import { applyV1Schema } from '../../../main/services/convert/__tests__/helpers/v1-schema/apply-v1-schema';
import { applyMeasurements097 } from '../v1-partial/measurements-097';
import { applySessionIntents095 } from '../v1-partial/session-intents-095';
import { applySceneRenderConfigs058 } from '../v1-partial/scene-render-configs-058';
import { applySampleOrigin085 } from '../v1-partial/sample-origin-085';

interface Facts {
  master: unknown[];
  tables: Record<string, { columns: unknown[]; indexes: unknown[]; indexColumns: unknown[]; foreignKeys: unknown[] }>;
}

function facts(db: Database.Database, tables: readonly string[]): Facts {
  const ph = tables.map(() => '?').join(', ');
  const master = db
    .prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE tbl_name IN (${ph}) ORDER BY type, name`)
    .all(...tables);
  const out: Facts = { master, tables: {} };
  for (const t of tables) {
    const indexes = (db.prepare(`PRAGMA index_list("${t}")`).all() as Array<{ name: string }>).sort((a, b) => a.name.localeCompare(b.name));
    out.tables[t] = {
      columns: db.prepare(`PRAGMA table_xinfo("${t}")`).all(),
      indexes,
      indexColumns: indexes.map((i) => db.prepare(`PRAGMA index_xinfo("${i.name}")`).all()),
      foreignKeys: db.prepare(`PRAGMA foreign_key_list("${t}")`).all(),
    };
  }
  return out;
}

let v1: Database.Database;
beforeAll(() => {
  v1 = new Database(':memory:');
  applyV1Schema(v1);
});
afterAll(() => v1.close());

function onStub(apply: (db: Database.Database) => void, stub = 'CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT);'): Database.Database {
  const db = new Database(':memory:');
  db.exec(stub);
  apply(db);
  return db;
}

describe('frozen partial-level fixtures equal the v1 snapshot (fa61ac5c)', () => {
  it.each([
    ['097 measurements', applyMeasurements097, ['measurements'], 4],
    ['095 session intents', applySessionIntents095, ['session_intents', 'session_intent_checkpoints'], 7],
    ['058 scene render configs', applySceneRenderConfigs058, ['scene_render_configs'], 3],
  ] as const)('%s', (_name, apply, tables, masterRows) => {
    const db = onStub(apply);
    try {
      const ours = facts(db, tables);
      expect(ours.master).toHaveLength(masterRows); // not vacuous: tables + named indexes + autoindexes
      expect(ours).toEqual(facts(v1, tables));
    } finally {
      db.close();
    }
  });

  it('085 sample origin: the two columns it adds equal the snapshot samples columns', () => {
    const db = onStub(applySampleOrigin085, 'CREATE TABLE samples (id TEXT PRIMARY KEY, filename TEXT NOT NULL);');
    try {
      const pick = (d: Database.Database): unknown[] =>
        (d.prepare('PRAGMA table_xinfo(samples)').all() as Array<{ name: string; cid: number }>)
          .filter((c) => c.name === 'origin' || c.name === 'imported_at')
          .map(({ cid: _cid, ...c }) => c);
      const ours = pick(db);
      expect(ours).toHaveLength(2);
      expect(ours).toEqual(pick(v1));
    } finally {
      db.close();
    }
  });
});
