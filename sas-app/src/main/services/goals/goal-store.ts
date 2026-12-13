/**
 * The goal ledger's store (S-388): the only code that reads or writes `goals`, `goal_events` and
 * `goal_scope_claims` (migration 096). Every query is scoped by `project_id` (one DB holds every
 * project the user ever touched).
 *
 * Writes go through `appendEvents`: in one transaction it inserts the events, re-folds the goal from
 * its whole log with the pure reducer and writes the head row and the claim rows. Folding from the
 * log on every write (instead of patching the head) keeps the head identical to what `rebuild`
 * produces, by construction. A goal's log is short (tens to hundreds of events), so this is cheap.
 */

import type Database from 'better-sqlite3';
import type { GoalEventRow, GoalRow, GoalScopeClaimRow } from './goal-ledger-rows';
import {
  CLAIM_MODES,
  GOAL_EVENT_SOURCES,
  GOAL_ORIGINS,
  GOAL_STATUSES,
  SCOPE_KINDS,
  type ClaimMode,
  type GoalEventRecord,
  type GoalEventSource,
  type GoalHead,
  type GoalOrigin,
  type GoalScopeClaim,
  type GoalStatus,
  type ScopeKind,
} from '../../../shared/types/goal-ledger.types';
import { canonicalJson, parseJsonColumn } from './canonical-json';
import { foldGoalEvents, foldProjectEvents, type GoalState } from './goal-reducer';

export type GoalLedgerErrorCode = 'no_ledger' | 'goal_not_found' | 'invalid' | 'conflict' | 'memory_not_found';

/** A refusal the tools turn into a remediation envelope. */
export class GoalLedgerError extends Error {
  constructor(
    readonly code: GoalLedgerErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'GoalLedgerError';
  }
}

export interface AppendGoalEventInput {
  projectId: string;
  goalId: string;
  kind: string;
  payload: unknown;
  /** The participant whose act this is. NULL until S-387's Actor names participants. */
  participantId?: string | null;
  /** Legacy registry provenance (user | agent | cli | system) until the Actor lands. */
  provenance?: string | null;
  /** S-387's structured Actor, opaque here. */
  actor?: unknown;
  runId?: string | null;
  source?: GoalEventSource;
}

export interface GoalStoreOptions {
  db: Database.Database;
  /** ISO-8601 clock (injectable so tests are deterministic). */
  now?: () => string;
}

export interface RebuildReport {
  goalCount: number;
  /** Goals whose stored head or claims differed from the fold (and were rewritten). */
  changedGoalIds: string[];
  /** Head rows with no events behind them (removed). */
  orphanHeadIds: string[];
}

const LEDGER_TABLES = ['goals', 'goal_events', 'goal_scope_claims', 'memories'] as const;

