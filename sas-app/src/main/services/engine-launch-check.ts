/**
 * The core's pre-launch check (S-481; doc 12 S1(b), the C-1 re-read: "lab launchers require the lab marker").
 *
 * Before the app spawns a `sas-core` it runs the same binary with the same flags plus `--check-only`. The core then
 * passes every flag through its guards, prints one line that ends in its build marker, and exits without binding a
 * port or opening anything:
 *
 *   sas-core: flags allowed (port …, project …, db …, device …, buffer …); sas-guard build: production (…)
 *
 * The app runs the binary only when the check exits 0 AND names the build the launch expects: production for the
 * app (always, when packaged), lab only for a dev launch that asked for one (`SAS_CORE_LAB=1`). So a lab binary is
 * never run as the app's engine, a production binary is never run by a lab launch, and a refusal (exit 78, e.g. a
 * bad `--crash-log`, S-469 NEW-S4) is reported before a spawn could burn the restart budget.
 */

import { execFile } from 'child_process';
import type { CoreBuild } from './engine-profile';

/** sas-guard `profile::BUILD_MARKER` (the prefix the two builds print). */
export const CORE_BUILD_MARKERS: Readonly<Record<CoreBuild, string>> = {
  production: 'sas-guard build: production',
  lab: 'sas-guard build: lab',
};

export const CORE_CHECK_TIMEOUT_MS = 5_000;

/** Pure: the build a `--check-only` (or startup) stdout names, or null when it names none or both. */
export function parseCoreBuildMarker(stdout: string): CoreBuild | null {
  const prod = stdout.includes(CORE_BUILD_MARKERS.production);
  const lab = stdout.includes(CORE_BUILD_MARKERS.lab);
  if (prod === lab) return null;
  return prod ? 'production' : 'lab';
}

export interface CheckRun {
  /** exit code, or null when the check was killed / never exited */
  code: number | null;
  stdout: string;
  stderr: string;
  /** spawn failure or timeout */
  error?: string;
}

export type CheckRunner = (binary: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number) => Promise<CheckRun>;

/**
 * mgmt ruling B1 (red team 2026-11-05): `transient: true` means the check did not RUN to a verdict (it could not be
 * spawned, it timed out, it was killed: no exit code). That says nothing about the binary, so the manager retries it
 * within the restart budget. `transient: false` is a verdict (the core refused its flags, or named no build or the
 * wrong one) and is fatal for that start.
 */
export type CoreLaunchVerdict =
  | { ok: true; build: CoreBuild }
  | { ok: false; reason: string; code: number | null; transient: boolean };

/** Pure: the verdict from one check run. */
export function judgeCoreCheck(run: CheckRun, expected: CoreBuild): CoreLaunchVerdict {
  if (run.error || run.code === null) {
    return {
      ok: false,
      reason: `the engine core's --check-only did not run: ${run.error ?? 'no exit code'}`,
      code: run.code,
      transient: true,
    };
  }
  if (run.code !== 0) {
    const refusals = run.stderr
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .slice(0, 8)
      .join(' | ');
    return {
      ok: false,
      reason: `the engine core refused its launch flags (exit ${String(run.code)})${refusals ? `: ${refusals}` : ''}`,
      code: run.code,
      transient: false,
    };
  }
  const build = parseCoreBuildMarker(run.stdout);
  if (build === null) {
    return {
      ok: false,
      reason: 'the engine core did not name its build in --check-only (no sas-guard build marker)',
      code: 0,
      transient: false,
    };
  }
  if (build !== expected) {
    return { ok: false, reason: `expected a ${expected} engine core, but this binary is a ${build} build`, code: 0, transient: false };
  }
  return { ok: true, build };
}

const execFileRunner: CheckRunner = (binary, args, env, timeoutMs) =>
  new Promise<CheckRun>((resolve) => {
    execFile(binary, args, { env, timeout: timeoutMs, maxBuffer: 256 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      const out = String(stdout ?? '');
      const errOut = String(stderr ?? '');
      if (!err) {
        resolve({ code: 0, stdout: out, stderr: errOut });
        return;
      }
      const e = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean };
      if (typeof e.code === 'number') {
        resolve({ code: e.code, stdout: out, stderr: errOut });
        return;
      }
      resolve({ code: null, stdout: out, stderr: errOut, error: e.killed ? `timed out after ${timeoutMs} ms` : e.message });
    });
  });

/** Run `binary <args> --check-only` and judge it. */
export async function verifyCoreLaunch(
  binary: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  expected: CoreBuild,
  run: CheckRunner = execFileRunner,
  timeoutMs: number = CORE_CHECK_TIMEOUT_MS
): Promise<CoreLaunchVerdict> {
  const result = await run(binary, [...args, '--check-only'], env, timeoutMs);
  return judgeCoreCheck(result, expected);
}
