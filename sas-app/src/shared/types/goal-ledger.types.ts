/**
 * The goal ledger's vocabulary (S-388, Chat-to-DAW M0 track E; migration 096).
 *
 * A goal is the user's words plus an outcome spec, with decisions, blockers, scope claims and
 * memories hanging off it. The append-only `goal_events` log is the truth; the `goals` row is a
 * pure fold of it (see `src/main/services/goals/goal-reducer.ts`).
 *
 * The outcome spec itself (`outcome-1`) is owned by S-389 (`outcome.types.ts`); the ledger stores
 * it opaquely and checks only the envelope `{ version: string, clauses: unknown[] }`.
 */

export const GOAL_ORIGINS = ['chat', 'ui-inferred', 'cli', 'harness', 'participant'] as const;
export type GoalOrigin = (typeof GOAL_ORIGINS)[number];

export const GOAL_STATUSES = ['proposed', 'active', 'paused', 'blocked', 'achieved', 'abandoned'] as const;
export type GoalStatus = (typeof GOAL_STATUSES)[number];

/** Statuses a goal is being worked in: only these resolve as "the current goal" or hold live claims. */
export const LIVE_GOAL_STATUSES: readonly GoalStatus[] = ['active', 'blocked'];

export const GOAL_EVENT_SOURCES = ['local', 'remote', 'harness'] as const;
export type GoalEventSource = (typeof GOAL_EVENT_SOURCES)[number];

/** Typed blockers (README appendix E). */
export const GOAL_BLOCKER_KINDS = [
  'consent_pending',
  'missing_plugin',
  'quota',
  'engine_unreachable',
  'needs_user_choice',
] as const;
export type GoalBlockerKind = (typeof GOAL_BLOCKER_KINDS)[number];

export interface GoalBlocker {
  kind: GoalBlockerKind;
  detail: string;
}

export const SCOPE_KINDS = ['scene', 'track', 'project'] as const;
export type ScopeKind = (typeof SCOPE_KINDS)[number];

export const CLAIM_MODES = ['shared', 'exclusive'] as const;
export type ClaimMode = (typeof CLAIM_MODES)[number];

/**
 * Event kinds the reducer folds. Unknown kinds (a later milestone's `run.*`, `goal.observed`, …)
 * are accepted by the log and advance only `head_seq` / `updated_at`.
 */
export const GOAL_EVENT_KINDS = [
  'goal.created',
  'goal.updated',
  'outcome.revised',
  'goal.activated',
  'goal.parked',
  'goal.abandoned',
  'goal.achieved',
  'decision.recorded',
  'memory.linked',
  'verdict.recorded',
  'blocker.set',
  'blocker.cleared',
  'scope.claimed',
  'scope.released',
] as const;
export type GoalEventKind = (typeof GOAL_EVENT_KINDS)[number];

/** The outcome envelope the ledger checks (S-389's `outcome-1` lives inside it, opaque here). */
export interface OutcomeEnvelope {
  version: string;
  clauses: unknown[];
}

/** `outcome.revised` stores the clause diff beside the full new outcome. */
export interface OutcomeClauseDiff {
  added: unknown[];
  removed: unknown[];
  /** Clauses that carry a string `id` and changed content under it. */
  changed: Array<{ id: string; from: unknown; to: unknown }>;
}

/** A typed decision (README appendix E). */
export interface GoalDecision {
  choice: string;
  alternatives: string[];
  why: string;
  evidence: unknown[];
  by: string;
}

/** The materialised head of one goal (the `goals` row, camel-cased). */
export interface GoalHead {
  id: string;
  projectId: string;
  title: string;
  brief: string;
  origin: GoalOrigin;
  status: GoalStatus;
  statusReason: string | null;
  parentGoalId: string | null;
  /** Canonical JSON of the outcome envelope, or null before one is set. */
  outcomeJson: string | null;
  outcomeVersion: number;
  thresholdsVersion: string | null;
  headSeq: number;
  parkNote: string | null;
  /** Canonical JSON array of checkpoint ids (sorted, unique). */
  pinnedCheckpointIdsJson: string;
  /** Canonical JSON array of `GoalBlocker`s (sorted by kind). */
  blockersJson: string;
  createdAt: string;
  updatedAt: string;
}

export interface GoalScopeClaim {
  goalId: string;
  projectId: string;
  scopeKind: ScopeKind;
  scopeId: string;
  mode: ClaimMode;
  claimedSeq: number;
  createdAt: string;
  releasedAt: string | null;
}

/** One `goal_events` row with its payload parsed. */
export interface GoalEventRecord {
  seq: number;
  goalId: string;
  projectId: string;
  kind: string;
  payload: unknown;
  participantId: string | null;
  provenance: string | null;
  actor: unknown;
  runId: string | null;
  source: GoalEventSource;
  createdAt: string;
}

// ── Memories ────────────────────────────────────────────────────────────

export const MEMORY_SCOPES = ['goal', 'project', 'producer', 'room'] as const;
export type MemoryScope = (typeof MEMORY_SCOPES)[number];
/** M0 writes only these; producer (M2) and room (M3) are later milestones. */
export const WRITABLE_MEMORY_SCOPES: readonly MemoryScope[] = ['goal', 'project'];

export const MEMORY_KINDS = ['fact', 'preference', 'know_how', 'rejected_option', 'constraint'] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

export const MEMORY_SOURCES = ['user_said', 'user_action', 'brain_inferred', 'verifier'] as const;
export type MemorySource = (typeof MEMORY_SOURCES)[number];

export const MEMORY_STATUSES = ['active', 'retired'] as const;
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

export const MEMORY_SUBJECT_KINDS = ['project', 'scene', 'track', 'plugin', 'goal', 'other'] as const;
export type MemorySubjectKind = (typeof MEMORY_SUBJECT_KINDS)[number];

/** What a memory is about. `id` is a DB id for scene / track / goal subjects (remapped on import). */
export interface MemorySubject {
  kind: MemorySubjectKind;
  id?: string;
  name?: string;
}

export interface Memory {
  id: string;
  projectId: string;
  scope: MemoryScope;
  goalId: string | null;
  kind: MemoryKind;
  subject: MemorySubject | null;
  tags: string[];
  statement: string;
  source: MemorySource;
  confidence: number | null;
  evidence: unknown[];
  supersededBy: string | null;
  status: MemoryStatus;
  createdAt: string;
  updatedAt: string;
}
