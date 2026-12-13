/**
 * S-388 test fixtures for the goal ledger: an in-memory DB with the frozen v1 schema (which holds the 096 goal
 * ledger tables) plus the production goal-ledger-schema (idempotent), a deterministic clock and id source.
 */

import type Database from 'better-sqlite3';
import { createTestDatabase } from './create-test-database';
import { createGoalLedgerTables } from '../../main/services/goals/goal-ledger-schema';

/** A v1-schema test DB with the goal ledger tables (createGoalLedgerTables is idempotent: the snapshot has them). */
export async function createGoalLedgerTestDb(): Promise<Database.Database> {
  const db = await createTestDatabase();
  createGoalLedgerTables(db);
  return db;
}

/** An ISO clock that advances `stepMs` per call from `start`. */
export function fixedClock(start = '2026-10-25T00:00:00.000Z', stepMs = 1000): () => string {
  let t = Date.parse(start);
  return (): string => {
    const iso = new Date(t).toISOString();
    t += stepMs;
    return iso;
  };
}

/** Ids `<prefix>-0001`, `<prefix>-0002`, … */
export function sequentialIds(prefix: string): () => string {
  let n = 0;
  return (): string => {
    n += 1;
    return `${prefix}-${String(n).padStart(4, '0')}`;
  };
}
