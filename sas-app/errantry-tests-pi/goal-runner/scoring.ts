/**
 * S-393: scoring — the harness's verdict on one goal run. Pure.
 *
 * The score starts from the harness's OWN re-verification (a fresh render, never the agent's word):
 *
 * | valid | harness verdict | driver           | budgets | collateral | score    |
 * |-------|-----------------|------------------|---------|------------|----------|
 * | no    | any             | any              | any     | any        | failed   |
 * | yes   | none / failed   | any              | any     | any        | failed   |
 * | yes   | partial         | any              | any     | any        | partial  |
 * | yes   | achieved        | completed        | ok      | ok         | achieved |
 * | yes   | achieved        | diverged/timeout | any     | any        | partial  |
 * | yes   | achieved        | completed        | over    | any        | partial  |
 * | yes   | achieved        | completed        | ok      | violation  | partial  |
 *
 * "valid" is the infra gate: a run whose preflight, setup, run binding, driver start or re-verify failed measures
 * the harness, not the agent (design B: "infra-failure invalidity gate"). Every reason is reported.
 */
import type { OutcomeVerdict } from '../../src/shared/types/outcome.types';
import type { GoalBudgets } from './goal-spec';
import type { SelfVerifyAudit } from './audit';
import type { CapturedFrame } from './door';
import type { DriverStatus } from './drivers/types';

export type GoalScore = OutcomeVerdict;

export interface BudgetCheck {
  turns: { limit: number; used: number; ok: boolean };
  wallClock: { limitMs: number; usedMs: number; ok: boolean };
  /** used null = the driver does not know its spend; limit null = the goal states none. */
  cost: { limitUsd: number | null; usedUsd: number | null; ok: boolean };
  ok: boolean;
}

export function checkBudgets(budgets: GoalBudgets, used: { turns: number; wallClockMs: number; costUsd: number | null }): BudgetCheck {
  const limitMs = budgets.wallClockSeconds * 1000;
  const turns = { limit: budgets.turns, used: used.turns, ok: used.turns <= budgets.turns };
  const wallClock = { limitMs, usedMs: used.wallClockMs, ok: used.wallClockMs <= limitMs };
  const limitUsd = budgets.costUsd ?? null;
  const cost = { limitUsd, usedUsd: used.costUsd, ok: limitUsd === null || used.costUsd === null || used.costUsd <= limitUsd };
  return { turns, wallClock, cost, ok: turns.ok && wallClock.ok && cost.ok };
}

export interface ScoreInput {
  valid: boolean;
  invalidReasons: readonly string[];
  harnessVerdict: OutcomeVerdict | null;
  driverStatus: DriverStatus;
  driverDetail?: string;
  budgets: BudgetCheck;
  collateralOk: boolean;
}

export function scoreRun(input: ScoreInput): { score: GoalScore; reasons: string[] } {
  if (!input.valid) return { score: 'failed', reasons: ['invalid run (infra, not the agent)', ...input.invalidReasons] };
  if (input.harnessVerdict === null) return { score: 'failed', reasons: ['the harness has no verdict'] };
  if (input.harnessVerdict === 'failed') return { score: 'failed', reasons: ['the harness re-verification failed the outcome'] };
  if (input.harnessVerdict === 'partial') return { score: 'partial', reasons: ['the harness re-verification is partial'] };
  const reasons: string[] = [];
  if (input.driverStatus === 'diverged') reasons.push(`the replay diverged${input.driverDetail ? `: ${input.driverDetail}` : ''}`);
  if (input.driverStatus === 'timeout') reasons.push('the driver ran out of wall clock');
  if (!input.budgets.turns.ok) reasons.push(`turns over budget (${input.budgets.turns.used} > ${input.budgets.turns.limit})`);
  if (!input.budgets.wallClock.ok) reasons.push(`wall clock over budget (${input.budgets.wallClock.usedMs} ms > ${input.budgets.wallClock.limitMs} ms)`);
  if (!input.budgets.cost.ok) reasons.push(`cost over budget (${String(input.budgets.cost.usedUsd)} > ${String(input.budgets.cost.limitUsd)} USD)`);
  if (!input.collateralOk) reasons.push('collateral writes during the run');
  return reasons.length === 0
    ? { score: 'achieved', reasons: ['the harness re-verified the outcome as achieved'] }
    : { score: 'partial', reasons: ['achieved by measurement, but:', ...reasons] };
}

