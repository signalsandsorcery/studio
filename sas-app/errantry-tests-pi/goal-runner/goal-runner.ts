/**
 * S-393 (Chat-to-DAW M0, track B): the goal runner v0 — Errantry's evolution from "can an agent find the tool" to
 * "did the agent achieve the user's outcome, measured".
 *
 * Per goal (design B, "Harness = evolve Errantry"; M0 has no sas-mir ping and no eval-tier headroom check):
 *  1. refuse a real-token driver without its env flag, before touching the app;
 *  2. preflight: the door answers (`/health`), who the harness is (`/whoami`, auth mode), the M0 tools exist;
 *  3. setup: mount the goal's project through the Errantry bridge (blank or a fixture), run its LLM-less seed;
 *  4. `goal_create { origin: 'harness' }` with the sentence verbatim and the goal's outcome, then `run_start` bound to
 *     it;
 *  5. record: the event stream from the run's start position (`?since=`, SSE replay ids) and, afterwards, the
 *     intent log after the run opened (`/intents?since=`);
 *  6. ACT: the driver works the goal through the agent door (every call bound to the run by `X-SAS-Run-Id`);
 *  7. self-verify audit: did the agent call `sas_verify_outcome`, what did it claim;
 *  8. the harness RE-VERIFIES independently with a fresh render (`sas_verify_outcome { goalId, render: true }`;
 *     inline with the goal file's outcome if the agent revised the stored one);
 *  9. score (scoring.ts), selfVerifyAgreement, turns, cost, collateral (the intent-log diff), the envelope check;
 * 10. `run_end`, then the JSON report (and the recorded trace and the captured events) under the run dir.
 * The harness's own calls never carry the run id; the agent's always do.
 */
import * as fs from 'fs';
import * as path from 'path';

import { canonicalJson } from '../../src/main/services/goals/canonical-json';
import type { OutcomeVerdict } from '../../src/shared/types/outcome.types';
import { auditSelfVerify, VERIFY_TOOL } from './audit';
import type { FixtureBridge } from './bridge';
import { detectCollateral, type CollateralReport } from './collateral';
import type { CapturedFrame, Door, EventCapture, ExecuteResult, IntentRow, ManifestTool, ToolResult } from './door';
import { DriverRefusedError } from './drivers/guard';
import { AgentDoor, type Driver, type DriverResult } from './drivers/types';
import type { LoadedGoal } from './goal-spec';
import { normalizeReport, REPORT_FORMAT, REPORT_VERSION, serializeReport, type GoalReport, type HarnessVerifyReport, type PreflightReport } from './report';
import { checkBudgets, checkEventEnvelopes, scoreRun, selfVerifyAgreement } from './scoring';
import { serializeTrace } from './trace';

/** The tools the runner itself calls (the M0 stack: S-388 goals, S-389 verifier, S-392 runs). */
export const REQUIRED_TOOLS = ['goal_create', 'goal_show', 'run_start', 'run_get', 'run_end', VERIFY_TOOL] as const;

const INTENT_PAGE = 1000;

export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: (): number => Date.now() };

export interface RunGoalDeps {
  door: Door;
  driver: Driver;
  /** null = do not mount; the goal runs in the project the app has bound. */
  bridge: FixtureBridge | null;
  clock?: Clock;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  /** Extra copy of the report, trace and events, under `<outDir>/<goal id>/`. */
  outDir?: string | null;
  /** Write into the app's run dir when it exists on this machine (default true). */
  writeToRunDir?: boolean;
  /** How long the event capture waits for frames still in flight before it stops (default 300 ms). */
  settleMs?: number;
}

