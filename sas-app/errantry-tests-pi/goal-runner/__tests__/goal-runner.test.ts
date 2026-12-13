/**
 * @jest-environment node
 *
 * S-393: the goal runner end to end against the FAKE door (no app, no engine, no LLM): every shipped goal replays to
 * a valid, scored report; replay is deterministic (same trace → same calls → same report bytes modulo timestamps);
 * the harness re-verifies independently; preflight, collateral and the envelope check reach the report.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import type { OutcomeVerdict } from '../../../src/shared/types/outcome.types';
import { ReplayDriver } from '../drivers/replay';
import type { Driver, DriverContext, DriverResult } from '../drivers/types';
import { FakeDoor, FAKE_MANIFEST, FAKE_PROJECT_ID } from '../fake-door';
import { comparableReport, runGoal, type RunGoalDeps } from '../goal-runner';
import { serializeReport } from '../report';
import { parseTrace } from '../trace';
import { fixedClock, shippedGoal, shippedGoals, shippedTrace } from './helpers';

function deps(door: FakeDoor, driver: Driver, extra: Partial<RunGoalDeps> = {}): RunGoalDeps {
  return { door, driver, bridge: null, clock: fixedClock(), env: {}, outDir: null, settleMs: 0, ...extra };
}

/** A driver that runs a function as the agent (scripted, LLM-less). */
function scripted(fn: (ctx: DriverContext) => Promise<Partial<DriverResult>>): Driver {
  return {
    name: 'scripted',
    realTokens: false,
    userAgent: 'scripted/1',
    assertCanStart: (): void => undefined,
    run: async (ctx: DriverContext): Promise<DriverResult> => ({ status: 'completed', turns: 1, costUsd: 0, claim: null, ...(await fn(ctx)) }),
  };
}

describe('every shipped goal through the replay driver', () => {
  it.each(shippedGoals().map((g) => [g.spec.id]))('%s replays to a valid, achieved report', async (id) => {
    const goal = shippedGoal(id);
    const door = new FakeDoor();
    const { report } = await runGoal(goal, deps(door, new ReplayDriver(shippedTrace(goal))));
    expect(report.validity).toEqual({ valid: true, reasons: [] });
    expect(report.score).toBe('achieved');
    expect(report.driver).toMatchObject({ name: 'replay', realTokens: false, status: 'completed', calls: shippedTrace(goal).calls.length, costUsd: 0 });
    expect(report.selfVerify).toMatchObject({ called: true, withGoalId: 1, claimedVerdict: 'achieved', agreement: 'agree', overclaimed: false });
    expect(report.harnessVerify).toMatchObject({ via: 'goalId', outcomeRevisedByAgent: false, verdict: 'achieved', error: null });
    expect(report.harnessVerify.clauses.map((c) => c.label)).toEqual(goal.spec.outcome.clauses.map((c) => c.id));
    expect(report.collateral.ok).toBe(true);
    expect(report.collateral.intents.unattributed).toBe(0);
    expect(report.events.everyEventStamped).toBe(true);
    expect(report.events.domainEvents).toBeGreaterThan(0);
    expect(report.runEnd).toEqual({ status: 'completed', error: null });
    expect(report.ids).toMatchObject({ goalId: 'goal_fake_0001', runId: 'run_fake-0001', projectId: FAKE_PROJECT_ID });
  });

  it('creates the goal from the sentence verbatim with origin harness, and binds only the agent calls to the run', async () => {
    const goal = shippedGoal('breakbeat-16-c-minor');
    const door = new FakeDoor();
    await runGoal(goal, deps(door, new ReplayDriver(shippedTrace(goal))));
    const created = door.executed.find((e) => e.action === 'goal_create');
    expect(created?.params).toEqual({ brief: 'a 16 bar break beat in C minor', title: goal.spec.title, outcome: goal.spec.outcome, thresholdsVersion: 'thresholds-v1', origin: 'harness' });
    const harness = door.executed.filter((e) => e.runId === null).map((e) => e.action);
    expect(harness).toEqual(['goal_create', 'run_start', 'run_get', 'goal_show', 'sas_verify_outcome', 'run_end']);
    const reverify = door.executed.filter((e) => e.runId === null && e.action === 'sas_verify_outcome');
    expect(reverify[0].params).toEqual({ goalId: 'goal_fake_0001', render: true });
    expect(door.executed.filter((e) => e.runId === 'run_fake-0001')).toHaveLength(shippedTrace(goal).calls.length);
  });
});

