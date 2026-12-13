/**
 * sas-platform #591 part C: the core goal fold builds its tables from goal-ledger-schema.ts, no longer from
 * migration 096. Pin: the schema (sqlite_master tables + indexes with their SQL, every column, index column and
 * foreign key) is identical to the goal ledger tables in the frozen v1 schema snapshot (applyV1Schema, taken from the
 * migrations at fa61ac5c; this pin compared against migration 096's `up()` until the migrations were deleted, D-879),
 * and the fold's database holds exactly that schema plus its three look-up tables.
 */

import Database from 'better-sqlite3';
import { applyV1Schema } from '../../convert/__tests__/helpers/v1-schema/apply-v1-schema';
import { createGoalLedgerTables } from '../goal-ledger-schema';
import { createFoldDatabase } from '../core-goal-ledger';

const LEDGER_TABLES = ['goal_events', 'goal_scope_claims', 'goals', 'memories'] as const;
const FOLD_LOOKUP_TABLES = ['checkpoints', 'loop_sections', 'tracks'] as const;

interface MasterRow {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
}

interface SchemaShape {
  master: MasterRow[];
  columns: Record<string, unknown[]>;
  indexes: Record<string, unknown[]>;
  indexColumns: Record<string, unknown[]>;
  foreignKeys: Record<string, unknown[]>;
}

/** Every schema fact of `tables` in `db`, in a stable order. */
function schemaOf(db: Database.Database, tables: readonly string[]): SchemaShape {
  const placeholders = tables.map(() => '?').join(', ');
  const master = db
    .prepare(
      `SELECT type, name, tbl_name, sql FROM sqlite_master WHERE tbl_name IN (${placeholders}) ORDER BY type, name`
    )
    .all(...tables) as MasterRow[];
  const shape: SchemaShape = { master, columns: {}, indexes: {}, indexColumns: {}, foreignKeys: {} };
  for (const table of tables) {
    shape.columns[table] = db.prepare(`PRAGMA table_xinfo(${table})`).all();
    const indexes = db.prepare(`PRAGMA index_list(${table})`).all() as Array<{ name: string }>;
    shape.indexes[table] = [...indexes].sort((a, b) => a.name.localeCompare(b.name));
    for (const index of shape.indexes[table] as Array<{ name: string }>) {
      shape.indexColumns[index.name] = db.prepare(`PRAGMA index_xinfo(${JSON.stringify(index.name)})`).all();
    }
    shape.foreignKeys[table] = db.prepare(`PRAGMA foreign_key_list(${table})`).all();
  }
  return shape;
}

function tableNames(db: Database.Database): string[] {
  return (
    db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
      .all() as Array<{ name: string }>
  ).map((r) => r.name);
}

/** The goal ledger tables as the frozen v1 snapshot holds them (096's level; no later migration touched them). */
function snapshotLedgerSchema(): SchemaShape {
  const db = new Database(':memory:');
  try {
    applyV1Schema(db);
    return schemaOf(db, LEDGER_TABLES);
  } finally {
    db.close();
  }
}

describe('goal ledger schema (#591 part C: the fold no longer imports migrations/)', () => {
  it('createGoalLedgerTables creates exactly the goal ledger tables of the v1 snapshot (096)', () => {
    const db = new Database(':memory:');
    try {
      createGoalLedgerTables(db);
      expect(tableNames(db)).toEqual([...LEDGER_TABLES].sort());
      const ours = schemaOf(db, LEDGER_TABLES);
      // Sanity: the shape is not vacuous (4 tables, 7 named indexes + autoindexes, every column).
      expect(ours.master.filter((r) => r.type === 'table')).toHaveLength(4);
      expect(ours.master.filter((r) => r.type === 'index' && r.sql !== null)).toHaveLength(7);
      expect(ours.columns.goals).toHaveLength(17);
      expect(ours.columns.memories).toHaveLength(15);
      expect(ours).toEqual(snapshotLedgerSchema());
    } finally {
      db.close();
    }
  });

  it('the fold database holds the 096 schema plus its three look-up tables, nothing else', () => {
    const db = createFoldDatabase();
    try {
      expect(tableNames(db)).toEqual([...LEDGER_TABLES, ...FOLD_LOOKUP_TABLES].sort());
      expect(schemaOf(db, LEDGER_TABLES)).toEqual(snapshotLedgerSchema());
    } finally {
      db.close();
    }
  });
});
