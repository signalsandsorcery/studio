/**
 * S-550 slices A3/A5 (note §1, ADR 0012 D1): the `sas-convert` child (the core half, `crates/convert`). Two uses:
 *   - B0 `edit-json --in <tmp>/edit.xml --out <tmp>/edit.json`: the one fuzzed Edit-XML reader (R2-S5);
 *   - B  `plan --plan <tmp>/plan --dest <dest> [--scan-record <file>] [--dry-run]`: the package builder.
 * Spawned with an argv array (no shell). Abort (quit, cancel): SIGTERM, then SIGKILL after 5 s (G9).
 *
 * The binary is staged beside the core (`resources/sas-core/<arch>/sas-convert`); a build without it refuses the
 * run ("The copy tool is not installed"), never falls back.
 */

import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

export const CHILD_KILL_GRACE_MS = 5_000;
export const SAS_CONVERT_MISSING = 'The copy tool (sas-convert) is not installed in this build.';

export interface ChildRun {
  result: Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>;
  /** SIGTERM, then SIGKILL after `graceMs`; resolves once the child is gone. Never throws. */
  abort(graceMs?: number): Promise<void>;
  readonly child: ChildProcess;
}

/** `resources/sas-core/<arch>/sas-convert`, when present and executable. */
export function resolveSasConvert(resourcesDir: string, arch: string = process.arch): string | null {
  const p = path.join(resourcesDir, 'sas-core', arch, 'sas-convert');
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile() ? p : null;
  } catch {
    return null;
  }
}

export function runSasConvert(bin: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env): ChildRun {
  const child = spawn(bin, [...args], { shell: false, stdio: ['ignore', 'pipe', 'pipe'], env });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (b: Buffer) => { stdout += b.toString('utf8'); });
  child.stderr?.on('data', (b: Buffer) => { stderr += b.toString('utf8'); });
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('error', () => resolve({ code: -1, signal: null }));
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  return {
    child,
    result: done.then((r) => ({ ...r, stdout, stderr })),
    async abort(graceMs: number = CHILD_KILL_GRACE_MS): Promise<void> {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGTERM');
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<'late'>((resolve) => { timer = setTimeout(() => resolve('late'), graceMs); });
      const r = await Promise.race([done.then((): 'done' => 'done'), late]);
      if (timer) clearTimeout(timer);
      if (r === 'late') {
        child.kill('SIGKILL');
        await done;
      }
    },
  };
}

export function editJsonArgs(runDir: string): string[] {
  return ['edit-json', '--in', path.join(runDir, 'edit.xml'), '--out', path.join(runDir, 'edit.json')];
}

export function planArgs(runDir: string, dest: string, scanRecord: string | null, dryRun: boolean): string[] {
  return ['plan', '--plan', path.join(runDir, 'plan'), '--dest', dest, ...(scanRecord ? ['--scan-record', scanRecord] : []), ...(dryRun ? ['--dry-run'] : [])];
}
