/**
 * The goal ledger's reducer (S-388): goal_events → the materialised head. PURE — no I/O, no clock,
 * no randomness. Every value in the head comes from an event (timestamps included), so folding the
 * same events always yields the same head, and `goal_rebuild` reproduces the stored row byte for
 * byte (JSON columns are canonical: see canonical-json.ts).
 *
 * The reducer is total: it applies whatever the log holds. Transition rules (which status may follow
 * which, depth ≤ 2, exclusive claims) are checked by the store BEFORE an event is appended, so the log
 * only ever holds events that were valid when written. Unknown kinds (a later milestone's `run.*`)
 * advance `head_seq` / `updated_at` only.
 */

import {
  CLAIM_MODES,
  GOAL_BLOCKER_KINDS,
  GOAL_ORIGINS,
  GOAL_STATUSES,
  SCOPE_KINDS,
  type ClaimMode,
  type GoalBlocker,
  type GoalBlockerKind,
  type GoalEventRecord,
  type GoalHead,
  type GoalOrigin,
  type GoalScopeClaim,
  type GoalStatus,
  type OutcomeClauseDiff,
  type OutcomeEnvelope,
  type ScopeKind,
} from '../../../shared/types/goal-ledger.types';
import { canonicalJson, isRecord, parseJsonColumn } from './canonical-json';

export interface GoalState {
  head: GoalHead;
  /** Every claim the goal ever made, open and released, ordered by (claimedSeq, scopeKind, scopeId). */
  claims: GoalScopeClaim[];
}

// ── payload readers (tolerant: the store validated the payload when it was written) ────────────

function str(payload: unknown, key: string): string | null {
  if (!isRecord(payload)) return null;
  const v = payload[key];
  return typeof v === 'string' ? v : null;
}

function oneOf<T extends string>(value: string | null, allowed: readonly T[]): T | null {
  return value !== null && (allowed as readonly string[]).includes(value) ? (value as T) : null;
}

export function isOutcomeEnvelope(value: unknown): value is OutcomeEnvelope {
  return isRecord(value) && typeof value.version === 'string' && value.version.length > 0 && Array.isArray(value.clauses);
}

function clauseKey(clause: unknown): string {
  if (isRecord(clause) && typeof clause.id === 'string' && clause.id.length > 0) return `id:${clause.id}`;
  return `json:${canonicalJson(clause)}`;
}

/**
 * The clause diff between two outcomes. Clauses with a string `id` are matched by id (a changed
 * body is `changed`); others are matched by their canonical JSON. Order: as the clauses appear.
 */
export function computeClauseDiff(before: OutcomeEnvelope | null, after: OutcomeEnvelope): OutcomeClauseDiff {
  const oldClauses = before?.clauses ?? [];
  const oldByKey = new Map<string, unknown>();
  for (const c of oldClauses) oldByKey.set(clauseKey(c), c);
  const newByKey = new Map<string, unknown>();
  for (const c of after.clauses) newByKey.set(clauseKey(c), c);

  const added: unknown[] = [];
  const changed: OutcomeClauseDiff['changed'] = [];
  for (const c of after.clauses) {
    const key = clauseKey(c);
    const prior = oldByKey.get(key);
    if (prior === undefined) {
      added.push(c);
    } else if (key.startsWith('id:') && canonicalJson(prior) !== canonicalJson(c)) {
      changed.push({ id: key.slice(3), from: prior, to: c });
    }
  }
  const removed = oldClauses.filter((c: unknown): boolean => !newByKey.has(clauseKey(c)));
  return { added, removed, changed };
}

function sortedUnique(values: string[]): string[] {
  return [...new Set(values)].sort();
}

function readBlockers(head: GoalHead): GoalBlocker[] {
  const parsed = parseJsonColumn(head.blockersJson, []);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (b: unknown): b is GoalBlocker =>
      isRecord(b) && oneOf(typeof b.kind === 'string' ? b.kind : null, GOAL_BLOCKER_KINDS) !== null && typeof b.detail === 'string'
  );
}

function writeBlockers(blockers: GoalBlocker[]): string {
  const byKind = new Map<GoalBlockerKind, GoalBlocker>();
  for (const b of blockers) byKind.set(b.kind, { kind: b.kind, detail: b.detail });
  return canonicalJson([...byKind.values()].sort((a, b) => a.kind.localeCompare(b.kind)));
}

