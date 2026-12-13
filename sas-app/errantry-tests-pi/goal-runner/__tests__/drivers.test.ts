/**
 * @jest-environment node
 *
 * S-393: the drivers. The real-token drivers REFUSE without SAS_GOAL_RUNNER_REAL_TOKENS=1 (and, refused, the runner
 * touches nothing in the app). The claude-code driver is exercised with a fake spawner and a fake proxy only — no
 * `claude` process is ever started. The replay driver diverges, allows failures and binds exactly as the trace says.
 */
import { AgentSdkDriver, DOOR_TOOL, runDoorTool } from '../drivers/agent-sdk';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { buildClaudeArgs, buildClaudePrompt, ClaudeCodeDriver, declaredVerdict, parseClaudeJson, sasShimScript, type Spawner } from '../drivers/claude-code';
import { assertRealTokensAllowed, DriverRefusedError, REAL_TOKENS_ENV } from '../drivers/guard';
import { ReplayDriver } from '../drivers/replay';
import { AgentDoor, type DriverContext } from '../drivers/types';
import { FakeDoor } from '../fake-door';
import { runGoal } from '../goal-runner';
import type { GoalTrace } from '../trace';
import { fixedClock, goalFromDoc, minimalGoalDoc, shippedGoal } from './helpers';

function ctxFor(door: FakeDoor, overrides: Partial<DriverContext> = {}): DriverContext {
  const goal = goalFromDoc(minimalGoalDoc());
  return {
    goal,
    goalId: 'goal_fake_0001',
    runId: 'run_fake-0001',
    door,
    agent: new AgentDoor(door, 'run_fake-0001', 'goal_fake_0001', goal.spec.id, 'test/1'),
    signal: new AbortController().signal,
    wallClockMs: 30_000,
    env: {},
    log: (): void => undefined,
    ...overrides,
  };
}

describe('the real-token guard', () => {
  it('refuses unless the env flag is exactly 1', () => {
    expect(() => assertRealTokensAllowed('claude-code', {})).toThrow(DriverRefusedError);
    expect(() => assertRealTokensAllowed('claude-code', { [REAL_TOKENS_ENV]: 'true' })).toThrow(/SAS_GOAL_RUNNER_REAL_TOKENS=1/);
    expect(() => assertRealTokensAllowed('claude-code', { [REAL_TOKENS_ENV]: '1' })).not.toThrow();
  });

  it.each([
    ['claude-code', (): ClaudeCodeDriver | AgentSdkDriver => new ClaudeCodeDriver({ spawner: async () => { throw new Error('must not spawn'); } })],
    ['agent-sdk', (): ClaudeCodeDriver | AgentSdkDriver => new AgentSdkDriver()],
  ])('%s refuses to start, and to run, without the flag', async (_name, make) => {
    const driver = make();
    expect(driver.realTokens).toBe(true);
    expect(() => driver.assertCanStart({})).toThrow(DriverRefusedError);
    await expect(driver.run(ctxFor(new FakeDoor()))).rejects.toThrow(DriverRefusedError);
  });

  it('a refused driver leaves the app untouched: no mount, no goal, no run, not even a preflight', async () => {
    const door = new FakeDoor();
    let mounted = 0;
    const spawner: Spawner = async () => {
      throw new Error('must not spawn');
    };
    const out = await runGoal(shippedGoal('breakbeat-16-c-minor'), {
      door,
      driver: new ClaudeCodeDriver({ spawner }),
      bridge: { mount: async () => { mounted += 1; return { projectId: 'p', projectPath: '' }; }, restore: async () => undefined },
      env: {},
      clock: fixedClock(),
      outDir: null,
    });
    expect(door.executed).toEqual([]);
    expect(mounted).toBe(0);
    expect(out.report.driver.status).toBe('refused');
    expect(out.report.validity.valid).toBe(false);
    expect(out.report.score).toBe('failed');
    expect(out.report.ids).toEqual({ goalId: null, runId: null, projectId: null, runDir: null });
  });
});

