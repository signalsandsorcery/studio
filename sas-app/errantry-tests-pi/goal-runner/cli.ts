/**
 * S-393: `goal-runner` — the command line of the goal runner v0.
 *
 *   npm run errantry:goals -- --help
 *   npx ts-node --transpile-only -P tsconfig.scripts.json errantry-tests-pi/goal-runner/cli.ts --help
 *
 * See errantry-tests-pi/goals/README.md for the goals, the trace format and the apply-gate commands.
 */
import * as fs from 'fs';
import * as path from 'path';

import { loadThresholdsFile, THRESHOLDS_FILENAME } from '../../src/main/services/mir/thresholds';
import { HttpFixtureBridge, type FixtureBridge } from './bridge';
import { discoverDoor, HttpDoor, type Door } from './door';
import { AgentSdkDriver } from './drivers/agent-sdk';
import { ClaudeCodeDriver } from './drivers/claude-code';
import { DriverRefusedError, REAL_TOKENS_ENV } from './drivers/guard';
import { ReplayDriver } from './drivers/replay';
import type { Driver } from './drivers/types';
import { FakeDoor } from './fake-door';
import { goalTracePath, loadGoalFile, loadGoalsDir, type LoadedGoal } from './goal-spec';
import { runGoal } from './goal-runner';
import type { GoalReport } from './report';
import { parseTrace, type GoalTrace } from './trace';

export const DEFAULT_GOALS_DIR = path.resolve(__dirname, '..', 'goals');
export const DEFAULT_THRESHOLDS_FILE = path.resolve(__dirname, '..', '..', 'resources', 'mir', THRESHOLDS_FILENAME);

export const HELP = `goal-runner — run S&S goals through the door and score them (S-393, goal runner v0)

USAGE
  goal-runner [options] [<goal id | path/to/x.goal.yaml> ...]     (no goals = every goal in --goals-dir)

DRIVERS (--driver)
  replay        LLM-LESS (default). Replays each goal's recorded trace of door calls, deterministically.
                The CI mode, and the only driver that runs without ${REAL_TOKENS_ENV}=1.
  claude-code   REAL TOKENS. \`claude -p\` working the goal through the sas CLI (via a recording proxy).
  agent-sdk     REAL TOKENS. A stub in M0 (the Agent SDK loop arrives with the brain sidecar in M1).
  claude-code and agent-sdk REFUSE to start unless ${REAL_TOKENS_ENV}=1 is set. Real-token runs happen only on
  Steve's word.

OPTIONS
  --driver <name>      replay | claude-code | agent-sdk (default replay)
  --trace <file>       replay this trace instead of the goal's own (one goal only)
  --door <kind>        http (default) | fake (an in-memory door: no app, no engine, no LLM; replay only)
  --api <url>          the door (default: $SAS_API_URL, else ~/.signals-and-sorcery/api.json, else http://127.0.0.1:7655)
  --token <token>      the door token (default: $SAS_API_TOKEN, else api.json)
  --bridge <url>       the Errantry bridge for project setup (default: $ERRANTRY_BRIDGE_URL or http://127.0.0.1:7656)
  --no-mount           do not mount the goal's project; run in the project the app has bound
  --restore            after the last goal, hand the session back to the user's project (POST /errantry/restore)
  --out <dir>          also write each goal's report, trace and events under <dir>/<goal id>/
                       (default errantry-tests-pi/goals/.reports; "none" = only the app's run dir)
  --tag <tag>          only goals with this tag
  --goals-dir <dir>    where the goals live (default errantry-tests-pi/goals)
  --settle-ms <n>      how long the event capture waits for in-flight frames (default 300)
  --claude-bin <path>  claude-code: the claude executable (default: claude on PATH)
  --sas-bin <path>     claude-code: the real sas the agent's shim wraps (default: sas on PATH)
  --sas-flavor <f>     claude-code: in-tree (default) | sas-cli — how the shim pins sas to the recording proxy
  --model <id>         claude-code: --model for the child
  --list               list the goals and exit
  --validate           validate every goal and trace (no door) and exit
  --help               this text

EXIT CODES
  0 every run valid and achieved · 1 a valid run scored partial or failed · 2 an invalid run (infra: preflight,
  setup, driver or re-verify failed) · 3 usage or a goal/trace file error · 4 a real-token driver refused to start`;

