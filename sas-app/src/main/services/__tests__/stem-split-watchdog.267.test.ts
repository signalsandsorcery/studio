/**
 * #267: the stem split runs under a stall watchdog (STALL_MS without a progress line stops it), not a flat 15 min, with
 * an absolute ceiling; once a few separating steps are timed, one notice says how long is left on this computer; a
 * processor the Linux splitter cannot run on is refused before anything starts.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { EventEmitter } from 'events';

interface FakeProc extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: jest.Mock<(signal?: string) => boolean>;
}
let proc: FakeProc;
const spawned = jest.fn();
jest.mock('child_process', () => ({
  spawn: (...a: unknown[]): FakeProc => {
    spawned(...a);
    const p = new EventEmitter() as FakeProc;
    p.stdout = new EventEmitter();
    p.stderr = new EventEmitter();
    p.kill = jest.fn<(signal?: string) => boolean>((signal?: string) => {
      if (signal === 'SIGTERM') setTimeout(() => p.emit('close', null), 0);
      return true;
    });
    proc = p;
    return p;
  },
}));
jest.mock('../stem-splitter-installer', () => ({
  StemSplitterInstallerService: {
    isAvailable: () => true,
    getBinaryPath: () => '/opt/x/sas-stem-splitter',
    getModelPath: () => '/opt/x/models/htdemucs_ft',
  },
}));
jest.mock('../analytics', () => new Proxy({}, { get: () => jest.fn() }));
jest.mock('fs/promises', () => ({
  access: async (): Promise<void> => undefined,
  mkdtemp: async (): Promise<string> => '/tmp/sas-stems-267',
  rm: async (): Promise<void> => undefined,
}));
const cpuProblem = jest.fn<() => string | null>(() => null);
jest.mock('../stem-splitter-cpu', () => ({ stemSplitterCpuProblemOnce: async () => cpuProblem() }));
const toastInfo = jest.fn();
jest.mock('../../toast-helper', () => ({ toast: { info: (...a: unknown[]) => toastInfo(...a) } }));
jest.mock('../engine-sample-rate', () => ({ getCachedEngineSampleRate: () => 48_000 }));
const fullPlan = { model: 'htdemucs', threadArgs: ['--threads', '4'], threads: 4, cores: 4, memoryLimited: false, problem: null };
const plan = jest.fn<() => typeof fullPlan | Record<string, unknown>>(() => fullPlan);
jest.mock('../stem-splitter-model', () => ({ splitterPlan: () => plan() }));

import { splitStems, STALL_MS, CEILING_MS } from '../stem-split-service';
import { stemSplitterCpuProblemOnce } from '../stem-splitter-cpu';

const { CPU_REFUSAL } = jest.requireActual<typeof import('../stem-splitter-cpu')>('../stem-splitter-cpu');

const progress = (stage: string, percent: number): void => {
  proc.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'progress', stage, percent }) + '\n'));
};
const done = (): void => {
  proc.stdout.emit('data', Buffer.from(JSON.stringify({
    type: 'stem-split', success: true, model: 'htdemucs_ft', stem_names: ['drums', 'bass', 'other', 'vocals'],
    stems: { drums: '/tmp/d.wav', bass: '/tmp/b.wav', other: '/tmp/o.wav', vocals: '/tmp/v.wav' },
  }) + '\n'));
  proc.emit('close', 0);
};
/** Let the service reach spawn (its awaits), then hand back control. */
const started = async (): Promise<void> => {
  for (let i = 0; i < 20 && spawned.mock.calls.length === 0; i++) await Promise.resolve();
  await jest.advanceTimersByTimeAsync(0);
};