/** Does this DB have the goal ledger (migration 096)? */
export function goalLedgerTablesExist(db: Database.Database): boolean {
  const placeholders = LEDGER_TABLES.map((): string => '?').join(', ');
  const row = db
    .prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN (${placeholders})`)
    .get(...LEDGER_TABLES) as { n: number };
  return row.n === LEDGER_TABLES.length;
}

function oneOf<T extends string>(value: string, allowed: readonly T[], fallback: T): T {
  return (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

export function eventRowToRecord(row: GoalEventRow): GoalEventRecord {
  return {
    seq: row.seq,
    goalId: row.goal_id,
    projectId: row.project_id,
    kind: row.kind,
    payload: parseJsonColumn(row.payload_json, {}),
    participantId: row.participant_id,
    provenance: row.provenance,
    actor: parseJsonColumn(row.actor_json, null),
    runId: row.run_id,
    source: oneOf<GoalEventSource>(row.source, GOAL_EVENT_SOURCES, 'local'),
    createdAt: row.created_at,
  };
}

export function goalRowToHead(row: GoalRow): GoalHead {
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    brief: row.brief,
    origin: oneOf<GoalOrigin>(row.origin, GOAL_ORIGINS, 'cli'),
    status: oneOf<GoalStatus>(row.status, GOAL_STATUSES, 'active'),
    statusReason: row.status_reason,
    parentGoalId: row.parent_goal_id,
    outcomeJson: row.outcome_json,
    outcomeVersion: row.outcome_version,
    thresholdsVersion: row.thresholds_version,
    headSeq: row.head_seq,
    parkNote: row.park_note,
    pinnedCheckpointIdsJson: row.pinned_checkpoint_ids_json,
    blockersJson: row.blockers_json,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function claimRowToClaim(row: GoalScopeClaimRow): GoalScopeClaim {
  return {
    goalId: row.goal_id,
    projectId: row.project_id,
    scopeKind: oneOf<ScopeKind>(row.scope_kind, SCOPE_KINDS, 'scene'),
    scopeId: row.scope_id,
    mode: oneOf<ClaimMode>(row.mode, CLAIM_MODES, 'shared'),
    claimedSeq: row.claimed_seq,
    createdAt: row.created_at,
    releasedAt: row.released_at,
  };
}

/** One goal's head + claims as a comparable string (the bytes rebuild must reproduce). */
function stateFingerprint(head: GoalHead | null, claims: readonly GoalScopeClaim[]): string {
  return canonicalJson({ head, claims });
}

export class GoalLedgerStore {
  readonly db: Database.Database;
  private readonly now: () => string;

  constructor(opts: GoalStoreOptions) {
    this.db = opts.db;
    this.now = opts.now ?? ((): string => new Date().toISOString());
  }

  /** Throws `no_ledger` when migration 096 has not run on this DB. */
  assertLedger(): void {
    if (!goalLedgerTablesExist(this.db)) {
      throw new GoalLedgerError('no_ledger', 'This database has no goal ledger yet (migration 096 has not run).');
    }
  }

  timestamp(): string {
    return this.now();
  }

  // ── reads ────────────────────────────────────────────────────────────

  getHead(projectId: string, goalId: string): GoalHead | null {
    const row = this.db.prepare(`SELECT * FROM goals WHERE id = ? AND project_id = ?`).get(goalId, projectId) as
      | GoalRow
      | undefined;
    return row ? goalRowToHead(row) : null;
  }

  requireHead(projectId: string, goalId: string): GoalHead {
    const head = this.getHead(projectId, goalId);
    if (!head) throw new GoalLedgerError('goal_not_found', `No goal '${goalId}' in this project.`);
    return head;
  }

  /** Heads, newest activity first (head_seq DESC, id ASC). */
  listHeads(projectId: string, opts: { statuses?: readonly GoalStatus[] } = {}): GoalHead[] {
    const statuses = opts.statuses ?? [];
    const where = statuses.length > 0 ? ` AND status IN (${statuses.map((): string => '?').join(', ')})` : '';
    const rows = this.db
      .prepare(`SELECT * FROM goals WHERE project_id = ?${where} ORDER BY head_seq DESC, id ASC`)
      .all(projectId, ...statuses) as GoalRow[];
    return rows.map(goalRowToHead);
  }

  /** Goals whose id starts with `prefix` (a CLI convenience: like a short git sha). */
  findByIdPrefix(projectId: string, prefix: string): GoalHead[] {
    const escaped = prefix.replace(/[\\%_]/g, (m: string): string => `\\${m}`);
    const rows = this.db
      .prepare(`SELECT * FROM goals WHERE project_id = ? AND id LIKE ? ESCAPE '\\' ORDER BY head_seq DESC, id ASC`)
      .all(projectId, `${escaped}%`) as GoalRow[];
    return rows.map(goalRowToHead);
  }

  childHeads(projectId: string, parentGoalId: string): GoalHead[] {
    const rows = this.db
      .prepare(`SELECT * FROM goals WHERE project_id = ? AND parent_goal_id = ? ORDER BY head_seq DESC, id ASC`)
      .all(projectId, parentGoalId) as GoalRow[];
    return rows.map(goalRowToHead);
  }

  claims(projectId: string, goalId: string, opts: { openOnly?: boolean } = {}): GoalScopeClaim[] {
    const open = opts.openOnly === true ? ' AND released_at IS NULL' : '';
    const rows = this.db
      .prepare(
        `SELECT * FROM goal_scope_claims WHERE project_id = ? AND goal_id = ?${open}
         ORDER BY claimed_seq ASC, scope_kind ASC, scope_id ASC`
      )
      .all(projectId, goalId) as GoalScopeClaimRow[];
    return rows.map(claimRowToClaim);
  }

  /** Open claims on one scope, across the project's goals. */
  openClaimsOnScope(projectId: string, scopeKind: ScopeKind, scopeId: string): GoalScopeClaim[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM goal_scope_claims
         WHERE project_id = ? AND scope_kind = ? AND scope_id = ? AND released_at IS NULL
         ORDER BY claimed_seq ASC, goal_id ASC`
      )
      .all(projectId, scopeKind, scopeId) as GoalScopeClaimRow[];
    return rows.map(claimRowToClaim);
  }

  getState(projectId: string, goalId: string): GoalState | null {
    const head = this.getHead(projectId, goalId);
    return head ? { head, claims: this.claims(projectId, goalId) } : null;
  }

  events(
    projectId: string,
    goalId: string,
    opts: { kinds?: readonly string[]; afterSeq?: number; limit?: number; newestFirst?: boolean } = {}
  ): GoalEventRecord[] {
    const kinds = opts.kinds ?? [];
    const kindSql = kinds.length > 0 ? ` AND kind IN (${kinds.map((): string => '?').join(', ')})` : '';
    const afterSql = opts.afterSeq !== undefined ? ' AND seq > ?' : '';
    const order = opts.newestFirst === true ? 'DESC' : 'ASC';
    const limitSql = opts.limit !== undefined ? ` LIMIT ${Math.max(0, Math.floor(opts.limit))}` : '';
    const params: unknown[] = [projectId, goalId, ...kinds];
    if (opts.afterSeq !== undefined) params.push(opts.afterSeq);
    const rows = this.db
      .prepare(`SELECT * FROM goal_events WHERE project_id = ? AND goal_id = ?${kindSql}${afterSql} ORDER BY seq ${order}${limitSql}`)
      .all(...params) as GoalEventRow[];
    return rows.map(eventRowToRecord);
  }

  countEvents(projectId: string, goalId: string, kind?: string): number {
    const row = (
      kind === undefined
        ? this.db.prepare(`SELECT COUNT(*) AS n FROM goal_events WHERE project_id = ? AND goal_id = ?`).get(projectId, goalId)
        : this.db
            .prepare(`SELECT COUNT(*) AS n FROM goal_events WHERE project_id = ? AND goal_id = ? AND kind = ?`)
            .get(projectId, goalId, kind)
    ) as { n: number };
    return row.n;
  }

  /** The goal a participant last activated (the explicit selection), or null. */
  latestActivatedGoalId(projectId: string, participantId: string | null): string | null {
    const row = this.db
      .prepare(
        `SELECT goal_id FROM goal_events
         WHERE project_id = ? AND kind = 'goal.activated' AND participant_id IS ?
         ORDER BY seq DESC LIMIT 1`
      )
      .get(projectId, participantId) as { goal_id: string } | undefined;
    return row?.goal_id ?? null;
  }

  projectEvents(projectId: string): GoalEventRecord[] {
    const rows = this.db.prepare(`SELECT * FROM goal_events WHERE project_id = ? ORDER BY seq ASC`).all(projectId) as GoalEventRow[];
    return rows.map(eventRowToRecord);
  }

  // ── writes ───────────────────────────────────────────────────────────

  /** Append one event (see `appendEvents`). */
  appendEvent(input: AppendGoalEventInput): { event: GoalEventRecord; state: GoalState } {
    const [result] = this.appendEvents([input]);
    return result;
  }

  /**
   * Append events in order, in one transaction, re-folding each touched goal after each event.
   * A non-creating event for a goal that does not exist in the project is refused.
   */
  appendEvents(inputs: readonly AppendGoalEventInput[]): Array<{ event: GoalEventRecord; state: GoalState }> {
    this.assertLedger();
    const insert = this.db.prepare(
      `INSERT INTO goal_events
         (goal_id, project_id, kind, payload_json, participant_id, provenance, actor_json, run_id, source, synced, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
    );
    const run = this.db.transaction((): Array<{ event: GoalEventRecord; state: GoalState }> => {
      const out: Array<{ event: GoalEventRecord; state: GoalState }> = [];
      for (const input of inputs) {
        const exists = this.getHead(input.projectId, input.goalId) !== null;
        if (input.kind === 'goal.created' && exists) {
          throw new GoalLedgerError('conflict', `Goal '${input.goalId}' already exists.`);
        }
        if (input.kind !== 'goal.created' && !exists) {
          throw new GoalLedgerError('goal_not_found', `No goal '${input.goalId}' in this project.`);
        }
        const createdAt = this.now();
        const info = insert.run(
          input.goalId,
          input.projectId,
          input.kind,
          canonicalJson(input.payload ?? {}),
          input.participantId ?? null,
          input.provenance ?? null,
          input.actor === undefined || input.actor === null ? null : canonicalJson(input.actor),
          input.runId ?? null,
          input.source ?? 'local',
          createdAt
        );
        const seq = Number(info.lastInsertRowid);
        const row = this.db.prepare(`SELECT * FROM goal_events WHERE seq = ? AND project_id = ?`).get(seq, input.projectId) as GoalEventRow;
        const state = this.refold(input.projectId, input.goalId);
        out.push({ event: eventRowToRecord(row), state });
      }
      return out;
    });
    return run();
  }

  /** Re-fold one goal from its log and write its head + claims. */
  private refold(projectId: string, goalId: string): GoalState {
    const state = foldGoalEvents(this.events(projectId, goalId));
    if (!state) throw new GoalLedgerError('goal_not_found', `Goal '${goalId}' has no goal.created event.`);
    this.writeState(state);
    return state;
  }

  private writeState(state: GoalState): void {
    const h = state.head;
    this.db
      .prepare(
        `INSERT INTO goals (id, project_id, title, brief, origin, status, status_reason, parent_goal_id, outcome_json,
           outcome_version, thresholds_version, head_seq, park_note, pinned_checkpoint_ids_json, blockers_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title, brief = excluded.brief, origin = excluded.origin, status = excluded.status,
           status_reason = excluded.status_reason, parent_goal_id = excluded.parent_goal_id,
           outcome_json = excluded.outcome_json, outcome_version = excluded.outcome_version,
           thresholds_version = excluded.thresholds_version, head_seq = excluded.head_seq, park_note = excluded.park_note,
           pinned_checkpoint_ids_json = excluded.pinned_checkpoint_ids_json, blockers_json = excluded.blockers_json,
           created_at = excluded.created_at, updated_at = excluded.updated_at
         WHERE goals.project_id = excluded.project_id`
      )
      .run(
        h.id,
        h.projectId,
        h.title,
        h.brief,
        h.origin,
        h.status,
        h.statusReason,
        h.parentGoalId,
        h.outcomeJson,
        h.outcomeVersion,
        h.thresholdsVersion,
        h.headSeq,
        h.parkNote,
        h.pinnedCheckpointIdsJson,
        h.blockersJson,
        h.createdAt,
        h.updatedAt
      );
    this.db.prepare(`DELETE FROM goal_scope_claims WHERE project_id = ? AND goal_id = ?`).run(h.projectId, h.id);
    const insertClaim = this.db.prepare(
      `INSERT INTO goal_scope_claims (goal_id, project_id, scope_kind, scope_id, mode, claimed_seq, created_at, released_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const c of state.claims) {
      insertClaim.run(c.goalId, c.projectId, c.scopeKind, c.scopeId, c.mode, c.claimedSeq, c.createdAt, c.releasedAt);
    }
  }

  /**
   * `goal_rebuild`: replay the project's log and rewrite every head and claim row from it. Idempotent;
   * a head with no events behind it is removed (the log is the truth).
   */
  rebuild(projectId: string): RebuildReport {
    this.assertLedger();
    const run = this.db.transaction((): RebuildReport => {
      const folded = foldProjectEvents(this.projectEvents(projectId));
      const storedIds = (
        this.db.prepare(`SELECT id FROM goals WHERE project_id = ? ORDER BY id`).all(projectId) as Array<{ id: string }>
      ).map((r): string => r.id);
      const changed: string[] = [];
      for (const [goalId, state] of folded) {
        const stored = this.getState(projectId, goalId);
        if (!stored || stateFingerprint(stored.head, stored.claims) !== stateFingerprint(state.head, state.claims)) {
          changed.push(goalId);
        }
        this.writeState(state);
      }
      const orphans = storedIds.filter((id: string): boolean => !folded.has(id));
      for (const id of orphans) {
        this.db.prepare(`DELETE FROM goal_scope_claims WHERE project_id = ? AND goal_id = ?`).run(projectId, id);
        this.db.prepare(`DELETE FROM goals WHERE project_id = ? AND id = ?`).run(projectId, id);
      }
      return { goalCount: folded.size, changedGoalIds: changed.sort(), orphanHeadIds: orphans };
    });
    return run();
  }
}
