/**
 * Row shapes of the goal ledger's tables (created by goal-ledger-schema.ts, the S-388 migration 096 shape), as the
 * goal store, memory store and core goal fold read them. Moved here from the retired music database's row types
 * (music-engine/types/database.ts).
 */

/** S-388: the goal ledger's materialised head — one row per goal (see goal-reducer.ts). */
export interface GoalRow {
  id: string;
  project_id: string;
  title: string;
  brief: string;
  origin: string;
  status: string;
  status_reason: string | null;
  parent_goal_id: string | null;
  outcome_json: string | null;
  outcome_version: number;
  thresholds_version: string | null;
  head_seq: number;
  park_note: string | null;
  pinned_checkpoint_ids_json: string;
  blockers_json: string;
  created_at: string;
  updated_at: string;
}

/** S-388: one append-only goal ledger event. */
export interface GoalEventRow {
  seq: number;
  goal_id: string;
  project_id: string;
  kind: string;
  payload_json: string;
  participant_id: string | null;
  provenance: string | null;
  actor_json: string | null;
  run_id: string | null;
  source: string;
  synced: number;
  created_at: string;
}

/** S-388: a goal's claim on a scene / track / the project (derived from its events). */
export interface GoalScopeClaimRow {
  goal_id: string;
  project_id: string;
  scope_kind: string;
  scope_id: string;
  mode: string;
  claimed_seq: number;
  created_at: string;
  released_at: string | null;
}

/** S-388: a goal- or project-scoped memory. */
export interface MemoryRow {
  id: string;
  project_id: string;
  scope: string;
  goal_id: string | null;
  kind: string;
  subject_json: string | null;
  tags_json: string;
  statement: string;
  source: string;
  confidence: number | null;
  evidence_json: string;
  superseded_by: string | null;
  status: string;
  created_at: string;
  updated_at: string;
}
