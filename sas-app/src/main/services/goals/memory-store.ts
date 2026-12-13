/**
 * Goal- and project-scoped memories (S-388, migration 096; README appendix E "Memory model").
 *
 * Writers are the agent (`memory_write`), the verifier and the user; nothing infers memories here.
 * Conflict rule (no silent merges): a write may name the memory it contradicts (`supersedes`). A
 * newer `user_said` beats everything; a `user_said` memory beats any non-`user_said` newcomer; else
 * the newer memory wins. The loser gets `superseded_by` = the winner, and when the loser is the NEW
 * write (the user's word stands), the write still lands and the briefing shows a `memory:conflict`
 * line, so the agent sees that its inference did not take.
 *
 * Retrieval (M0/M1): a structured query ranked by scope specificity → recency → confidence →
 * evidence. Embeddings are an M3+ concern. Every query scopes by `project_id`.
 */

import { v4 as uuidv4 } from 'uuid';
import type { MemoryRow } from './goal-ledger-rows';
import {
  MEMORY_KINDS,
  MEMORY_SCOPES,
  MEMORY_SOURCES,
  MEMORY_STATUSES,
  MEMORY_SUBJECT_KINDS,
  WRITABLE_MEMORY_SCOPES,
  type Memory,
  type MemoryKind,
  type MemoryScope,
  type MemorySource,
  type MemoryStatus,
  type MemorySubject,
  type MemorySubjectKind,
} from '../../../shared/types/goal-ledger.types';
import { canonicalJson, isRecord, parseJsonColumn } from './canonical-json';
import { GoalLedgerError, type GoalLedgerStore } from './goal-store';

export interface WriteMemoryInput {
  projectId: string;
  scope: MemoryScope;
  goalId?: string | null;
  kind: MemoryKind;
  statement: string;
  source: MemorySource;
  subject?: MemorySubject | null;
  tags?: readonly string[];
  confidence?: number | null;
  evidence?: readonly unknown[];
  /** The id of the memory this one contradicts / replaces. */
  supersedes?: string | null;
}

export interface WriteMemoryContext {
  participantId?: string | null;
  provenance?: string | null;
}

export interface WriteMemoryResult {
  memory: Memory;
  /** The memory that lost the precedence contest (the old one, or the new one itself), if any. */
  superseded: Memory | null;
  /** True when the NEW write lost to an existing `user_said` memory. */
  conflict: boolean;
}

export interface MemoryQuery {
  scope?: MemoryScope;
  goalId?: string;
  kind?: MemoryKind;
  /** Match memories carrying ANY of these tags. */
  tags?: readonly string[];
  includeRetired?: boolean;
  includeSuperseded?: boolean;
  limit?: number;
}

/** Scope specificity: the narrower scope ranks first. */
const SCOPE_RANK: Record<MemoryScope, number> = { goal: 0, project: 1, producer: 2, room: 3 };