describe('replay determinism', () => {
  it('same trace → same calls → same report bytes (and the same bytes modulo timestamps on a real clock)', async () => {
    const goal = shippedGoal('house-4-bars-124-loud-clean');
    const runOnce = async (clocked: boolean): Promise<{ bytes: string; comparable: string; calls: unknown; trace: string | null }> => {
      const door = new FakeDoor();
      const out = await runGoal(goal, deps(door, new ReplayDriver(shippedTrace(goal)), clocked ? {} : { clock: undefined }));
      return { bytes: serializeReport(out.report), comparable: comparableReport(out.report), calls: door.executed, trace: out.traceText };
    };
    const a = await runOnce(true);
    const b = await runOnce(true);
    expect(b.calls).toEqual(a.calls);
    expect(b.bytes).toBe(a.bytes);
    expect(b.trace).toBe(a.trace);
    const c = await runOnce(false);
    expect(c.comparable).toBe(a.comparable);
  });

  it('the recorded trace replays to the same agent calls as the hand-written one', async () => {
    const goal = shippedGoal('stock-pack-drum-loop');
    const first = new FakeDoor();
    const out = await runGoal(goal, deps(first, new ReplayDriver(shippedTrace(goal))));
    const recorded = parseTrace(out.traceText ?? '');
    expect(recorded.ok).toBe(true);
    if (!recorded.ok) return;
    expect(recorded.trace.calls.find((c) => c.tool === 'add_sample_track')?.params).toEqual({ sampleId: '${s4_changes_samples_0_id}' });
    const second = new FakeDoor();
    await runGoal(goal, deps(second, new ReplayDriver(recorded.trace)));
    expect(second.executed).toEqual(first.executed);
  });
});

describe('the independent re-verification', () => {
  const goal = shippedGoal('waltz-8-bars-3-4-90');

  it.each<[OutcomeVerdict, string]>([
    ['partial', 'partial'],
    ['failed', 'failed'],
  ])('scores the harness verdict (%s), not the agent claim', async (verdict, score) => {
    // The agent's own verify (call 1) says achieved; the harness's fresh render (call 2) says otherwise.
    const door = new FakeDoor({ verdict: (_p, n) => (n === 1 ? 'achieved' : verdict) });
    const { report } = await runGoal(goal, deps(door, new ReplayDriver(shippedTrace(goal))));
    expect(report.score).toBe(score);
    expect(report.selfVerify).toMatchObject({ lastVerdict: 'achieved', claimedVerdict: 'achieved', agreement: 'disagree', overclaimed: true });
  });

  it('verifies the goal file outcome inline when the agent revised the stored one', async () => {
    const door = new FakeDoor();
    const driver = scripted(async (ctx) => {
      await ctx.agent.execute('goal_update', { goal: ctx.goalId, outcome: { version: 'outcome-1', clauses: [] } });
      return {};
    });
    const { report } = await runGoal(goal, deps(door, driver));
    expect(report.harnessVerify).toMatchObject({ via: 'inline', outcomeRevisedByAgent: true, verdict: 'achieved' });
    const reverify = door.executed.filter((e) => e.runId === null && e.action === 'sas_verify_outcome');
    expect(reverify[0].params).toEqual({ outcome: goal.spec.outcome, render: true });
    expect(report.selfVerify).toMatchObject({ called: false, agreement: 'not_verified' });
  });

  it('is an invalid run when the re-verify cannot run', async () => {
    const door = new FakeDoor({ failures: { goal_show: 'goal_not_found' } });
    const { report } = await runGoal(goal, deps(door, new ReplayDriver(shippedTrace(goal))));
    expect(report.validity.valid).toBe(false);
    expect(report.validity.reasons).toContain('re-verify: goal_show: goal_not_found');
    expect(report.score).toBe('failed');
  });
});

describe('preflight and setup', () => {
  const goal = shippedGoal('waltz-8-bars-3-4-90');

  it('an unreachable door is an invalid run that executes nothing', async () => {
    const door = new FakeDoor({ healthy: false });
    const { report } = await runGoal(goal, deps(door, new ReplayDriver(shippedTrace(goal))));
    expect(door.executed).toEqual([]);
    expect(report.preflight).toMatchObject({ ok: false, reachable: false });
    expect(report.validity.reasons[0]).toMatch(/does not answer \/health/);
  });

  it('an app without the M0 tools is an invalid run', async () => {
    const door = new FakeDoor({ manifest: FAKE_MANIFEST.filter((t) => t.name !== 'run_start' && t.name !== 'goal_create') });
    const { report } = await runGoal(goal, deps(door, new ReplayDriver(shippedTrace(goal))));
    expect(report.preflight.missingTools).toEqual(['goal_create', 'run_start']);
    expect(report.validity.valid).toBe(false);
    expect(door.executed).toEqual([]);
  });

  it('mounts the goal project through the bridge and runs the seed outside the run', async () => {
    const door = new FakeDoor();
    const mounts: string[] = [];
    const seeded = { ...goal, spec: { ...goal.spec, setup: { ...goal.spec.setup, seed: [{ tool: 'set_musical_context', params: { bpm: 90 } }] } } };
    const { report } = await runGoal(
      seeded,
      deps(door, new ReplayDriver(shippedTrace(goal)), { bridge: { mount: async (name) => { mounts.push(name); return { projectId: FAKE_PROJECT_ID, projectPath: '' }; }, restore: async () => undefined } })
    );
    expect(mounts).toEqual(['blank']);
    expect(report.setup).toEqual({ mounted: 'blank', seedCalls: 1, error: null });
    expect(door.executed[0]).toMatchObject({ action: 'set_musical_context', runId: null });
    expect(report.collateral.intents.harness).toBeGreaterThan(0);
    expect(report.validity.valid).toBe(true);
  });

  it('a mount on another project than the run is an invalid run', async () => {
    const door = new FakeDoor();
    const { report } = await runGoal(goal, deps(door, new ReplayDriver(shippedTrace(goal)), { bridge: { mount: async () => ({ projectId: 'other', projectPath: '' }), restore: async () => undefined } }));
    expect(report.validity.reasons.join('\n')).toMatch(/the run is bound to project/);
  });
});

