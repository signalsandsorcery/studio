/**
 * Runs a program with everything it starts, and ends all of it: when told to stop, when this process is ended, and when
 * the program itself is done and left something running (which would otherwise hold its output open for ever).
 */
import { spawn, spawnSync, type ChildProcess } from 'child_process';

export interface GroupResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** True when the signal stopped it. */
  aborted: boolean;
}

export interface GroupOptions {
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  cwd?: string;
  /** How long it has to end by itself after a stop, and how long its output may stay open after its end. */
  graceMs?: number;
}

const WINDOWS = process.platform === 'win32';

/** Ends the program and what it started. True when there was still something to end. */
function endGroup(child: ChildProcess, signal: NodeJS.Signals): boolean {
  if (child.pid === undefined) return false;
  if (WINDOWS) return spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }).status === 0;
  try {
    process.kill(-child.pid, signal);
    return true;
  } catch {
    return false;
  }
}

export function runGroup(command: string, args: string[], opts: GroupOptions): Promise<GroupResult> {
  const graceMs = opts.graceMs ?? 5000;
  return new Promise<GroupResult>((resolve) => {
    // Its own group, so that one signal reaches all of it. A Ctrl-C in the terminal does not reach it any more: see `ended`.
    const child = spawn(command, args, { env: opts.env, cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: !WINDOWS });
    let stdout = '';
    let stderr = '';
    let aborted = false;
    let timer: NodeJS.Timeout | undefined;
    const onAbort = (): void => {
      aborted = true;
      endGroup(child, 'SIGTERM');
      timer = setTimeout(() => endGroup(child, 'SIGKILL'), graceMs);
    };
    const onExit = (): void => void endGroup(child, 'SIGKILL');
    const ended = (signal: NodeJS.Signals): void => {
      onExit();
      process.off(signal, ended);
      process.kill(process.pid, signal);
    };
    const done = (exitCode: number | null): void => {
      clearTimeout(timer);
      opts.signal.removeEventListener('abort', onAbort);
      process.off('exit', onExit);
      process.off('SIGINT', ended);
      process.off('SIGTERM', ended);
      endGroup(child, 'SIGKILL');
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({ exitCode, stdout, stderr, aborted });
    };
    process.on('exit', onExit);
    process.on('SIGINT', ended);
    process.on('SIGTERM', ended);
    child.stdout?.setEncoding('utf8').on('data', (text: string) => { stdout += text; });
    child.stderr?.setEncoding('utf8').on('data', (text: string) => { stderr += text; });
    child.on('error', (err: Error) => {
      stderr += err.message;
      done(null);
    });
    child.on('exit', (code: number | null) => {
      clearTimeout(timer);
      timer = setTimeout(() => done(code), graceMs);
    });
    child.on('close', (code: number | null) => done(code));
    if (opts.signal.aborted) onAbort();
    else opts.signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** How long a connection that is still open may keep the runner after its reports are written. */
export const EXIT_DEADLINE_MS = 5000;

/** Ends with this code: by itself when nothing is open any more, else at the deadline. */
export function finish(code: number, exit: (code: number) => void = process.exit, deadlineMs: number = EXIT_DEADLINE_MS): void {
  process.exitCode = code;
  setTimeout(() => exit(code), deadlineMs).unref();
}
