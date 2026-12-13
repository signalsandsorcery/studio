/**
 * S-389: the seam through which `sas_verify_outcome` reads a goal's outcome spec by `goalId`.
 *
 * The goal ledger is S-388 (built in parallel); this slice must not depend on it. Nothing registers
 * a resolver today, so `goalId` answers "the goal ledger is not available in this build". When the
 * ledger lands it calls `setGoalOutcomeResolver` once at boot (its outcome column holds an outcome-1
 * spec), and `sas_verify_outcome { goalId }` works with no change here.
 */

export type GoalOutcomeLookup = { ok: true; outcome: unknown } | { ok: false; reason: string };

/** Resolve a goal id (in one project) to its stored outcome-1 spec (parsed or JSON text). */
export type GoalOutcomeResolver = (goalId: string, projectId: string) => Promise<GoalOutcomeLookup>;

let resolver: GoalOutcomeResolver | null = null;

export function setGoalOutcomeResolver(next: GoalOutcomeResolver | null): void {
  resolver = next;
}

export function getGoalOutcomeResolver(): GoalOutcomeResolver | null {
  return resolver;
}

/** What `sas_verify_outcome { goalId }` hands the goal ledger after verifying (the verdict, minus measurements). */
export interface GoalVerdictRecord {
  verdict: 'achieved' | 'partial' | 'failed';
  reason: string;
  thresholdsVersion: string;
  summary: Record<string, number>;
  clauses: Array<{ label: string; kind: string; mode: string; status: string; reason?: string }>;
  /** Measurement ids that were evidence (for the briefing's pointers). */
  measurementIds: string[];
}

/** Records a goal's verdict in its ledger (wired at boot alongside the resolver). Throws on failure. */
export type GoalVerdictRecorder = (goalId: string, projectId: string, record: GoalVerdictRecord) => void;

let recorder: GoalVerdictRecorder | null = null;

export function setGoalVerdictRecorder(next: GoalVerdictRecorder | null): void {
  recorder = next;
}

export function getGoalVerdictRecorder(): GoalVerdictRecorder | null {
  return recorder;
}