function oneOf<T extends string>(value: string, allowed: readonly T[], fallback: T): T {
  return (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

export function isMemorySubject(value: unknown): value is MemorySubject {
  if (!isRecord(value)) return false;
  if (typeof value.kind !== 'string' || !(MEMORY_SUBJECT_KINDS as readonly string[]).includes(value.kind)) return false;
  if (value.id !== undefined && typeof value.id !== 'string') return false;
  if (value.name !== undefined && typeof value.name !== 'string') return false;
  return true;
}

export function memoryRowToMemory(row: MemoryRow): Memory {
  const subject = parseJsonColumn(row.subject_json, null);
  const tags = parseJsonColumn(row.tags_json, []);
  const evidence = parseJsonColumn(row.evidence_json, []);
  return {
    id: row.id,
    projectId: row.project_id,
    scope: oneOf<MemoryScope>(row.scope, MEMORY_SCOPES, 'project'),
    goalId: row.goal_id,
    kind: oneOf<MemoryKind>(row.kind, MEMORY_KINDS, 'fact'),
    subject: isMemorySubject(subject) ? subject : null,
    tags: Array.isArray(tags) ? tags.filter((t: unknown): t is string => typeof t === 'string') : [],
    statement: row.statement,
    source: oneOf<MemorySource>(row.source, MEMORY_SOURCES, 'brain_inferred'),
    confidence: row.confidence,
    evidence: Array.isArray(evidence) ? evidence : [],
    supersededBy: row.superseded_by,
    status: oneOf<MemoryStatus>(row.status, MEMORY_STATUSES, 'active'),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Does `incoming` (newer) win over `existing`? (newer user_said > all; user_said > others; else newer.) */
export function incomingMemoryWins(existing: MemorySource, incoming: MemorySource): boolean {
  if (incoming === 'user_said') return true;
  return existing !== 'user_said';
}

/** Rank: scope specificity → recency (updated_at DESC) → confidence DESC → evidence count DESC → id. */
export function rankMemories(memories: readonly Memory[]): Memory[] {
  return [...memories].sort(
    (a, b) =>
      SCOPE_RANK[a.scope] - SCOPE_RANK[b.scope] ||
      (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0) ||
      (b.confidence ?? -1) - (a.confidence ?? -1) ||
      b.evidence.length - a.evidence.length ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

export class MemoryStore {
  private readonly newId: () => string;

  constructor(
    private readonly ledger: GoalLedgerStore,
    opts: { newId?: () => string } = {}
  ) {
    this.newId = opts.newId ?? ((): string => uuidv4());
  }

  get(projectId: string, memoryId: string): Memory | null {
    const row = this.ledger.db.prepare(`SELECT * FROM memories WHERE id = ? AND project_id = ?`).get(memoryId, projectId) as
      | MemoryRow
      | undefined;
    return row ? memoryRowToMemory(row) : null;
  }

  require(projectId: string, memoryId: string): Memory {
    const m = this.get(projectId, memoryId);
    if (!m) throw new GoalLedgerError('memory_not_found', `No memory '${memoryId}' in this project.`);
    return m;
  }

  write(input: WriteMemoryInput, ctx: WriteMemoryContext = {}): WriteMemoryResult {
    this.ledger.assertLedger();
    if (!WRITABLE_MEMORY_SCOPES.includes(input.scope)) {
      throw new GoalLedgerError('invalid', `Memory scope '${input.scope}' is not writable yet (M0 writes goal and project memories).`);
    }
    const statement = input.statement.trim();
    if (statement.length === 0) throw new GoalLedgerError('invalid', 'A memory needs a statement.');
    if (input.confidence !== undefined && input.confidence !== null && !(input.confidence >= 0 && input.confidence <= 1)) {
      throw new GoalLedgerError('invalid', 'confidence must be between 0 and 1.');
    }
    const goalId = input.scope === 'goal' ? (input.goalId ?? null) : null;
    if (input.scope === 'goal') {
      if (!goalId) throw new GoalLedgerError('invalid', 'A goal-scoped memory needs a goal.');
      this.ledger.requireHead(input.projectId, goalId);
    }

    const run = this.ledger.db.transaction((): WriteMemoryResult => {
      const target = input.supersedes ? this.require(input.projectId, input.supersedes) : null;
      if (target && (target.status !== 'active' || target.supersededBy !== null)) {
        throw new GoalLedgerError('conflict', `Memory '${target.id}' is already retired or superseded; supersede its successor instead.`);
      }
      const id = this.newId();
      const now = this.ledger.timestamp();
      const newWins = target ? incomingMemoryWins(target.source, input.source) : true;
      const tags = [...new Set((input.tags ?? []).map((t: string): string => t.trim()).filter((t: string): boolean => t.length > 0))].sort();
      this.ledger.db
        .prepare(
          `INSERT INTO memories (id, project_id, scope, goal_id, kind, subject_json, tags_json, statement, source, confidence,
             evidence_json, superseded_by, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`
        )
        .run(
          id,
          input.projectId,
          input.scope,
          goalId,
          input.kind,
          input.subject ? canonicalJson(input.subject) : null,
          canonicalJson(tags),
          statement,
          input.source,
          input.confidence ?? null,
          canonicalJson(input.evidence ?? []),
          target && !newWins ? target.id : null,
          now,
          now
        );
      if (target && newWins) {
        this.ledger.db
          .prepare(`UPDATE memories SET superseded_by = ?, updated_at = ? WHERE id = ? AND project_id = ?`)
          .run(id, now, target.id, input.projectId);
      }
      if (goalId) {
        this.ledger.appendEvent({
          projectId: input.projectId,
          goalId,
          kind: 'memory.linked',
          payload: { memoryId: id, kind: input.kind, supersedes: target?.id ?? null },
          participantId: ctx.participantId ?? null,
          provenance: ctx.provenance ?? null,
        });
      }
      const memory = this.require(input.projectId, id);
      const superseded = target ? (newWins ? this.require(input.projectId, target.id) : memory) : null;
      return { memory, superseded, conflict: target !== null && !newWins };
    });
    return run();
  }

  retire(projectId: string, memoryId: string): Memory {
    this.ledger.assertLedger();
    const m = this.require(projectId, memoryId);
    if (m.status === 'retired') return m;
    this.ledger.db
      .prepare(`UPDATE memories SET status = 'retired', updated_at = ? WHERE id = ? AND project_id = ?`)
      .run(this.ledger.timestamp(), memoryId, projectId);
    return this.require(projectId, memoryId);
  }

  /** Structured query, ranked (see `rankMemories`). Superseded and retired memories are excluded by default. */
  query(projectId: string, q: MemoryQuery = {}): { memories: Memory[]; total: number } {
    this.ledger.assertLedger();
    const clauses: string[] = ['project_id = ?'];
    const params: unknown[] = [projectId];
    if (q.scope !== undefined) {
      clauses.push('scope = ?');
      params.push(q.scope);
    }
    if (q.goalId !== undefined) {
      clauses.push('goal_id = ?');
      params.push(q.goalId);
    }
    if (q.kind !== undefined) {
      clauses.push('kind = ?');
      params.push(q.kind);
    }
    if (q.includeRetired !== true) clauses.push(`status = 'active'`);
    if (q.includeSuperseded !== true) clauses.push('superseded_by IS NULL');
    const rows = this.ledger.db.prepare(`SELECT * FROM memories WHERE ${clauses.join(' AND ')}`).all(...params) as MemoryRow[];
    let memories = rows.map(memoryRowToMemory);
    const wanted = (q.tags ?? []).filter((t: string): boolean => t.length > 0);
    if (wanted.length > 0) memories = memories.filter((m: Memory): boolean => m.tags.some((t: string): boolean => wanted.includes(t)));
    const ranked = rankMemories(memories);
    const limit = q.limit !== undefined ? Math.max(0, Math.floor(q.limit)) : ranked.length;
    return { memories: ranked.slice(0, limit), total: ranked.length };
  }

  /** The memories a goal's briefing considers: this goal's + the project's (active, not superseded). */
  forGoal(projectId: string, goalId: string): Memory[] {
    const goalMemories = this.query(projectId, { scope: 'goal', goalId }).memories;
    const projectMemories = this.query(projectId, { scope: 'project' }).memories;
    return rankMemories([...goalMemories, ...projectMemories]);
  }

  /**
   * Conflicts to surface: memories that were written AFTER the memory that beat them (the new write
   * lost to a `user_said`), within this goal + the project. Ordered newest first, then by id.
   */
  conflictsForGoal(projectId: string, goalId: string): Array<{ loser: Memory; winner: Memory }> {
    // Write order is the rowid order (inserts only; an import re-inserts in exported rowid order).
    const rows = this.ledger.db
      .prepare(
        `SELECT l.* FROM memories l
         JOIN memories w ON w.id = l.superseded_by AND w.project_id = l.project_id
         WHERE l.project_id = ? AND l.status = 'active' AND w.superseded_by IS NULL AND l.rowid > w.rowid
           AND (l.scope = 'project' OR (l.scope = 'goal' AND l.goal_id = ?))
         ORDER BY l.rowid DESC`
      )
      .all(projectId, goalId) as MemoryRow[];
    const out: Array<{ loser: Memory; winner: Memory }> = [];
    for (const row of rows) {
      const loser = memoryRowToMemory(row);
      const winner = loser.supersededBy ? this.get(projectId, loser.supersededBy) : null;
      if (winner) out.push({ loser, winner });
    }
    return out;
  }
}

/** Narrowing helper for tool inputs. */
export function isMemorySubjectKind(value: unknown): value is MemorySubjectKind {
  return typeof value === 'string' && (MEMORY_SUBJECT_KINDS as readonly string[]).includes(value);
}
