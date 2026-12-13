/**
 * S-550 slice A3/A4 (note §0.3 G2): the ONLY object convert code receives to read legacy rows. It is constructed from
 * the snapshot's TEMP path alone (never the live DB), opened `readonly` + `fileMustExist`, and it has no write method:
 * `select` runs only statements that return rows (better-sqlite3's `reader`), so even a mistaken write never runs.
 * The copy was set to journal mode DELETE, so this open leaves no `-wal`/`-shm` (N4).
 */

import Database from 'better-sqlite3';
import * as path from 'path';
import { isLiveDbName } from './snapshot';

export class ReadonlyLegacyStore {
  private readonly db: Database.Database;
  readonly path: string;

  constructor(snapshotPath: string) {
    if (isLiveDbName(path.basename(snapshotPath))) throw new Error(`${snapshotPath} looks like a live DB: refused (S7)`);
    this.path = snapshotPath;
    this.db = new Database(snapshotPath, { readonly: true, fileMustExist: true });
  }

  /** Rows of a statement that reads. Anything that does not return rows is refused before it runs. */
  select<T>(sql: string, ...params: unknown[]): T[] {
    const stmt = this.db.prepare(sql);
    if (!stmt.reader) throw new Error('ReadonlyLegacyStore: only statements that return rows');
    return stmt.all(...params) as T[];
  }

  /** The columns of a table (`PRAGMA table_info`), for the schema ledger. */
  columns(table: string): string[] {
    return (this.db.prepare(`PRAGMA table_info("${table.replace(/"/g, '""')}")`).all() as Array<{ name: string }>).map((c) => c.name);
  }

  tables(): string[] {
    return (this.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as Array<{ name: string }>).map((t) => t.name);
  }

  hasTable(table: string): boolean {
    return this.tables().includes(table);
  }

  close(): void {
    this.db.close();
  }
}
