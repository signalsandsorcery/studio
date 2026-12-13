import type { ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const COOPERATIVE_STOP_MS = 2000;

type ExitReceipt = {
  code: number | null;
  signal: NodeJS.Signals | null;
  sawExit: boolean;
};

type Failure = 'pipe' | 'deadline' | 'exit';

export class WindowsStopError extends Error {
  constructor(
    readonly reason: Failure,
    readonly pid: number | undefined,
    readonly receipt: ExitReceipt | undefined,
    readonly forced: boolean,
  ) {
    super(`Windows engine stop failed (${reason}); owned pid ${pid ?? 'unknown'}; `
      + (receipt ? `code ${receipt.code}, signal ${receipt.signal}` : 'exit or close was not observed'));
    this.name = 'WindowsStopError';
  }
}

export function observeWindowsChild(child: ChildProcess) {
  const candidate = child.stdio[3];
  const pipe = candidate && 'end' in candidate ? candidate : undefined;
  let sawExit = false;
  child.once('exit', () => { sawExit = true; });
  const closed = new Promise<ExitReceipt>(resolve => {
    child.once('close', (code, signal) => resolve({ code, signal, sawExit }));
  });
  const pipeFailed = new Promise<Failure>(resolve => {
    child.once('error', () => resolve('pipe'));
    pipe?.once('error', () => resolve('pipe'));
    pipe?.once('close', () => {
      if (!pipe.writableFinished) resolve('pipe');
    });
  });
  return { pipe, closed, pipeFailed };
}

async function within<T>(operation: Promise<T>, milliseconds: number): Promise<T | undefined> {
  const timeout = new AbortController();
  try {
    return await Promise.race([operation, delay(milliseconds, undefined, { signal: timeout.signal })]);
  } finally {
    timeout.abort();
  }
}

export async function stopOwnedWindowsChild(
  child: ChildProcess,
  watch: ReturnType<typeof observeWindowsChild>,
  exitBudgetMs: number,
): Promise<void> {
  const { pipe, closed, pipeFailed } = watch;
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  let failure: Failure;
  if (exited()) {
    failure = 'exit';
  } else if (!pipe || !pipe.writable || pipe.destroyed) {
    failure = 'pipe';
  } else {
    const delivered = new Promise<'pipe' | undefined>(resolve => {
      try {
        pipe.end('S', (error?: Error | null) => resolve(error ? 'pipe' : undefined));
      } catch {
        resolve('pipe');
      }
    });
    const receipt = delivered.then<ExitReceipt | 'pipe'>(result => result === 'pipe' ? result : closed);
    const result = await within(Promise.race([receipt, pipeFailed]), COOPERATIVE_STOP_MS);
    if (typeof result === 'object') {
      if (result.sawExit && result.code === 0 && result.signal === null) return;
      throw new WindowsStopError('exit', child.pid, result, false);
    }
    failure = result ?? 'deadline';
  }

  let forced = false;
  if (!exited()) {
    try {
      forced = child.kill('SIGKILL');
    } catch {
      // The close receipt can still arrive if the original process exited in this race.
    }
  }
  throw new WindowsStopError(failure, child.pid, await within(closed, exitBudgetMs), forced);
}
