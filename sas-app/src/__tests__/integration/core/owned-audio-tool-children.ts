import { spawn, type ChildProcess } from 'child_process';

export interface AudioToolChild {
  child: ChildProcess;
  pid: number | undefined;
  spawned: boolean;
  closed: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
}

export class OwnedAudioToolChildren {
  private readonly children: AudioToolChild[] = [];

  readonly spawn: typeof spawn = ((...args: Parameters<typeof spawn>) => {
    const child = spawn(...args);
    const receipt: AudioToolChild = { child, pid: child.pid, spawned: false, closed: false, code: null, signal: null };
    this.children.push(receipt);
    child.once('spawn', () => {
      receipt.spawned = true;
    });
    child.once('close', (code, signal) => {
      receipt.closed = true;
      receipt.code = code;
      receipt.signal = signal;
    });
    return child;
  }) as typeof spawn;

  checkpoint(): number {
    return this.children.length;
  }

  drainedSince(checkpoint: number, minimum: number, maximum = minimum): ReadonlyArray<AudioToolChild> {
    const children = this.children.slice(checkpoint);
    if (children.length < minimum || children.length > maximum) {
      throw new Error(`Expected ${minimum}–${maximum} audio-tool launches, observed ${children.length}`);
    }
    for (const item of children) {
      if (!item.spawned || item.pid === undefined) throw new Error('Audio-tool spawn observation unavailable');
      if (!item.closed) throw new Error(`Audio-tool child ${item.pid} has not closed`);
    }
    return children;
  }

  async dispose(): Promise<void> {
    await Promise.all(this.children.filter(({ closed }) => !closed).map(async ({ child }) => {
      await stopOwnedChild(child);
    }));
  }
}

export async function stopOwnedChild(child: ChildProcess, graceMs = 5000): Promise<void> {
  if (child.pid === undefined) return;
  const waitForClose = (signal: NodeJS.Signals): Promise<boolean> => new Promise((resolve) => {
    const done = (closed: boolean): void => {
      clearTimeout(timer);
      child.off('close', onClose);
      resolve(closed);
    };
    const onClose = (): void => done(true);
    const timer = setTimeout(() => done(false), graceMs);
    child.once('close', onClose);
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  });
  if (await waitForClose('SIGTERM')) return;
  if (!(await waitForClose('SIGKILL'))) throw new Error(`Owned child ${child.pid} did not close`);
}
