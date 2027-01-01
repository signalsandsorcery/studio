/**
 * S-393: the claude-code driver — Claude Code at a terminal (`claude -p`) working the goal through the `sas` CLI.
 *
 * REAL TOKENS. It refuses to start unless `SAS_GOAL_RUNNER_REAL_TOKENS=1` (guard.ts); never run it without Steve's
 * word. When allowed it:
 * - starts the recording door proxy in front of the app, and puts a `sas` SHIM first on the child's PATH that pins
 *   the real `sas` to the proxy (`--api`), so that it never reaches the user's own app, with
 *   `SAS_RUN_ID` set so every `sas` call is bound to the run;
 * - runs `claude -p <prompt> --output-format stream-json --verbose` with only `Bash(sas:*)` allowed and no MCP servers (the harness
 *   uses the CLI door only), the goal's cost budget as `--max-budget-usd`, and ends it, with all it started, when the wall clock runs out;
 * - counts turns from the answers in the stream, reads the cost from its result line, and the agent's declared verdict from its last `SAS-VERDICT:` line.
 * The prompt hands the agent the user's sentence verbatim and the goal id; it never hands it the outcome spec (the
 * agent reads its goal through `sas goal current --brief`, like any agent at the door).
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { startDoorProxy, type DoorProxy } from '../door-proxy';
import { runGroup, type GroupResult } from '../process-group';
import type { AgentDoor } from './types';
import type { LoadedGoal } from '../goal-spec';
import type { TraceClaim } from '../trace';
import { assertRealTokensAllowed } from './guard';
import type { Driver, DriverContext, DriverResult } from './types';
import type { OutcomeVerdict } from '../../../src/shared/types/outcome.types';

export type SpawnResult = GroupResult;

export type Spawner = (command: string, args: string[], opts: { env: NodeJS.ProcessEnv; signal: AbortSignal; cwd?: string }) => Promise<SpawnResult>;

export interface ClaudeCodeOptions {
  /** The `claude` executable (default `claude` on PATH). */
  claudeBin?: string;
  /** The real `sas` executable the shim wraps (default: `sas` on PATH). */
  sasBin?: string;
  /** Where the shim dir is made (default the OS temp dir); test seam. */
  shimRoot?: string;
  /** `--model` for the child (default: Claude Code's own default). */
  model?: string;
  /** Working directory of the child. */
  cwd?: string;
  /** Test seams. */
  spawner?: Spawner;
  startProxy?: (opts: { upstream: string; agent: AgentDoor }) => Promise<DoorProxy>;
}

export const VERDICT_LINE = /^SAS-VERDICT:\s*(achieved|partial|failed)\s*$/gmu;

/** The agent's declared verdict: the LAST `SAS-VERDICT: <verdict>` line of its final message. */
export function declaredVerdict(text: string): OutcomeVerdict | null {
  let last: OutcomeVerdict | null = null;
  for (const m of text.matchAll(VERDICT_LINE)) last = m[1] as OutcomeVerdict;
  return last;
}

export function buildClaudePrompt(goal: LoadedGoal, goalId: string): string {
  return [
    'You are working one goal in Signals & Sorcery (S&S), a music workstation, through its `sas` command-line tool.',
    'The app is running and a project is open. Use only `sas` commands (run `sas --help` and `sas <command> --help` to discover them).',
    '',
    `The user said: "${goal.spec.sentence}"`,
    '',
    `This is goal ${goalId}. Read it first with \`sas goal current --brief\`; its outcome is what you will be judged by.`,
    'Check what is already there before you create anything: a new project may hold scenes or tracks you can use.',
    `When you believe the goal is met, verify it with \`sas verify-outcome --goal-id ${goalId}\` and report the measured verdict, never a guess. If you change anything after that, verify again: the last thing you do is a verification.`,
    'End your final message with exactly one line: `SAS-VERDICT: achieved`, `SAS-VERDICT: partial` or `SAS-VERDICT: failed` — the verdict you are claiming.',
  ].join('\n');
}

/** The shim script: the real sas, pinned to the proxy. */
export function sasShimScript(realSas: string, proxyUrl: string): string {
  const quoted = `'${realSas.replace(/'/gu, `'\\''`)}'`;
  const pin = `--api ${new URL(proxyUrl).origin}`;
  return `#!/bin/sh\n# goal-runner shim: every sas call goes through the recording door proxy.\nexec ${quoted} ${pin} "$@"\n`;
}

/** Write the shim into a fresh dir and return the dir (prepend it to PATH). */
export function writeSasShim(root: string, realSas: string, proxyUrl: string): string {
  const dir = fs.mkdtempSync(path.join(root, 'sas-goal-shim-'));
  const file = path.join(dir, 'sas');
  fs.writeFileSync(file, sasShimScript(realSas, proxyUrl), { mode: 0o755 });
  return dir;
}

function whichSas(env: NodeJS.ProcessEnv): string | null {
  const out = spawnSync('which', ['sas'], { env, encoding: 'utf8' });
  return out.status === 0 && out.stdout.trim() !== '' ? out.stdout.trim() : null;
}