export interface GoalRunOutcome {
  report: GoalReport;
  /** The agent's calls as a replayable trace (null when the driver never ran). */
  traceText: string | null;
  frames: CapturedFrame[];
  written: string[];
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resultError(out: ExecuteResult): string {
  return out.result?.error ?? out.result?.message ?? out.error ?? 'no result';
}

function changes(result: ToolResult | null): Record<string, unknown> {
  return result !== null && isRecord(result.changes) ? result.changes : {};
}

/** Every intent after `since` (oldest first), paging through the door. */
export async function intentsAfter(door: Door, since: number): Promise<IntentRow[]> {
  const out: IntentRow[] = [];
  let cursor = since;
  for (;;) {
    const page = await door.intents({ since: cursor, limit: INTENT_PAGE, project: 'all' });
    out.push(...page);
    if (page.length < INTENT_PAGE) return out;
    cursor = page[page.length - 1].seq;
  }
}

/** The seq of one intent (by id), paging from the start of the log; null when the log does not hold it. */
export async function findIntentSeq(door: Door, intentId: string): Promise<number | null> {
  let cursor = 0;
  for (;;) {
    const page = await door.intents({ since: cursor, limit: INTENT_PAGE, project: 'all' });
    const hit = page.find((r: IntentRow) => r.intentId === intentId);
    if (hit) return hit.seq;
    if (page.length < INTENT_PAGE) return null;
    cursor = page[page.length - 1].seq;
  }
}

async function preflight(door: Door): Promise<{ report: PreflightReport; manifest: Map<string, ManifestTool> }> {
  const report: PreflightReport = {
    ok: false,
    reachable: false,
    actor: null,
    auth: null,
    intentLogDurable: null,
    streamId: null,
    missingTools: [],
    problems: [],
  };
  const manifest = new Map<string, ManifestTool>();
  const health = await door.health();
  report.reachable = health.ok;
  if (!health.ok) {
    report.problems.push(`the door at ${door.url} does not answer /health (${health.error ?? `HTTP ${health.status}`}); is the app running?`);
    return { report, manifest };
  }
  try {
    const who = await door.whoami();
    report.actor = { participantId: who.actor.participantId, kind: who.actor.kind, surface: who.actor.surface, verified: who.actor.verified };
    report.auth = who.auth;
    report.intentLogDurable = who.intentLogDurable;
    report.streamId = who.streamId;
    if (who.auth === 'strict' && !who.actor.verified) report.problems.push('the door is in strict auth mode and the harness has no valid token (SAS_API_TOKEN or api.json)');
  } catch (err: unknown) {
    report.problems.push(`/whoami: ${errMsg(err)}`);
  }
  try {
    for (const tool of await door.actions()) manifest.set(tool.name, tool);
    report.missingTools = REQUIRED_TOOLS.filter((t: string) => !manifest.has(t));
    if (report.missingTools.length > 0) report.problems.push(`the app does not register ${report.missingTools.join(', ')} (an app without the M0 stack)`);
  } catch (err: unknown) {
    report.problems.push(`/actions: ${errMsg(err)}`);
  }
  report.ok = report.problems.length === 0;
  return { report, manifest };
}

function emptyHarnessVerify(error: string | null): HarnessVerifyReport {
  return { via: null, outcomeRevisedByAgent: false, verdict: null, reason: null, summary: null, clauses: [], error };
}

const VERDICTS: ReadonlySet<string> = new Set(['achieved', 'partial', 'failed']);

function readVerification(result: ToolResult | null, via: 'goalId' | 'inline', revised: boolean): HarnessVerifyReport {
  const c = changes(result);
  const verdict = typeof c.verdict === 'string' && VERDICTS.has(c.verdict) ? (c.verdict as OutcomeVerdict) : null;
  const summary: Record<string, number> = {};
  if (isRecord(c.summary)) for (const [k, v] of Object.entries(c.summary)) if (typeof v === 'number') summary[k] = v;
  const clauses = Array.isArray(c.clauses)
    ? c.clauses.filter(isRecord).map((cl: Record<string, unknown>) => ({
        label: String(cl.label ?? ''),
        kind: String(cl.kind ?? ''),
        mode: String(cl.mode ?? ''),
        status: String(cl.status ?? ''),
        ...(typeof cl.reason === 'string' ? { reason: cl.reason } : {}),
      }))
    : [];
  return {
    via,
    outcomeRevisedByAgent: revised,
    verdict,
    reason: typeof c.reason === 'string' ? c.reason : null,
    summary,
    clauses,
    error: verdict === null ? 'the verify result carried no verdict' : null,
  };
}

/** The independent re-verification: the goal's stored outcome when the agent left it alone, else the file's inline. */
async function reverify(door: Door, goal: LoadedGoal, goalId: string, harnessIntents: Set<string>): Promise<HarnessVerifyReport> {
  const shown = await door.execute('goal_show', { goal: goalId, events: 1 });
  if (shown.result === null || !shown.result.success) return emptyHarnessVerify(`goal_show: ${resultError(shown)}`);
  const goalView = changes(shown.result).goal;
  const stored = isRecord(goalView) ? goalView.outcome : undefined;
  const revised = canonicalJson(stored ?? null) !== canonicalJson(goal.spec.outcome);
  const params: Record<string, unknown> = revised ? { outcome: goal.spec.outcome, render: true } : { goalId, render: true };
  const out = await door.execute(VERIFY_TOOL, params);
  if (out.intentId) harnessIntents.add(out.intentId);
  if (out.result === null || !out.result.success) {
    return { ...emptyHarnessVerify(`${VERIFY_TOOL}: ${resultError(out)}`), via: revised ? 'inline' : 'goalId', outcomeRevisedByAgent: revised };
  }
  return readVerification(out.result, revised ? 'inline' : 'goalId', revised);
}

function runEndStatus(driver: DriverResult): 'completed' | 'failed' | 'aborted' {
  if (driver.status === 'completed') return 'completed';
  if (driver.status === 'timeout') return 'aborted';
  return 'failed';
}

function writeArtifacts(dir: string, report: GoalReport, traceText: string | null, frames: readonly CapturedFrame[]): string[] {
  fs.mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  const put = (name: string, text: string): void => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, text);
    written.push(file);
  };
  put('goal-report.json', serializeReport(report));
  if (traceText !== null) put('goal-trace.json', traceText);
  put('goal-events.jsonl', frames.map((f: CapturedFrame) => JSON.stringify(f)).join('\n') + (frames.length > 0 ? '\n' : ''));
  return written;
}