function readPinned(head: GoalHead): string[] {
  const parsed = parseJsonColumn(head.pinnedCheckpointIdsJson, []);
  return Array.isArray(parsed) ? parsed.filter((v: unknown): v is string => typeof v === 'string') : [];
}

function sortClaims(claims: GoalScopeClaim[]): GoalScopeClaim[] {
  return [...claims].sort(
    (a, b) => a.claimedSeq - b.claimedSeq || a.scopeKind.localeCompare(b.scopeKind) || a.scopeId.localeCompare(b.scopeId)
  );
}

function releaseClaims(claims: GoalScopeClaim[], at: string, match: (c: GoalScopeClaim) => boolean): GoalScopeClaim[] {
  return claims.map((c: GoalScopeClaim): GoalScopeClaim => (c.releasedAt === null && match(c) ? { ...c, releasedAt: at } : c));
}

/** The head a `goal.created` event starts. */
function createdHead(ev: GoalEventRecord): GoalHead {
  const p = ev.payload;
  const outcome = isRecord(p) && isOutcomeEnvelope(p.outcome) ? p.outcome : null;
  return {
    id: ev.goalId,
    projectId: ev.projectId,
    title: str(p, 'title') ?? '',
    brief: str(p, 'brief') ?? '',
    origin: oneOf<GoalOrigin>(str(p, 'origin'), GOAL_ORIGINS) ?? 'cli',
    status: oneOf<GoalStatus>(str(p, 'status'), GOAL_STATUSES) ?? 'active',
    statusReason: null,
    parentGoalId: str(p, 'parentGoalId'),
    outcomeJson: outcome ? canonicalJson(outcome) : null,
    outcomeVersion: outcome ? 1 : 0,
    thresholdsVersion: str(p, 'thresholdsVersion'),
    headSeq: ev.seq,
    parkNote: null,
    pinnedCheckpointIdsJson: '[]',
    blockersJson: '[]',
    createdAt: ev.createdAt,
    updatedAt: ev.createdAt,
  };
}