describe('the agent-sdk stub', () => {
  it('runs no model in M0 even with the flag, and its door tool executes through the agent door', async () => {
    const door = new FakeDoor();
    const ctx = ctxFor(door, { env: { [REAL_TOKENS_ENV]: '1' } });
    const out = await new AgentSdkDriver().run(ctx);
    expect(out.status).toBe('error');
    expect(out.detail).toMatch(/stub in M0/);
    expect(DOOR_TOOL.name).toBe('sas_door');
    expect(await runDoorTool(ctx.agent, { action: 'scene_create', params: { name: 'A' } })).toMatchObject({ success: true, changes: { name: 'A' } });
    expect(await runDoorTool(ctx.agent, { nope: 1 })).toEqual({ success: false, error: 'sas_door needs {action: string, params?: object}' });
    expect(door.executed).toEqual([{ action: 'scene_create', params: { name: 'A' }, runId: 'run_fake-0001', userAgent: 'test/1' }]);
    const looped = await new AgentSdkDriver(async () => ({ turns: 2, costUsd: 0.1, claim: { verdict: 'partial' } })).run(ctx);
    expect(looped).toEqual({ status: 'completed', turns: 2, costUsd: 0.1, claim: { verdict: 'partial' } });
  });
});

describe('the claude-code driver (fake spawner, fake proxy: no claude, no tokens)', () => {
  const goal = shippedGoal('breakbeat-16-c-minor');

  it('builds a prompt with the sentence verbatim and the goal id, and never the outcome spec', () => {
    const prompt = buildClaudePrompt(goal, 'goal_42');
    expect(prompt).toContain('"a 16 bar break beat in C minor"');
    expect(prompt).toContain('sas verify-outcome --goal-id goal_42');
    expect(prompt).toContain('SAS-VERDICT');
    expect(prompt).not.toContain('structural-1');
    expect(buildClaudeArgs(goal, prompt, { model: 'm' })).toEqual([
      '-p', prompt, '--output-format', 'json', '--no-session-persistence', '--strict-mcp-config', '--allowedTools', 'Bash(sas:*)', '--max-budget-usd', '3', '--model', 'm',
    ]);
  });

  it('parses the JSON result and the last SAS-VERDICT line', () => {
    expect(parseClaudeJson('{"num_turns":7,"total_cost_usd":0.42,"result":"done\\nSAS-VERDICT: partial","is_error":false}')).toEqual({ turns: 7, costUsd: 0.42, text: 'done\nSAS-VERDICT: partial', isError: false });
    expect(parseClaudeJson('not json')).toBeNull();
    expect(declaredVerdict('SAS-VERDICT: failed\nthen\nSAS-VERDICT: achieved\n')).toBe('achieved');
    expect(declaredVerdict('I think it is achieved')).toBeNull();
  });

  it('pins the real sas to the proxy in a shim (sas-cli ignores SAS_API_URL), quoting the path', () => {
    expect(sasShimScript("/opt/my sas/it's", 'http://127.0.0.1:65000', 'sas-cli')).toBe(
      "#!/bin/sh\n# S-393 goal-runner shim: every sas call goes through the recording door proxy.\nexec '/opt/my sas/it'\\''s' --host 127.0.0.1 --port 65000 \"$@\"\n"
    );
    expect(sasShimScript('/bin/sas', 'http://127.0.0.1:65000', 'in-tree')).toContain("exec '/bin/sas' --api http://127.0.0.1:65000 \"$@\"");
  });

  it('with the flag: points the child at the proxy through the shim, with the run id, and reads turns, cost and the claim', async () => {
    const door = new FakeDoor();
    const shimRoot = fs.mkdtempSync(path.join(os.tmpdir(), 's393-shim-'));
    const seen: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv; shim: string }> = [];
    let proxyClosed = false;
    const spawner: Spawner = async (command, args, opts) => {
      const shimDir = (opts.env.PATH ?? '').split(path.delimiter)[0];
      seen.push({ command, args, env: opts.env, shim: fs.readFileSync(path.join(shimDir, 'sas'), 'utf8') });
      expect(fs.statSync(path.join(shimDir, 'sas')).mode & 0o111).not.toBe(0);
      return { exitCode: 0, stdout: JSON.stringify({ num_turns: 5, total_cost_usd: 0.3, result: 'ok\nSAS-VERDICT: achieved' }), stderr: '', aborted: false };
    };
    const driver = new ClaudeCodeDriver({
      spawner,
      claudeBin: '/opt/claude',
      sasBin: '/opt/sas/bin/sas',
      shimRoot,
      startProxy: async () => ({ url: 'http://127.0.0.1:65000', close: async () => { proxyClosed = true; } }),
    });
    const ctx = ctxFor(door, { goal, env: { [REAL_TOKENS_ENV]: '1', PATH: '/usr/bin' } });
    const out = await driver.run(ctx);
    expect(out).toEqual({ status: 'completed', turns: 5, costUsd: 0.3, claim: { verdict: 'achieved', text: 'ok\nSAS-VERDICT: achieved' } });
    expect(seen[0].command).toBe('/opt/claude');
    expect(seen[0].env).toMatchObject({ SAS_API_URL: 'http://127.0.0.1:65000', SAS_RUN_ID: 'run_fake-0001' });
    expect(seen[0].env.PATH).toMatch(new RegExp(`^${shimRoot}/sas-goal-shim-[^:]+:/usr/bin$`));
    expect(seen[0].shim).toContain("exec '/opt/sas/bin/sas' --host 127.0.0.1 --port 65000");
    expect(proxyClosed).toBe(true);
    expect(fs.readdirSync(shimRoot)).toEqual([]); // the shim dir is removed afterwards
    fs.rmSync(shimRoot, { recursive: true, force: true });
  });

  it('reports a wall-clock stop as timeout and a crash as error', async () => {
    const make = (r: { exitCode: number | null; stdout: string; aborted: boolean }): ClaudeCodeDriver =>
      new ClaudeCodeDriver({ sasBin: '/bin/sas', spawner: async () => ({ ...r, stderr: 'boom' }), startProxy: async () => ({ url: 'http://127.0.0.1:1', close: async () => undefined }) });
    const ctx = ctxFor(new FakeDoor(), { goal, env: { [REAL_TOKENS_ENV]: '1' } });
    expect((await make({ exitCode: null, stdout: '', aborted: true }).run(ctx)).status).toBe('timeout');
    expect((await make({ exitCode: 1, stdout: '', aborted: false }).run(ctx)).detail).toMatch(/without a JSON result: boom/);
    expect((await make({ exitCode: 0, stdout: '{"is_error":true}', aborted: false }).run(ctx)).status).toBe('error');
  });
});