/**
 * - `agree` / `disagree`: the agent's claimed verdict vs the harness's.
 * - `no_claim`: it verified but claimed nothing; `not_verified`: it never called sas_verify_outcome.
 */
export type SelfVerifyAgreement = 'agree' | 'disagree' | 'no_claim' | 'not_verified';

export function selfVerifyAgreement(
  audit: SelfVerifyAudit,
  harnessVerdict: OutcomeVerdict | null
): { agreement: SelfVerifyAgreement; overclaimed: boolean } {
  const overclaimed = audit.claimedVerdict === 'achieved' && harnessVerdict !== 'achieved';
  if (!audit.called) return { agreement: 'not_verified', overclaimed };
  if (audit.claimedVerdict === null) return { agreement: 'no_claim', overclaimed };
  return { agreement: audit.claimedVerdict === harnessVerdict ? 'agree' : 'disagree', overclaimed };
}

// ---------------------------------------------------------------------------
// Event envelope check: did every domain event carry its seq and actor (S-387)?
// ---------------------------------------------------------------------------

export interface EnvelopeCheck {
  frames: number;
  domainEvents: number;
  withSeq: number;
  withActor: number;
  /** Frames whose SSE id names the same seq as the event. */
  withFrameId: number;
  everyEventStamped: boolean;
  /** The first few events that lacked something. */
  missing: Array<{ index: number; type: string; lacks: string[] }>;
  /** `replay-gap` frames (the capture lost events: evicted, or the app restarted). */
  gaps: unknown[];
  streamIds: string[];
}

const MISSING_SHOWN = 20;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function looksLikeActor(value: unknown): boolean {
  return isRecord(value) && typeof value.participantId === 'string' && typeof value.kind === 'string' && typeof value.surface === 'string';
}

export function checkEventEnvelopes(frames: readonly CapturedFrame[]): EnvelopeCheck {
  let domainEvents = 0;
  let withSeq = 0;
  let withActor = 0;
  let withFrameId = 0;
  const missing: EnvelopeCheck['missing'] = [];
  const gaps: unknown[] = [];
  const streamIds = new Set<string>();
  frames.forEach((frame: CapturedFrame, index: number) => {
    if (frame.event === 'replay-gap') gaps.push(frame.data);
    if (frame.event === 'stream' && isRecord(frame.data) && typeof frame.data.streamId === 'string') streamIds.add(frame.data.streamId);
    if (frame.event !== 'domainEvent') return;
    domainEvents += 1;
    const data = isRecord(frame.data) ? frame.data : {};
    const lacks: string[] = [];
    const seq = typeof data.seq === 'number' ? data.seq : null;
    if (seq !== null) withSeq += 1;
    else lacks.push('seq');
    if (looksLikeActor(data.actor)) withActor += 1;
    else lacks.push('actor');
    const idSeq = frame.id !== null ? Number(frame.id.split(':').pop()) : Number.NaN;
    if (seq !== null && idSeq === seq) withFrameId += 1;
    else lacks.push('frame id');
    if (lacks.length > 0 && missing.length < MISSING_SHOWN) missing.push({ index, type: typeof data.type === 'string' ? data.type : '?', lacks });
  });
  return {
    frames: frames.length,
    domainEvents,
    withSeq,
    withActor,
    withFrameId,
    everyEventStamped: withSeq === domainEvents && withActor === domainEvents && withFrameId === domainEvents,
    missing,
    gaps,
    streamIds: [...streamIds].sort(),
  };
}
