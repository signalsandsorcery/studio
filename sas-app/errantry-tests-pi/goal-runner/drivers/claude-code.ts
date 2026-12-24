/**
 * S-393: the claude-code driver — Claude Code at a terminal (`claude -p`) working the goal through the `sas` CLI.
 *
 * REAL TOKENS. It refuses to start unless `SAS_GOAL_RUNNER_REAL_TOKENS=1` (guard.ts); never run it without Steve's
 * word. When allowed it:
 * - starts the recording door proxy in front of the app, and puts a `sas` SHIM first on the child's PATH that pins
 *   the real `sas` to the proxy (`--api` for the installed one; `--host/--port` for the package sas-cli, which ignores
 *   `SAS_API_URL` and would otherwise reach whatever `~/.sas/config.json` names, possibly the user's own app), with
 *   `SAS_RUN_ID` set so every `sas` call is bound to the run;
 * - runs `claude -p <prompt> --output-format json` with only `Bash(sas:*)` allowed and no MCP servers (the harness
 *   uses the CLI door only), the goal's cost budget as `--max-budget-usd`, and kills it when the wall clock runs out;
 * - reads turns and cost from the JSON result, and the agent's declared verdict from its last `SAS-VERDICT:` line.
 * The prompt hands the agent the user's sentence verbatim and the goal id; it never hands it the outcome spec (the
 * agent reads its goal through `sas goal current --brief`, like any agent at the door).
 */
import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { startDoorProxy, type DoorProxy } from '../door-proxy';
import type { AgentDoor } from './types';
import type { LoadedGoal } from '../goal-spec';
import type { TraceClaim } from '../trace';
import { assertRealTokensAllowed } from './guard';
import type { Driver, DriverContext, DriverResult } from './types';
import type { OutcomeVerdict } from '../../../src/shared/types/outcome.types';

export interface SpawnResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** True when the signal stopped the child (wall clock). */
  aborted: boolean;
}

export type Spawner = (command: string, args: string[], opts: { env: NodeJS.ProcessEnv; signal: AbortSignal; cwd?: string }) => Promise<SpawnResult>;

export type SasFlavor = 'sas-cli' | 'in-tree';

export interface ClaudeCodeOptions {
  /** The `claude` executable (default `claude` on PATH). */
  claudeBin?: string;
  /** The real `sas` executable the shim wraps (default: `sas` on PATH). */
  sasBin?: string;
  /** Which CLI that is: the installed one, sas-app/cli (default), or the package sas-cli. */
  sasFlavor?: SasFlavor;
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
    `When you believe the goal is met, verify it with \`sas verify-outcome --goal-id ${goalId}\` and report the measured verdict, never a guess.`,
    'End your final message with exactly one line: `SAS-VERDICT: achieved`, `SAS-VERDICT: partial` or `SAS-VERDICT: failed` — the verdict you are claiming.',
  ].join('\n');
}

/** The shim script: the real sas, pinned to the proxy. */
export function sasShimScript(realSas: string, proxyUrl: string, flavor: SasFlavor): string {
  const u = new URL(proxyUrl);
  const quoted = `'${realSas.replace(/'/gu, `'\\''`)}'`;
  const pin = flavor === 'sas-cli' ? `--host ${u.hostname} --port ${u.port}` : `--api ${u.origin}`;
  return `#!/bin/sh\n# S-393 goal-runner shim: every sas call goes through the recording door proxy.\nexec ${quoted} ${pin} "$@"\n`;
}

/** Write the shim into a fresh dir and return the dir (prepend it to PATH). */
export function writeSasShim(root: string, realSas: string, proxyUrl: string, flavor: SasFlavor): string {
  const dir = fs.mkdtempSync(path.join(root, 'sas-goal-shim-'));
  const file = path.join(dir, 'sas');
  fs.writeFileSync(file, sasShimScript(realSas, proxyUrl, flavor), { mode: 0o755 });
  return dir;
}

function whichSas(env: NodeJS.ProcessEnv): string | null {
  const out = spawnSync('which', ['sas'], { env, encoding: 'utf8' });
  return out.status === 0 && out.stdout.trim() !== '' ? out.stdout.trim() : null;
}

export function buildClaudeArgs(goal: LoadedGoal, prompt: string, opts: { model?: string }): string[] {
  const args = ['-p', prompt, '--output-format', 'json', '--no-session-persistence', '--strict-mcp-config', '--allowedTools', 'Bash(sas:*)'];
  if (goal.spec.budgets.costUsd !== undefined) args.push('--max-budget-usd', String(goal.spec.budgets.costUsd));
  if (opts.model) args.push('--model', opts.model);
  return args;
}

/** The fields the runner reads from `claude -p --output-format json`. */
export interface ClaudeJsonResult {
  turns: number;
  costUsd: number | null;
  text: string;
  isError: boolean;
}

export function parseClaudeJson(stdout: string): ClaudeJsonResult | null {
  const trimmed = stdout.trim();
  if (trimmed === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  return {
    turns: typeof rec.num_turns === 'number' ? rec.num_turns : 0,
    costUsd: typeof rec.total_cost_usd === 'number' ? rec.total_cost_usd : null,
    text: typeof rec.result === 'string' ? rec.result : '',
    isError: rec.is_error === true,
  };
}

export const defaultSpawner: Spawner = (command, args, opts) =>
  new Promise<SpawnResult>((resolve) => {
    const child = spawn(command, args, { env: opts.env, cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let aborted = false;
    const onAbort = (): void => {
      aborted = true;
      child.kill('SIGTERM');
    };
    opts.signal.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', (c: Buffer) => {
      stdout += c.toString('utf8');
    });
    child.stderr?.on('data', (c: Buffer) => {
      stderr += c.toString('utf8');
    });
    child.on('error', (err: Error) => {
      opts.signal.removeEventListener('abort', onAbort);
      resolve({ exitCode: null, stdout, stderr: `${stderr}${err.message}`, aborted });
    });
    child.on('close', (code: number | null) => {
      opts.signal.removeEventListener('abort', onAbort);
      resolve({ exitCode: code, stdout, stderr, aborted });
    });
  });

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
      shimDir = writeSasShim(this.opts.shimRoot ?? os.tmpdir(), realSas, proxy.url, this.opts.sasFlavor ?? 'in-tree');
      const pathParts = [shimDir, ctx.env.PATH].filter((p: string | undefined): p is string => typeof p === 'string' && p !== '');
      const env: NodeJS.ProcessEnv = {
        ...ctx.env,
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
      const parsed = parseClaudeJson(out.stdout);
      const claim: TraceClaim | null = parsed ? { verdict: declaredVerdict(parsed.text), text: parsed.text } : null;
      const base = { turns: parsed?.turns ?? 0, costUsd: parsed?.costUsd ?? null, claim };
      if (out.aborted) return { ...base, status: 'timeout', detail: 'wall clock ran out; claude was stopped' };
      if (!parsed) return { ...base, status: 'error', detail: `claude exited ${String(out.exitCode)} without a JSON result: ${out.stderr.slice(0, 500)}` };
      if (out.exitCode !== 0 || parsed.isError) return { ...base, status: 'error', detail: `claude exited ${String(out.exitCode)}${parsed.isError ? ` (is_error): ${parsed.text.slice(0, 500)}` : ''}` };
      return { ...base, status: 'completed' };
    } finally {
      await proxy.close();
      if (shimDir !== null) fs.rmSync(shimDir, { recursive: true, force: true });
    }
  }
}