/** Fold one event into a goal's state. A non-creating event with no prior state is ignored (null). */
export function applyGoalEvent(state: GoalState | null, ev: GoalEventRecord): GoalState | null {
  if (state === null) {
    if (ev.kind !== 'goal.created') return null;
    return { head: createdHead(ev), claims: [] };
  }
  if (ev.kind === 'goal.created') return state; // a duplicate create never resets a goal

  const head: GoalHead = { ...state.head, headSeq: ev.seq, updatedAt: ev.createdAt };
  let claims = state.claims;
  const p = ev.payload;

  switch (ev.kind) {
    case 'goal.updated': {
      const title = str(p, 'title');
      if (title !== null) head.title = title;
      break;
    }
    case 'outcome.revised': {
      if (isRecord(p) && isOutcomeEnvelope(p.outcome)) {
        head.outcomeJson = canonicalJson(p.outcome);
        head.outcomeVersion = state.head.outcomeVersion + 1;
      }
      const tv = str(p, 'thresholdsVersion');
      if (tv !== null) head.thresholdsVersion = tv;
      break;
    }
    case 'goal.activated':
      head.status = 'active';
      head.statusReason = null;
      break;
    case 'goal.parked': {
      head.status = 'paused';
      head.statusReason = 'parked';
      head.parkNote = str(p, 'note');
      const checkpointId = str(p, 'checkpointId');
      if (checkpointId !== null) head.pinnedCheckpointIdsJson = canonicalJson(sortedUnique([...readPinned(head), checkpointId]));
      break;
    }
    case 'goal.abandoned':
      head.status = 'abandoned';
      head.statusReason = str(p, 'reason');
      claims = releaseClaims(claims, ev.createdAt, (): boolean => true);
      break;
    case 'goal.achieved':
      head.status = 'achieved';
      head.statusReason = str(p, 'reason');
      break;
    case 'blocker.set': {
      const kind = oneOf<GoalBlockerKind>(str(p, 'kind'), GOAL_BLOCKER_KINDS);
      if (kind === null) break;
      const others = readBlockers(head).filter((b: GoalBlocker): boolean => b.kind !== kind);
      head.blockersJson = writeBlockers([...others, { kind, detail: str(p, 'detail') ?? '' }]);
      if (head.status === 'active' || head.status === 'blocked') {
        head.status = 'blocked';
        head.statusReason = kind;
      }
      break;
    }
    case 'blocker.cleared': {
      const kind = oneOf<GoalBlockerKind>(str(p, 'kind'), GOAL_BLOCKER_KINDS);
      if (kind === null) break;
      const remaining = readBlockers(head).filter((b: GoalBlocker): boolean => b.kind !== kind);
      head.blockersJson = writeBlockers(remaining);
      if (head.status === 'blocked') {
        if (remaining.length === 0) {
          head.status = 'active';
          head.statusReason = null;
        } else {
          head.statusReason = remaining[0].kind;
        }
      }
      break;
    }
    case 'scope.claimed': {
      const scopeKind = oneOf<ScopeKind>(str(p, 'scopeKind'), SCOPE_KINDS);
      const scopeId = str(p, 'scopeId');
      const mode = oneOf<ClaimMode>(str(p, 'mode'), CLAIM_MODES) ?? 'shared';
      if (scopeKind === null || scopeId === null) break;
      const open = claims.find((c) => c.releasedAt === null && c.scopeKind === scopeKind && c.scopeId === scopeId);
      if (open && open.mode === mode) break; // already held in that mode
      if (open) claims = releaseClaims(claims, ev.createdAt, (c): boolean => c === open);
      claims = [
        ...claims,
        { goalId: head.id, projectId: head.projectId, scopeKind, scopeId, mode, claimedSeq: ev.seq, createdAt: ev.createdAt, releasedAt: null },
      ];
      break;
    }
    case 'scope.released': {
      const scopeKind = oneOf<ScopeKind>(str(p, 'scopeKind'), SCOPE_KINDS);
      const scopeId = str(p, 'scopeId');
      if (scopeKind === null || scopeId === null) break;
      claims = releaseClaims(claims, ev.createdAt, (c): boolean => c.scopeKind === scopeKind && c.scopeId === scopeId);
      break;
    }
    default:
      // decision.recorded, memory.linked, verdict.recorded and unknown kinds: the log holds them;
      // the head only moves its seq / updated_at.
      break;
  }
  return { head, claims: sortClaims(claims) };
}

/** Fold a goal's events (any order: they are sorted by seq first). Null when there is no goal.created. */
export function foldGoalEvents(events: readonly GoalEventRecord[]): GoalState | null {
  const ordered = [...events].sort((a, b) => a.seq - b.seq);
  let state: GoalState | null = null;
  for (const ev of ordered) state = applyGoalEvent(state, ev);
  return state;
}

/** Fold a project's whole log into one state per goal, keyed by goal id (sorted). */
export function foldProjectEvents(events: readonly GoalEventRecord[]): Map<string, GoalState> {
  const byGoal = new Map<string, GoalEventRecord[]>();
  for (const ev of events) {
    const list = byGoal.get(ev.goalId) ?? [];
    list.push(ev);
    byGoal.set(ev.goalId, list);
  }
  const out = new Map<string, GoalState>();
  for (const goalId of [...byGoal.keys()].sort()) {
    const state = foldGoalEvents(byGoal.get(goalId) ?? []);
    if (state) out.set(goalId, state);
  }
  return out;
}

/** The goal's currently held (unreleased) claims. */
export function openClaims(state: GoalState): GoalScopeClaim[] {
  return state.claims.filter((c: GoalScopeClaim): boolean => c.releasedAt === null);
}

/** The head's blockers, parsed. */
export function headBlockers(head: GoalHead): GoalBlocker[] {
  return readBlockers(head);
}

/** The head's pinned checkpoint ids, parsed. */
export function headPinnedCheckpoints(head: GoalHead): string[] {
  return readPinned(head);
}

/** The head's outcome envelope, parsed (null when unset). */
export function headOutcome(head: GoalHead): OutcomeEnvelope | null {
  const parsed = parseJsonColumn(head.outcomeJson, null);
  return isOutcomeEnvelope(parsed) ? parsed : null;
}