describe('#267: the stem split watchdog', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    spawned.mockClear();
    toastInfo.mockClear();
    cpuProblem.mockReturnValue(null);
    plan.mockReturnValue(fullPlan);
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('a long split that keeps reporting is never stopped by time alone (no flat 15 min)', async () => {
    const result = splitStems('/in.wav');
    await started();
    expect(spawned.mock.calls[0][2]).toBeUndefined(); // no spawn-level timeout
    progress('separating', 25);
    // 20 steps 9 minutes apart: 3 hours, far past the old flat 15 min, each gap under STALL_MS, under the ceiling.
    for (let pct = 26; pct <= 45; pct++) {
      await jest.advanceTimersByTimeAsync(9 * 60_000);
      progress('separating', pct);
    }
    expect(9 * 60_000).toBeLessThan(STALL_MS);
    done();
    const r = await result;
    expect(r.success).toBe(true);
    expect(r.stems).toHaveLength(4);
    expect(proc.kill).not.toHaveBeenCalled();
  });

  it('a split with no progress for STALL_MS is stopped and says where it stalled', async () => {
    const result = splitStems('/in.wav');
    await started();
    progress('separating', 40);
    await jest.advanceTimersByTimeAsync(STALL_MS + 10);
    const r = await result;
    expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
    expect(r.success).toBe(false);
    expect(r.error).toBe('Stem splitting stopped: no progress for 10 minutes (separating at 40%).');
  });

  it('the absolute ceiling stops a split that keeps reporting past it', async () => {
    const result = splitStems('/in.wav', undefined, 30 * 60_000);
    await started();
    for (let t = 0; t < 31; t++) {
      progress('separating', 25 + (t % 50));
      await jest.advanceTimersByTimeAsync(60_000);
    }
    const r = await result;
    expect(r.error).toMatch(/^Stem splitting stopped after 30 minutes \(separating at \d+%\)\.$/);
    expect(CEILING_MS).toBe(4 * 60 * 60 * 1000);
  });

  it('one expected-time notice, from this computer\'s own pace, after two separating steps', async () => {
    const result = splitStems('/in.wav');
    await started();
    progress('loading_model', 5);
    progress('separating', 25);
    await jest.advanceTimersByTimeAsync(50_000);
    progress('separating', 26);
    expect(toastInfo).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(50_000);
    progress('separating', 27); // 50 s a step, 58 steps left: ~48 minutes
    await jest.advanceTimersByTimeAsync(0);
    progress('separating', 28);
    await jest.advanceTimersByTimeAsync(0);
    expect(toastInfo).toHaveBeenCalledTimes(1);
    expect(toastInfo.mock.calls[0][1]).toBe('About 48 minutes left on this computer. You can keep working meanwhile.');
    done();
    expect((await result).success).toBe(true);
  });

  it('a processor the splitter cannot run on is refused before anything starts', async () => {
    cpuProblem.mockReturnValue(CPU_REFUSAL);
    const r = await splitStems('/in.wav');
    expect(r).toEqual({ success: false, stems: [], error: CPU_REFUSAL, requirement: 'cpu' });
    expect(spawned).not.toHaveBeenCalled();
  });

  it('D-872: not even one thread\'s memory is refused before anything starts, with the reason', async () => {
    plan.mockReturnValue({ ...fullPlan, threads: 1, memoryLimited: true, problem: 'needs about 2.0 GB free' });
    const r = await splitStems('/in.wav');
    expect(r).toEqual({ success: false, stems: [], error: 'needs about 2.0 GB free', requirement: 'memory' });
    expect(spawned).not.toHaveBeenCalled();
  });

  it('D-872: fewer threads because memory is short: the expected-time notice says so and how to fix it', async () => {
    plan.mockReturnValue({ ...fullPlan, threadArgs: ['--threads', '1'], threads: 1, memoryLimited: true });
    const result = splitStems('/in.wav');
    await started();
    const args = spawned.mock.calls[0][1] as string[];
    expect(args.slice(args.indexOf('--threads'), args.indexOf('--threads') + 2)).toEqual(['--threads', '1']);
    progress('separating', 25);
    await jest.advanceTimersByTimeAsync(60_000);
    progress('separating', 27);
    await jest.advanceTimersByTimeAsync(0);
    expect(toastInfo).toHaveBeenCalledTimes(1);
    expect(toastInfo.mock.calls[0][1]).toContain('Using 1 of 4 processor cores because free memory is short; closing other apps makes the next split faster.');
    done();
    expect((await result).success).toBe(true);
  });
});

