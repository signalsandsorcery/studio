/**
 * The Windows engine owner (#562): the core runs through `sas-core-launch.exe`, staged beside `sas-core.exe`
 * (sas-engine-core `crates/core-launch`). The launcher starts the core suspended inside a kill-on-close job, holds the
 * job's only handle, and exits with the core's code:
 * - its first stdout line is `sas-core-launch pid=<core pid>` (stripped here; the rest is the core's own output);
 * - a `stop` line on its stdin is the graceful stop (Ctrl-Break to the core, then the job after a bound);
 * - killing the launcher closes the job, which kills the core (the forced stop, and an app crash).
 * `pid` is the launcher's (the process this owner holds); the core's pid, once known, is `corePid`.
 */

import { spawn, type ChildProcess, type SpawnOptions } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { PassThrough } from 'stream';
import type { CheckRun, CheckRunner } from './engine-launch-check';
import type { WindowsEngineOwner, WindowsOwnedGeneration } from './windows-engine-owner';

export const CORE_LAUNCHER_BINARY = 'sas-core-launch.exe';
const PID_LINE = /^sas-core-launch pid=(\d+)\r?$/;

export type SpawnFn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;
/** Whether a file exists (fs.existsSync in production; tests name their own, any OS). */
export type ExistsFn = (p: string) => boolean;

/** The launcher beside the core binary. */
export function launcherBeside(coreBinary: string): string {
  return path.win32.join(path.win32.dirname(coreBinary), CORE_LAUNCHER_BINARY);
}

export interface LaunchedGeneration extends WindowsOwnedGeneration {
  /** The core's pid, once the launcher has named it. */
  readonly corePid: Promise<number | null>;
}

/** The launcher's stdout without its pid line: `onPid` gets the core's pid (or null when the line never came). */
function stripPidLine(source: NodeJS.ReadableStream, onPid: (pid: number | null) => void): PassThrough {
  const out = new PassThrough();
  let head = '';
  let done = false;
  source.on('data', (chunk: Buffer) => {
    if (done) {
      out.write(chunk);
      return;
    }
    head += chunk.toString('utf8');
    const nl = head.indexOf('\n');
    if (nl < 0) return;
    done = true;
    const m = PID_LINE.exec(head.slice(0, nl));
    onPid(m ? Number(m[1]) : null);
    const rest = m ? head.slice(nl + 1) : head;
    if (rest) out.write(rest);
  });
  source.on('end', () => {
    if (!done) {
      done = true;
      onPid(null);
      if (head) out.write(head);
    }
    out.end();
  });
  source.on('error', (e: Error) => out.destroy(e));
  return out;
}

function closed(stream: NodeJS.ReadableStream | null | undefined): Promise<void> {
  if (!stream) return Promise.resolve();
  return new Promise<void>((resolve) => {
    stream.once('close', () => resolve());
    stream.once('end', () => resolve());
  });
}

export function launchThroughLauncher(spawnFn: SpawnFn, coreBinary: string, args: string[], env: NodeJS.ProcessEnv,
  exists: ExistsFn = fs.existsSync): LaunchedGeneration {
  const launcher = launcherBeside(coreBinary);
  if (!exists(launcher)) throw new Error(`The engine launcher is missing (${launcher})`);
  const child = spawnFn(launcher, args, { stdio: ['pipe', 'pipe', 'pipe'], env, windowsHide: true });
  if (child.pid === undefined) throw new Error(`The engine launcher could not be started (${launcher})`);
  let resolvePid: (pid: number | null) => void = () => undefined;
  const corePid = new Promise<number | null>((resolve) => { resolvePid = resolve; });
  const stdout = child.stdout ? stripPidLine(child.stdout, (pid) => resolvePid(pid)) : null;
  if (!stdout) resolvePid(null);
  const exit = new Promise<number>((resolve, reject) => {
    child.once('exit', (code: number | null) => resolve(code ?? 1));
    child.once('error', (e: Error) => reject(e));
  });
  const creator = Promise.race([
    corePid.then((pid): 'live' | 'exited' => (pid === null ? 'exited' : 'live')),
    exit.then((): 'exited' => 'exited', (): 'exited' => 'exited'),
  ]);
  const streamsClosed = Promise.all([closed(stdout), closed(child.stderr)]).then(() => undefined);
  // The job's only handle is the launcher's: it is closed (and every member gone) once the launcher has exited.
  const jobDrained = new Promise<void>((resolve) => child.once('close', () => resolve()));
  return {
    pid: child.pid,
    corePid,
    stdout,
    stderr: child.stderr,
    creator,
    exit,
    streamsClosed,
    jobDrained,
    requestStop(): void {
      if (!child.stdin || child.stdin.destroyed) throw new Error('The engine launcher no longer takes a stop request');
      child.stdin.write('stop\n');
    },
    terminateJob(): void {
      child.kill();
    },
  };
}

/** The check run (`--check-only`) through the launcher, so the check runs in the same job as the core would. */
export function checkThroughLauncher(spawnFn: SpawnFn, exists: ExistsFn = fs.existsSync): CheckRunner {
  return (binary: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<CheckRun> =>
    new Promise<CheckRun>((resolve) => {
      let g: LaunchedGeneration;
      try {
        g = launchThroughLauncher(spawnFn, binary, args, env, exists);
      } catch (e: unknown) {
        resolve({ code: null, stdout: '', stderr: '', error: e instanceof Error ? e.message : String(e) });
        return;
      }
      let stdout = '';
      let stderr = '';
      g.stdout?.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
      g.stderr?.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
      const timer = setTimeout(() => {
        g.terminateJob();
        resolve({ code: null, stdout, stderr, error: `the check timed out after ${timeoutMs} ms` });
      }, timeoutMs);
      g.exit.then(
        async (code: number) => {
          clearTimeout(timer);
          await g.streamsClosed;
          resolve({ code, stdout, stderr });
        },
        (e: unknown) => {
          clearTimeout(timer);
          resolve({ code: null, stdout, stderr, error: e instanceof Error ? e.message : String(e) });
        },
      );
    });
}

/** The production owner: the launcher beside the core. */
export function createLauncherOwner(spawnFn: SpawnFn = spawn, exists: ExistsFn = fs.existsSync): WindowsEngineOwner {
  return {
    checkOnly: checkThroughLauncher(spawnFn, exists),
    launch: (binary: string, args: string[], env: NodeJS.ProcessEnv): WindowsOwnedGeneration =>
      launchThroughLauncher(spawnFn, binary, args, env, exists),
  };
}