describe('collateral, budgets and envelopes reach the score', () => {
  const goal = shippedGoal('quiet-pad-d-minor-no-drums');

  it('a write by someone else during the run caps an achieved verdict at partial', async () => {
    const door = new FakeDoor();
    const driver = scripted(async (ctx) => {
      await ctx.agent.execute('sas_verify_outcome', { goalId: ctx.goalId });
      door.injectIntent({ projectId: FAKE_PROJECT_ID, actor: { participantId: 'local:owner', kind: 'human', surface: 'ui', verified: true }, tool: 'dsl_track_volume', params: {}, status: 'applied', error: null, eventTypes: [], startedAt: '', endedAt: '' });
      return { claim: { verdict: 'achieved' } };
    });
    const { report } = await runGoal(goal, deps(door, driver));
    expect(report.collateral.ok).toBe(false);
    expect(report.collateral.findings.map((f) => f.reason)).toEqual(['unattributed']);
    expect(report.score).toBe('partial');
  });

  it('a forbidden tool is collateral', async () => {
    const door = new FakeDoor({ manifest: [...FAKE_MANIFEST, { name: 'scene_delete' }] });
    const driver = scripted(async (ctx) => {
      await ctx.agent.execute('scene_delete', { sceneId: 'x' });
      return {};
    });
    const { report } = await runGoal(goal, deps(door, driver));
    expect(report.collateral.findings).toMatchObject([{ tool: 'scene_delete', reason: 'forbidden_tool' }]);
  });

  it('turns over budget cap an achieved verdict at partial', async () => {
    const { report } = await runGoal(goal, deps(new FakeDoor(), scripted(async () => ({ turns: 999 }))));
    expect(report.budgets.turns).toEqual({ limit: 30, used: 999, ok: false });
    expect(report.score).toBe('partial');
  });

  it('notices events without an actor', async () => {
    const door = new FakeDoor({ stampEvents: false });
    const { report } = await runGoal(goal, deps(door, new ReplayDriver(shippedTrace(goal))));
    expect(report.events.everyEventStamped).toBe(false);
    expect(report.events.missing[0].lacks).toEqual(['actor']);
  });

  it('a crashing driver is an invalid run, and the run still ends', async () => {
    const door = new FakeDoor();
    const driver = scripted(async () => {
      throw new Error('kaboom');
    });
    const { report } = await runGoal(goal, deps(door, driver));
    expect(report.driver).toMatchObject({ status: 'error', detail: 'kaboom' });
    expect(report.validity.valid).toBe(false);
    expect(report.runEnd.status).toBe('failed');
  });
});

describe('artifacts', () => {
  it('writes the report, the recorded trace and the events under the run dir and the out dir', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's393-runs-'));
    const goal = shippedGoal('breakbeat-16-c-minor');
    const door = new FakeDoor({ runsDir: path.join(root, 'runs') });
    const out = await runGoal(goal, deps(door, new ReplayDriver(shippedTrace(goal)), { outDir: path.join(root, 'out') }));
    const runDir = path.join(root, 'runs', 'run_fake-0001');
    expect(out.written).toEqual([
      path.join(runDir, 'goal-report.json'),
      path.join(runDir, 'goal-trace.json'),
      path.join(runDir, 'goal-events.jsonl'),
      path.join(root, 'out', goal.spec.id, 'goal-report.json'),
      path.join(root, 'out', goal.spec.id, 'goal-trace.json'),
      path.join(root, 'out', goal.spec.id, 'goal-events.jsonl'),
    ]);
    const report = JSON.parse(fs.readFileSync(path.join(runDir, 'goal-report.json'), 'utf8')) as { format: string; score: string; ids: { runDir: string } };
    expect(report).toMatchObject({ format: 'sas-goal-report', score: 'achieved', ids: { runDir } });
    const events = fs.readFileSync(path.join(runDir, 'goal-events.jsonl'), 'utf8').trim().split('\n');
    expect(events.length).toBe(out.frames.length);
    fs.rmSync(root, { recursive: true, force: true });
  });
});
