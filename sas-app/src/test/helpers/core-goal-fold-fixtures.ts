/**
 * Test fixtures for the goal tools on a project of the engine core (S-652): the core's `goals.*` methods in memory,
 * and a fold factory over them. The fold is the core path's own in-memory database (migration 096's tables); no
 * music DB is involved.
 */

import {
  CoreGoalFold,
  type CoreGoalsClient,
  type FoldScope,
  type GoalsResult,
  type LedgerLine,
} from '../../main/services/goals/core-goal-ledger';
import type { CoreOperationGuard } from '../../main/services/core-operation-guard';
import { fixedClock, sequentialIds } from './goal-ledger-fixtures';

/** One project's core goal ledger, in memory (CAS on lastSeq). */
export class FakeCoreGoals implements CoreGoalsClient {
  lines: LedgerLine[] = [];
  appends: Array<Array<Record<string, unknown>>> = [];

  last(): number {
    return this.lines.length === 0 ? 0 : this.lines[this.lines.length - 1].seq;
  }

  async append(entries: Array<Record<string, unknown>>, ifLastSeq: number, actor: string): Promise<GoalsResult<{ firstSeq: number; lastSeq: number }>> {
    if (ifLastSeq !== this.last()) return { ok: false, errorCode: 'GOALS_CONFLICT', error: 'stale' };
    const first = this.last() + 1;
    entries.forEach((entry, i) => this.lines.push({ seq: first + i, at: 0, actor, entry: JSON.parse(JSON.stringify(entry)) as Record<string, unknown> }));
    this.appends.push(entries);
    return { ok: true, value: { firstSeq: first, lastSeq: this.last() } };
  }

  async get(fromSeq: number, limit = 1000): Promise<GoalsResult<{ entries: LedgerLine[]; nextSeq: number; lastSeq: number }>> {
    const page = this.lines.filter((l) => l.seq >= fromSeq).slice(0, limit);
    return { ok: true, value: { entries: page, nextSeq: page.length ? page[page.length - 1].seq + 1 : Math.max(fromSeq, 1), lastSeq: this.last() } };
  }

  async info(): Promise<GoalsResult<{ firstSeq: number; lastSeq: number; bytes: number }>> {
    return { ok: true, value: { firstSeq: this.lines[0]?.seq ?? 0, lastSeq: this.last(), bytes: 0 } };
  }

  async compact(): Promise<GoalsResult<{ accepted: boolean; firstSeq: number }>> {
    return { ok: false, errorCode: 'INVALID_PARAMS', error: 'not used' };
  }
}

/** The core ledgers by project id, and the folds made over them (the latest per project). */
export interface CoreGoalFolds {
  ledgers: Map<string, FakeCoreGoals>;
  folds: Map<string, CoreGoalFold>;
  factory: (projectId: string, guard: CoreOperationGuard) => CoreGoalFold;
}

/** A fold factory for `_setCoreGoalFoldFactoryForTests`: one in-memory core ledger per project, a fixed clock and ids. */
export function coreGoalFolds(scope: () => FoldScope): CoreGoalFolds {
  const ledgers = new Map<string, FakeCoreGoals>();
  const folds = new Map<string, CoreGoalFold>();
  const newId = sequentialIds('mem');
  const now = fixedClock();
  const factory = (projectId: string, guard: CoreOperationGuard): CoreGoalFold => {
    let client = ledgers.get(projectId);
    if (!client) {
      client = new FakeCoreGoals();
      ledgers.set(projectId, client);
    }
    const fold = new CoreGoalFold({ projectId, guard, client, now, newId, scope });
    folds.set(projectId, fold);
    return fold;
  };
  return { ledgers, folds, factory };
}
