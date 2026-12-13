/**
 * S-393: the goal report — one JSON document per goal run, written under the run dir
 * (`~/.signals-and-sorcery/runs/<runId>/goal-report.json`) and the runner's `--out` dir.
 *
 * Serialised with a fixed key order (the order this module builds it in), so two runs of the same trace against the
 * same door answers produce the same bytes except for the timestamps `normalizeReport` blanks.
 */
import type { OutcomeVerdict } from '../../src/shared/types/outcome.types';
import type { SelfVerifyAudit } from './audit';
import type { CollateralReport } from './collateral';
import type { DriverStatus } from './drivers/types';
import type { BudgetCheck, EnvelopeCheck, GoalScore, SelfVerifyAgreement } from './scoring';

export const REPORT_FORMAT = 'sas-goal-report' as const;
export const REPORT_VERSION = 1 as const;

export interface PreflightReport {
  ok: boolean;
  reachable: boolean;
  /** `/whoami`: who the harness is to the door. */
  actor: { participantId: string; kind: string; surface: string; verified: boolean } | null;
  auth: string | null;
  intentLogDurable: boolean | null;
  streamId: string | null;
  /** Tools the runner needs that the app does not register (an app older than the M0 stack). */
  missingTools: string[];
  problems: string[];
}

export interface HarnessVerifyReport {
  /** `goalId`: the goal's stored outcome (it still equals the goal file's). `inline`: the agent revised the stored
   *  outcome, so the harness verified the goal file's outcome inline. */
  via: 'goalId' | 'inline' | null;
  outcomeRevisedByAgent: boolean;
  verdict: OutcomeVerdict | null;
  reason: string | null;
  summary: Record<string, number> | null;
  clauses: Array<{ label: string; kind: string; mode: string; status: string; reason?: string }>;
  error: string | null;
}

export interface GoalReport {
  format: typeof REPORT_FORMAT;
  version: typeof REPORT_VERSION;
  goal: { id: string; title: string; sentence: string; tags: string[]; file: string; sha256: string };
  driver: { name: string; realTokens: boolean; status: DriverStatus; detail: string | null; calls: number; turns: number; costUsd: number | null };
  ids: { goalId: string | null; runId: string | null; projectId: string | null; runDir: string | null };
  timing: { startedAt: string; endedAt: string; wallClockMs: number };
  preflight: PreflightReport;
  setup: { mounted: string | null; seedCalls: number; error: string | null };
  validity: { valid: boolean; reasons: string[] };
  score: GoalScore;
  scoreReasons: string[];
  harnessVerify: HarnessVerifyReport;
  selfVerify: SelfVerifyAudit & { agreement: SelfVerifyAgreement; overclaimed: boolean };
  budgets: BudgetCheck;
  collateral: CollateralReport;
  events: EnvelopeCheck;
  runEnd: { status: string | null; error: string | null };
}

export function serializeReport(report: GoalReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

/** The report with its wall-clock fields blanked (for "same trace → same report" comparisons). */
export function normalizeReport(report: GoalReport): GoalReport {
  return {
    ...report,
    timing: { startedAt: '', endedAt: '', wallClockMs: 0 },
    budgets: { ...report.budgets, wallClock: { ...report.budgets.wallClock, usedMs: 0 } },
  };
}