describe('#267: the splitter\'s CPU requirement (x86-64-v3), asked of the audio tool\'s `cpu` command', () => {
  const real = jest.requireActual<typeof import('../stem-splitter-cpu')>('../stem-splitter-cpu');
  const reply = (v3: boolean): string => JSON.stringify({ type: 'cpu', success: true, arch: 'x86_64', x86_64_v3: v3, features: {} });
  it('Linux and Windows x86-64: a v3 CPU runs, any other is refused; macOS and arm64 are never checked', () => {
    for (const platform of ['linux', 'win32'] as const) {
      expect(real.stemSplitterCpuProblem(platform, 'x64', () => reply(true))).toBeNull();
      expect(real.stemSplitterCpuProblem(platform, 'x64', () => reply(false))).toBe(real.CPU_REFUSAL);
    }
    const never = (): string => { throw new Error('never asked'); };
    expect(real.stemSplitterCpuProblem('darwin', 'arm64', never)).toBeNull();
    expect(real.stemSplitterCpuProblem('linux', 'arm64', never)).toBeNull();
    expect(real.stemSplitterCpuProblem('win32', 'arm64', never)).toBeNull();
    expect(stemSplitterCpuProblemOnce).toBeDefined();
  });

  it('a tool that cannot answer is not a refusal on Linux or Windows (the splitter is tried as before)', () => {
    for (const platform of ['linux', 'win32'] as const) {
      expect(real.stemSplitterCpuProblem(platform, 'x64', () => { throw new Error('no tool'); })).toBeNull();
      expect(real.stemSplitterCpuProblem(platform, 'x64', () => 'not json')).toBeNull();
      expect(real.stemSplitterCpuProblem(platform, 'x64', () => JSON.stringify({ type: 'ping', success: true }))).toBeNull();
      expect(real.stemSplitterCpuProblem(platform, 'x64', () => JSON.stringify({ type: 'cpu', success: true }))).toBeNull();
    }
  });
});

describe('#267: the CPU answer is asked once per process, asynchronously', () => {
  const real = jest.requireActual<typeof import('../stem-splitter-cpu')>('../stem-splitter-cpu');
  beforeEach(() => real._resetStemSplitterCpuForTests());

  it('the tool runs once however many splits ask, and its answer is reused', async () => {
    const ask = jest.fn(async () => JSON.stringify({ type: 'cpu', success: true, x86_64_v3: false }));
    const answers = await Promise.all([1, 2, 3].map(() => real.stemSplitterCpuProblemOnce('win32', 'x64', ask)));
    expect(answers).toEqual([real.CPU_REFUSAL, real.CPU_REFUSAL, real.CPU_REFUSAL]);
    expect(await real.stemSplitterCpuProblemOnce('win32', 'x64', ask)).toBe(real.CPU_REFUSAL);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('a tool that fails is not a refusal, and the check never rejects', async () => {
    const fail = async (): Promise<string> => { throw new Error('UNKNOWN_COMMAND'); };
    await expect(real.stemSplitterCpuProblemOnce('linux', 'x64', fail)).resolves.toBeNull();
    real._resetStemSplitterCpuForTests();
    await expect(real.stemSplitterCpuProblemOnce('win32', 'x64', fail)).resolves.toBeNull();
  });

  it('macOS and arm64 never ask', async () => {
    const ask = jest.fn(async () => '');
    expect(await real.stemSplitterCpuProblemOnce('darwin', 'arm64', ask)).toBeNull();
    expect(await real.stemSplitterCpuProblemOnce('linux', 'arm64', ask)).toBeNull();
    expect(ask).not.toHaveBeenCalled();
  });
});