describe('the replay driver', () => {
  function trace(calls: GoalTrace['calls']): GoalTrace {
    return { format: 'sas-goal-trace', version: 1, goal: 'tiny', source: 'hand-written', turns: 2, calls, claim: { verdict: 'achieved' } };
  }

  it('fills placeholders from the runner and earlier binds, in order', async () => {
    const door = new FakeDoor();
    const out = await new ReplayDriver(
      trace([
        { step: 1, tool: 'scene_create', params: { name: 'A' }, bind: { sceneId: 'changes.sceneId' } },
        { step: 2, tool: 'dsl_track_create', params: { sceneId: '${sceneId}', name: 'K' }, bind: { track: 'guid' } },
        { step: 3, tool: 'midi_write_notes', params: { track: '${track}', note: 'goal ${goalId}' } },
      ])
    ).run(ctxFor(door));
    expect(out).toEqual({ status: 'completed', turns: 2, costUsd: 0, claim: { verdict: 'achieved' } });
    expect(door.executed.map((e) => [e.action, e.params, e.runId])).toEqual([
      ['scene_create', { name: 'A' }, 'run_fake-0001'],
      ['dsl_track_create', { sceneId: 'scene_fake_0001', name: 'K' }, 'run_fake-0001'],
      ['midi_write_notes', { track: 'track_fake_0002', note: 'goal goal_fake_0001' }, 'run_fake-0001'],
    ]);
  });

  it('diverges on an unexpected failure or an empty bind, and goes on past an allowed failure', async () => {
    const failing = new FakeDoor({ failures: { scene_create: 'engine_unreachable' } });
    expect(await new ReplayDriver(trace([{ step: 1, tool: 'scene_create', params: {} }, { step: 2, tool: 'x', params: {} }])).run(ctxFor(failing))).toMatchObject({
      status: 'diverged',
      detail: 'step 1 (scene_create) failed: engine_unreachable',
    });
    expect(failing.executed).toHaveLength(1);
    const allowed = new FakeDoor({ failures: { scene_create: 'engine_unreachable' } });
    expect((await new ReplayDriver(trace([{ step: 1, tool: 'scene_create', params: {}, allowFailure: true }, { step: 2, tool: 'scene_activate', params: {} }])).run(ctxFor(allowed))).status).toBe('completed');
    const empty = await new ReplayDriver(trace([{ step: 1, tool: 'scene_activate', params: {}, bind: { x: 'changes.nothing' } }])).run(ctxFor(new FakeDoor()));
    expect(empty).toMatchObject({ status: 'diverged', detail: 'step 1 (scene_activate): bind x found nothing at changes.nothing' });
    const wrongGoal = await new ReplayDriver({ ...trace([]), goal: 'other' }).run(ctxFor(new FakeDoor()));
    expect(wrongGoal.status).toBe('error');
  });

  it('stops at the wall clock', async () => {
    const controller = new AbortController();
    controller.abort();
    const out = await new ReplayDriver(trace([{ step: 1, tool: 'scene_create', params: {} }])).run(ctxFor(new FakeDoor(), { signal: controller.signal }));
    expect(out.status).toBe('timeout');
  });
});