export interface CliOptions {
  driver: 'replay' | 'claude-code' | 'agent-sdk';
  trace: string | null;
  door: 'http' | 'fake';
  api: string | null;
  token: string | null;
  bridge: string | null;
  mount: boolean;
  restore: boolean;
  out: string | null;
  tag: string | null;
  settleMs: number;
  claudeBin: string | null;
  sasBin: string | null;
  sasFlavor: 'sas-cli' | 'in-tree';
  model: string | null;
  list: boolean;
  validate: boolean;
  help: boolean;
  goals: string[];
  goalsDir: string;
}

export class UsageError extends Error {}

const VALUE_FLAGS = new Set(['--driver', '--trace', '--door', '--api', '--token', '--bridge', '--out', '--tag', '--settle-ms', '--claude-bin', '--sas-bin', '--sas-flavor', '--model', '--goals-dir']);

export function parseArgs(argv: readonly string[]): CliOptions {
  const o: CliOptions = {
    driver: 'replay',
    trace: null,
    door: 'http',
    api: null,
    token: null,
    bridge: null,
    mount: true,
    restore: false,
    out: path.join(DEFAULT_GOALS_DIR, '.reports'),
    tag: null,
    settleMs: 300,
    claudeBin: null,
    sasBin: null,
    sasFlavor: 'in-tree',
    model: null,
    list: false,
    validate: false,
    help: false,
    goals: [],
    goalsDir: DEFAULT_GOALS_DIR,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      o.goals.push(arg);
      continue;
    }
    if (!VALUE_FLAGS.has(arg)) {
      if (arg === '--no-mount') o.mount = false;
      else if (arg === '--restore') o.restore = true;
      else if (arg === '--list') o.list = true;
      else if (arg === '--validate') o.validate = true;
      else if (arg === '--help' || arg === '-h') o.help = true;
      else throw new UsageError(`unknown option ${arg} (see --help)`);
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} needs a value`);
    i += 1;
    switch (arg) {
      case '--driver':
        if (value !== 'replay' && value !== 'claude-code' && value !== 'agent-sdk') throw new UsageError('--driver must be replay | claude-code | agent-sdk');
        o.driver = value;
        break;
      case '--door':
        if (value !== 'http' && value !== 'fake') throw new UsageError('--door must be http | fake');
        o.door = value;
        break;
      case '--settle-ms': {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 0) throw new UsageError('--settle-ms must be a non-negative integer');
        o.settleMs = n;
        break;
      }
      case '--trace':
        o.trace = value;
        break;
      case '--api':
        o.api = value;
        break;
      case '--token':
        o.token = value;
        break;
      case '--bridge':
        o.bridge = value;
        break;
      case '--out':
        o.out = value === 'none' ? null : path.resolve(value);
        break;
      case '--tag':
        o.tag = value;
        break;
      case '--claude-bin':
        o.claudeBin = value;
        break;
      case '--sas-bin':
        o.sasBin = value;
        break;
      case '--sas-flavor':
        if (value !== 'sas-cli' && value !== 'in-tree') throw new UsageError('--sas-flavor must be sas-cli | in-tree');
        o.sasFlavor = value;
        break;
      case '--model':
        o.model = value;
        break;
      case '--goals-dir':
        o.goalsDir = path.resolve(value);
        break;
    }
  }
  if (o.door === 'fake' && o.driver !== 'replay') throw new UsageError('--door fake runs the replay driver only');
  if (o.trace !== null && o.goals.length !== 1) throw new UsageError('--trace replays one goal: name exactly one');
  return o;
}

export function loadTraceFile(file: string): GoalTrace {
  const parsed = parseTrace(fs.readFileSync(file, 'utf8'));
  if (!parsed.ok) throw new Error(`${file}: invalid trace:\n  - ${parsed.errors.join('\n  - ')}`);
  return parsed.trace;
}

export function selectGoals(o: CliOptions, thresholdsFile: string = DEFAULT_THRESHOLDS_FILE): LoadedGoal[] {
  const thresholds = loadThresholdsFile(thresholdsFile);
  let goals: LoadedGoal[];
  if (o.goals.length === 0) goals = loadGoalsDir(o.goalsDir, thresholds);
  else {
    goals = o.goals.map((g: string) =>
      loadGoalFile(g.endsWith('.goal.yaml') ? path.resolve(g) : path.join(o.goalsDir, `${g}.goal.yaml`), thresholds)
    );
  }
  const tag = o.tag;
  return tag === null ? goals : goals.filter((g: LoadedGoal) => g.spec.tags.includes(tag));
}

export function driverFor(o: CliOptions, goal: LoadedGoal): Driver {
  if (o.driver === 'claude-code') {
    return new ClaudeCodeDriver({
      ...(o.claudeBin ? { claudeBin: o.claudeBin } : {}),
      ...(o.sasBin ? { sasBin: o.sasBin } : {}),
      sasFlavor: o.sasFlavor,
      ...(o.model ? { model: o.model } : {}),
    });
  }
  if (o.driver === 'agent-sdk') return new AgentSdkDriver();
  const file = o.trace ?? goalTracePath(goal);
  if (file === null) throw new Error(`goal ${goal.spec.id} has no replay trace`);
  return new ReplayDriver(loadTraceFile(file));
}

export function exitCodeFor(reports: readonly GoalReport[]): number {
  if (reports.some((r: GoalReport) => r.driver.status === 'refused')) return 4;
  if (reports.some((r: GoalReport) => !r.validity.valid)) return 2;
  if (reports.some((r: GoalReport) => r.score !== 'achieved')) return 1;
  return 0;
}

/** Validate every goal and its trace (and that the trace names the goal). Returns the problems. */
export function validateAll(o: CliOptions, thresholdsFile: string = DEFAULT_THRESHOLDS_FILE): string[] {
  const problems: string[] = [];
  let goals: LoadedGoal[] = [];
  try {
    goals = selectGoals(o, thresholdsFile);
  } catch (err: unknown) {
    return [err instanceof Error ? err.message : String(err)];
  }
  for (const goal of goals) {
    const file = goalTracePath(goal);
    if (file === null) continue;
    try {
      const trace = loadTraceFile(file);
      if (trace.goal !== goal.spec.id) problems.push(`${file}: names goal "${trace.goal}", not "${goal.spec.id}"`);
    } catch (err: unknown) {
      problems.push(err instanceof Error ? err.message : String(err));
    }
  }
  return problems;
}

export async function main(argv: readonly string[], env: NodeJS.ProcessEnv = process.env, out: (line: string) => void = console.log): Promise<number> {
  let o: CliOptions;
  try {
    o = parseArgs(argv);
  } catch (err: unknown) {
    out(err instanceof Error ? err.message : String(err));
    return 3;
  }
  if (o.help) {
    out(HELP);
    return 0;
  }
  if (o.validate) {
    const problems = validateAll(o);
    for (const p of problems) out(p);
    if (problems.length === 0) out('goals and traces are valid');
    return problems.length === 0 ? 0 : 3;
  }
  let goals: LoadedGoal[];
  try {
    goals = selectGoals(o);
  } catch (err: unknown) {
    out(err instanceof Error ? err.message : String(err));
    return 3;
  }
  if (o.list) {
    for (const g of goals) out(`${g.spec.id}\t[${g.spec.tags.join(', ')}]\t"${g.spec.sentence}"`);
    return 0;
  }
  if (goals.length === 0) {
    out('no goals selected');
    return 3;
  }
  const discovered = discoverDoor(env);
  const token = o.token ?? discovered.token;
  const reports: GoalReport[] = [];
  let bridge: FixtureBridge | null = null;
  if (o.door === 'http' && o.mount) bridge = new HttpFixtureBridge({ url: o.bridge ?? env.ERRANTRY_BRIDGE_URL ?? 'http://127.0.0.1:7656' });
  for (const goal of goals) {
    let driver: Driver;
    try {
      driver = driverFor(o, goal);
    } catch (err: unknown) {
      out(err instanceof Error ? err.message : String(err));
      return 3;
    }
    try {
      driver.assertCanStart(env);
    } catch (err: unknown) {
      if (err instanceof DriverRefusedError) {
        out(`refused: ${err.message}`);
        return 4;
      }
      throw err;
    }
    const door: Door =
      o.door === 'fake'
        ? new FakeDoor()
        : new HttpDoor({ url: o.api ?? discovered.url, ...(token ? { token } : {}) });
    const outcome = await runGoal(goal, { door, driver, bridge, env, log: out, outDir: o.out, settleMs: o.settleMs, writeToRunDir: o.door === 'http' });
    reports.push(outcome.report);
    for (const file of outcome.written) out(`  wrote ${file}`);
  }
  if (o.restore && bridge) {
    try {
      await bridge.restore();
    } catch (err: unknown) {
      out(`restore failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  for (const r of reports) out(`${r.goal.id}\t${r.score}\t${r.validity.valid ? 'valid' : `INVALID: ${r.validity.reasons.join('; ')}`}`);
  return exitCodeFor(reports);
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code: number) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      console.error(err);
      process.exitCode = 3;
    }
  );
}