/** Run one goal end to end. Never throws for an agent or app failure: those are in the report. */
export async function runGoal(goal: LoadedGoal, deps: RunGoalDeps): Promise<GoalRunOutcome> {
  const clock = deps.clock ?? systemClock;
  const env = deps.env ?? process.env;
  const log = deps.log ?? ((): void => undefined);
  const door = deps.door;
  const driver = deps.driver;
  const startedMs = clock.now();
  const invalid: string[] = [];
  const harnessIntents = new Set<string>();
  const ids: GoalReport['ids'] = { goalId: null, runId: null, projectId: null, runDir: null };
  const setup: GoalReport['setup'] = { mounted: null, seedCalls: 0, error: null };
  let preflightReport: PreflightReport = { ok: false, reachable: false, actor: null, auth: null, intentLogDurable: null, streamId: null, missingTools: [], problems: [] };
  let manifest = new Map<string, ManifestTool>();
  let driverResult: DriverResult = { status: 'error', detail: 'the driver did not run', turns: 0, costUsd: null, claim: null };
  let agent: AgentDoor | null = null;
  let actMs = 0;
  let harnessVerify = emptyHarnessVerify('not reached');
  let frames: CapturedFrame[] = [];
  let intents: IntentRow[] = [];
  const runEnd: GoalReport['runEnd'] = { status: null, error: null };
  let capture: EventCapture | null = null;
  let runStartSeq: number | null = null;

  // 1. A real-token driver without its flag refuses before anything touches the app.
  let refused = false;
  try {
    driver.assertCanStart(env);
  } catch (err: unknown) {
    if (!(err instanceof DriverRefusedError)) throw err;
    refused = true;
    driverResult = { status: 'refused', detail: err.message, turns: 0, costUsd: null, claim: null };
    invalid.push(`driver refused: ${err.message}`);
  }

  if (!refused) {
    // 2. Preflight.
    const pf = await preflight(door);
    preflightReport = pf.report;
    manifest = pf.manifest;
    if (!pf.report.ok) invalid.push(...pf.report.problems.map((p: string) => `preflight: ${p}`));
  }

  if (invalid.length === 0) {
    // 3. Setup: the throwaway project, then the LLM-less seed (harness calls, never in the run).
    try {
      if (deps.bridge) {
        const name = goal.spec.setup.project.kind === 'blank' ? 'blank' : goal.spec.setup.project.name;
        const mounted = await deps.bridge.mount(name);
        setup.mounted = name;
        ids.projectId = mounted.projectId;
      }
      for (const seed of goal.spec.setup.seed) {
        const out = await door.execute(seed.tool, seed.params);
        if (out.intentId) harnessIntents.add(out.intentId);
        setup.seedCalls += 1;
        if (out.result === null || !out.result.success) throw new Error(`seed ${seed.tool}: ${resultError(out)}`);
      }
    } catch (err: unknown) {
      setup.error = errMsg(err);
      invalid.push(`setup: ${setup.error}`);
    }
  }

  if (invalid.length === 0) {
    // 4. The goal (the sentence verbatim + the goal's outcome), and the run bound to it.
    const created = await door.execute('goal_create', {
      brief: goal.spec.sentence,
      title: goal.spec.title,
      outcome: goal.spec.outcome,
      thresholdsVersion: goal.spec.thresholdsVersion,
      origin: 'harness',
    });
    if (created.intentId) harnessIntents.add(created.intentId);
    const goalId = changes(created.result).goalId;
    if (created.result?.success !== true || typeof goalId !== 'string') invalid.push(`goal_create: ${resultError(created)}`);
    else {
      ids.goalId = goalId;
      const started = await door.execute('run_start', { goalId, label: `goal-runner ${goal.spec.id} (${driver.name})` });
      if (started.intentId) harnessIntents.add(started.intentId);
      const c = changes(started.result);
      if (started.result?.success !== true || typeof c.runId !== 'string') invalid.push(`run_start: ${resultError(started)}`);
      else {
        ids.runId = c.runId;
        ids.runDir = typeof c.dir === 'string' ? c.dir : null;
        const run = changes((await door.execute('run_get', { runId: c.runId })).result).run;
        const runProject = isRecord(run) && typeof run.projectId === 'string' ? run.projectId : null;
        if (ids.projectId !== null && runProject !== null && runProject !== ids.projectId) {
          invalid.push(`setup: the run is bound to project ${runProject}, the mounted project is ${ids.projectId}`);
        }
        ids.projectId = ids.projectId ?? runProject;
        // 5. Record: the stream from the run's start position; the intent log from the run_start intent.
        try {
          capture = await door.openEvents({
            ...(typeof c.streamPositionAtStart === 'string' ? { since: c.streamPositionAtStart } : {}),
            settleMs: deps.settleMs ?? 300,
          });
        } catch (err: unknown) {
          invalid.push(`events: ${errMsg(err)}`);
        }
        try {
          runStartSeq = started.intentId ? await findIntentSeq(door, started.intentId) : null;
          if (runStartSeq === null) invalid.push('intents: the run_start intent is not in the intent log');
        } catch (err: unknown) {
          invalid.push(`intents: ${errMsg(err)}`);
        }
      }
    }
  }

  if (invalid.length === 0 && ids.goalId !== null && ids.runId !== null) {
    // 6. ACT.
    agent = new AgentDoor(door, ids.runId, ids.goalId, goal.spec.id, driver.userAgent);
    const controller = new AbortController();
    const wallClockMs = goal.spec.budgets.wallClockSeconds * 1000;
    const timer = setTimeout(() => controller.abort(), wallClockMs);
    const actStart = clock.now();
    try {
      driverResult = await driver.run({
        goal,
        goalId: ids.goalId,
        runId: ids.runId,
        door,
        agent,
        signal: controller.signal,
        wallClockMs,
        env,
        log,
      });
    } catch (err: unknown) {
      driverResult = { status: err instanceof DriverRefusedError ? 'refused' : 'error', detail: errMsg(err), turns: 0, costUsd: null, claim: null };
    } finally {
      clearTimeout(timer);
    }
    actMs = clock.now() - actStart;
    if (driverResult.status === 'error' || driverResult.status === 'refused') invalid.push(`driver ${driverResult.status}: ${driverResult.detail ?? ''}`.trim());

    // 8. The harness re-verifies, with a fresh render.
    try {
      harnessVerify = await reverify(door, goal, ids.goalId, harnessIntents);
    } catch (err: unknown) {
      harnessVerify = emptyHarnessVerify(errMsg(err));
    }
    if (harnessVerify.error !== null) invalid.push(`re-verify: ${harnessVerify.error}`);
  }

  // 5 (cont.). Collect what was recorded.
  if (capture !== null) {
    try {
      frames = await capture.stop();
    } catch (err: unknown) {
      invalid.push(`events: ${errMsg(err)}`);
    }
  }
  if (runStartSeq !== null) {
    try {
      intents = await intentsAfter(door, runStartSeq);
    } catch (err: unknown) {
      invalid.push(`intents: ${errMsg(err)}`);
    }
  }

  // 7 + 9. Audit and score.
  const calls = agent?.calls() ?? [];
  const audit = auditSelfVerify(calls, driverResult.claim, {
    goalId: ids.goalId ?? '',
    isReadOnly: (tool: string): boolean => manifest.get(tool)?.readOnly === true,
  });
  const agreement = selfVerifyAgreement(audit, harnessVerify.verdict);
  const collateral: CollateralReport = detectCollateral({
    intents,
    runId: ids.runId ?? '',
    projectId: ids.projectId,
    harnessIntentIds: harnessIntents,
    forbidTools: goal.spec.collateral.forbidTools,
    manifest,
  });
  const budgets = checkBudgets(goal.spec.budgets, { turns: driverResult.turns, wallClockMs: actMs, costUsd: driverResult.costUsd });
  const scored = scoreRun({
    valid: invalid.length === 0,
    invalidReasons: invalid,
    harnessVerdict: harnessVerify.verdict,
    driverStatus: driverResult.status,
    ...(driverResult.detail ? { driverDetail: driverResult.detail } : {}),
    budgets,
    collateralOk: collateral.ok,
  });

  // 10. Close the run.
  if (ids.runId !== null) {
    const ended = await door.execute('run_end', { runId: ids.runId, status: runEndStatus(driverResult), note: `goal-runner score ${scored.score}` });
    runEnd.status = typeof changes(ended.result).status === 'string' ? String(changes(ended.result).status) : null;
    runEnd.error = ended.result?.success === true ? null : resultError(ended);
  }

  const endedMs = clock.now();
  const report: GoalReport = {
    format: REPORT_FORMAT,
    version: REPORT_VERSION,
    goal: {
      id: goal.spec.id,
      title: goal.spec.title,
      sentence: goal.spec.sentence,
      tags: [...goal.spec.tags],
      file: path.basename(goal.file),
      sha256: goal.sha256,
    },
    driver: {
      name: driver.name,
      realTokens: driver.realTokens,
      status: driverResult.status,
      detail: driverResult.detail ?? null,
      calls: calls.length,
      turns: driverResult.turns,
      costUsd: driverResult.costUsd,
    },
    ids,
    timing: { startedAt: new Date(startedMs).toISOString(), endedAt: new Date(endedMs).toISOString(), wallClockMs: endedMs - startedMs },
    preflight: preflightReport,
    setup,
    validity: { valid: invalid.length === 0, reasons: invalid },
    score: scored.score,
    scoreReasons: scored.reasons,
    harnessVerify,
    selfVerify: { ...audit, ...agreement },
    budgets,
    collateral,
    events: checkEventEnvelopes(frames),
    runEnd,
  };
  const traceText = agent !== null ? serializeTrace(agent.trace({ driver: driver.name, turns: driverResult.turns, claim: driverResult.claim })) : null;

  const written: string[] = [];
  if ((deps.writeToRunDir ?? true) && ids.runDir !== null && fs.existsSync(ids.runDir)) {
    try {
      written.push(...writeArtifacts(ids.runDir, report, traceText, frames));
    } catch (err: unknown) {
      log(`[goal-runner] could not write into the run dir ${ids.runDir}: ${errMsg(err)}`);
    }
  }
  if (deps.outDir) written.push(...writeArtifacts(path.join(deps.outDir, goal.spec.id), report, traceText, frames));
  log(`[goal-runner] ${goal.spec.id}: ${report.score} (${report.validity.valid ? 'valid' : 'INVALID'}; harness ${String(harnessVerify.verdict)}, agent claimed ${String(audit.claimedVerdict)})`);
  return { report, traceText, frames, written };
}

/** The comparable bytes of a report (timestamps blanked). */
export function comparableReport(report: GoalReport): string {
  return serializeReport(normalizeReport(report));
}
