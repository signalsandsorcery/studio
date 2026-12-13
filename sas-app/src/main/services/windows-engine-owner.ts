import type { Readable } from 'node:stream';
import type { CheckRunner } from './engine-launch-check';

/**
 * One exact native Job and core process. All promises retain their result for
 * subscribers that arrive after the event. Only the owner can act on handles.
 */
export interface WindowsOwnedGeneration {
  readonly pid: number;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  readonly creator: Promise<'live' | 'exited'>;
  readonly exit: Promise<number>;
  readonly streamsClosed: Promise<void>;
  readonly jobDrained: Promise<void>;
  requestStop(): void;
  terminateJob(): void;
}

export interface WindowsEngineOwner {
  readonly checkOnly: CheckRunner;
  /** A refused launch reaps any suspended process before returning an error. */
  launch(binary: string, args: string[], env: NodeJS.ProcessEnv): WindowsOwnedGeneration;
}

export const WINDOWS_JOB_DRAIN_MS = 1_500;

class WindowsDeadlineError extends Error {}

export async function withinWindowsDeadline<T>(result: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      result,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new WindowsDeadlineError(message)), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

type WindowsStopMode = 'graceful' | 'force' | 'exited';

interface WindowsStopReceipt {
  mode: WindowsStopMode;
  delivery: 'not-attempted' | 'sent' | 'failed';
  failure?: { kind: 'delivery' | 'timeout' | 'observation'; message: string };
  coreExitCode: number;
  escalated: boolean;
  outcome: 'cooperative' | 'nonzero-exit' | 'already-exited' | 'forced';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class WindowsEngineGeneration {
  readonly terminal: Promise<number>;
  exitCode: number | null = null;
  observationFailure: Error | null = null;
  private stopTask: Promise<WindowsStopReceipt> | null = null;

  constructor(readonly owned: WindowsOwnedGeneration) {
    const exit = owned.exit.then((code) => {
      this.exitCode = code;
      return code;
    });
    this.terminal = Promise.all([exit, owned.streamsClosed, owned.jobDrained]).then(([code]) => code, (error: unknown) => {
      this.observationFailure = error instanceof Error ? error : new Error(String(error));
      throw this.observationFailure;
    });
  }

  stop(mode: WindowsStopMode, graceMs: number): Promise<WindowsStopReceipt> {
    if (!this.stopTask) {
      this.stopTask = this.drain(mode, graceMs).finally(() => { this.stopTask = null; });
    }
    return this.stopTask;
  }

  private async drain(mode: WindowsStopMode, graceMs: number): Promise<WindowsStopReceipt> {
    let delivery: WindowsStopReceipt['delivery'] = 'not-attempted';
    let failure: WindowsStopReceipt['failure'];
    if (mode === 'graceful' && this.exitCode === null) {
      try {
        this.owned.requestStop();
        delivery = 'sent';
      } catch (error) {
        delivery = 'failed';
        failure = { kind: 'delivery', message: errorMessage(error) };
      }
    }
    if (mode !== 'force' && !failure) {
      try {
        const coreExitCode = await withinWindowsDeadline(this.terminal, graceMs, 'Windows engine did not drain in time');
        const outcome = coreExitCode !== 0 ? 'nonzero-exit' : delivery === 'sent' ? 'cooperative' : 'already-exited';
        return { mode, delivery, coreExitCode, escalated: false, outcome };
      } catch (error) {
        failure = { kind: error instanceof WindowsDeadlineError ? 'timeout' : 'observation', message: errorMessage(error) };
      }
    }
    this.owned.terminateJob();
    const coreExitCode = await withinWindowsDeadline(this.terminal, WINDOWS_JOB_DRAIN_MS, 'Windows engine Job teardown was not confirmed');
    return { mode, delivery, failure, coreExitCode, escalated: mode !== 'force', outcome: 'forced' };
  }
}