export function buildClaudeArgs(goal: LoadedGoal, prompt: string, opts: { model?: string }): string[] {
  const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--strict-mcp-config', '--allowedTools', 'Bash(sas:*)'];
  if (goal.spec.budgets.costUsd !== undefined) args.push('--max-budget-usd', String(goal.spec.budgets.costUsd));
  if (opts.model) args.push('--model', opts.model);
  return args;
}

/** What the runner reads from `claude -p --output-format stream-json`. */
export interface ClaudeOutput {
  /** Answers of the model, each counted once. `num_turns` in the result counts something else, and a stopped run has no result. */
  turns: number;
  /** The last line; null when claude did not get that far. */
  result: { costUsd: number | null; text: string; isError: boolean } | null;
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function parseLine(line: string): Record<string, unknown> | null {
  try {
    return recordOf(JSON.parse(line));
  } catch {
    return null; // cut off where claude was stopped
  }
}

export function parseClaudeStream(stdout: string): ClaudeOutput {
  const answers = new Set<unknown>();
  let result: ClaudeOutput['result'] = null;
  for (const line of stdout.split('\n')) {
    const event = parseLine(line);
    // One answer comes as several lines, one for each part of it, all with the answer's id.
    if (event?.type === 'assistant') answers.add(recordOf(event.message)?.id ?? line);
    if (event?.type !== 'result') continue;
    const isError = event.is_error === true;
    const errors = Array.isArray(event.errors) ? event.errors.map(String) : [];
    const why = isError ? [event.subtype, ...errors].filter(Boolean).join(': ') : '';
    result = {
      costUsd: typeof event.total_cost_usd === 'number' ? event.total_cost_usd : null,
      text: typeof event.result === 'string' && event.result !== '' ? event.result : why,
      isError,
    };
  }
  return { turns: answers.size, result };
}

/** claude finds its sign-in by the user's name, which an environment made from scratch does not have. */
export function withUserName(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const name = env.USER || env.LOGNAME || os.userInfo().username;
  return { ...env, USER: env.USER || name, LOGNAME: env.LOGNAME || name };
}

export const defaultSpawner: Spawner = runGroup;

export class ClaudeCodeDriver implements Driver {
  readonly name = 'claude-code';
  readonly realTokens = true;
  readonly userAgent = 'sas-goal-runner-claude-code/1';

  constructor(private readonly opts: ClaudeCodeOptions = {}) {}

  assertCanStart(env: NodeJS.ProcessEnv): void {
    assertRealTokensAllowed(this.name, env);
  }

  async run(ctx: DriverContext): Promise<DriverResult> {
    this.assertCanStart(ctx.env);
    const startProxy = this.opts.startProxy ?? startDoorProxy;
    const spawner = this.opts.spawner ?? defaultSpawner;
    const realSas = this.opts.sasBin ?? whichSas(ctx.env);
    if (realSas === null) return { status: 'error', detail: 'no sas executable: put one on PATH or pass --sas-bin', turns: 0, costUsd: null, claim: null };
    const proxy = await startProxy({ upstream: ctx.door.url, agent: ctx.agent });
    let shimDir: string | null = null;
    try {
      const prompt = buildClaudePrompt(ctx.goal, ctx.goalId);
      shimDir = writeSasShim(this.opts.shimRoot ?? os.tmpdir(), realSas, proxy.url);
      const pathParts = [shimDir, ctx.env.PATH].filter((p: string | undefined): p is string => typeof p === 'string' && p !== '');
      const env: NodeJS.ProcessEnv = {
        ...withUserName(ctx.env),
        SAS_API_URL: proxy.url,
        SAS_RUN_ID: ctx.runId,
        PATH: pathParts.join(path.delimiter),
      };
      ctx.log(`[claude-code] starting (proxy ${proxy.url}, run ${ctx.runId})`);
      const out = await spawner(this.opts.claudeBin ?? 'claude', buildClaudeArgs(ctx.goal, prompt, { model: this.opts.model }), {
        env,
        signal: ctx.signal,
        ...(this.opts.cwd ? { cwd: this.opts.cwd } : {}),
      });
      const { turns, result } = parseClaudeStream(out.stdout);
      const claim: TraceClaim | null = result ? { verdict: declaredVerdict(result.text), text: result.text } : null;
      const base = { turns, costUsd: result?.costUsd ?? null, claim };
      if (out.aborted) return { ...base, status: 'timeout', detail: 'wall clock ran out; claude was stopped' };
      if (!result) return { ...base, status: 'error', detail: `claude exited ${String(out.exitCode)} without a result: ${out.stderr.slice(0, 500)}` };
      if (out.exitCode !== 0 || result.isError) return { ...base, status: 'error', detail: `claude exited ${String(out.exitCode)}${result.isError ? ' (is_error)' : ''}: ${(result.text || out.stderr).slice(0, 500)}` };
      return { ...base, status: 'completed' };
    } finally {
      await proxy.close();
      if (shimDir !== null) fs.rmSync(shimDir, { recursive: true, force: true });
    }
  }
}
