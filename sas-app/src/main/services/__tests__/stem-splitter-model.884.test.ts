/**
 * D-884 ("Fast model, like Linux/Win"): macOS splits with htdemucs and `--threads N`, N the performance cores
 * (hw.perflevel0.physicalcpu; hw.physicalcpu on Intel Macs), capped by the memory `vm_stat` shows available at 2 GiB
 * a thread, and refused with the reason under one thread's memory (D-872), as on Linux and Windows.
 */
import { describe, it, expect, beforeEach, afterAll, jest } from '@jest/globals';
import { EventEmitter } from 'events';

/** `vm_stat` on Mac B (M1, 16 GB, macOS 14.6), verbatim. Available: (503118 + 215991 + 24847 + 1345) × 16384. */
const VM_STAT_M1 = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                              503118.
Pages active:                            133879.
Pages inactive:                          215991.
Pages speculative:                        24847.
Pages throttled:                              0.
Pages wired down:                         87661.
Pages purgeable:                           1345.
"Translation faults":               14033859825.
Pages copy-on-write:                  746361969.
Pages zero filled:                   6578221348.
Pages reactivated:                    161043749.
Pages purged:                           3726345.
File-backed pages:                       248964.
Anonymous pages:                         125753.
Pages stored in compressor:              168405.
Pages occupied by compressor:             49466.
Decompressions:                       134103536.
Compressions:                         158981683.
Pageins:                             1409407753.
Pageouts:                                580554.
Swapins:                               14455288.
Swapouts:                              15890421.
`;
const M1_AVAILABLE = (503118 + 215991 + 24847 + 1345) * 16384;

const GiB = 1024 ** 3;
/** A `vm_stat` (4 KiB pages, as on Intel Macs) whose four available counts add up to `bytes`. */
const vmStat = (bytes: number, page = 4096): string => {
  const pages = Math.floor(bytes / page);
  const free = Math.floor(pages / 4);
  return `Mach Virtual Memory Statistics: (page size of ${page} bytes)
Pages free:                               ${free}.
Pages active:                             999999.
Pages inactive:                           ${pages - free - 2}.
Pages speculative:                             1.
Pages throttled:                               0.
Pages wired down:                         123456.
Pages purgeable:                               1.
`;
};

// The fake machine the real module reads through child_process (sysctl, vm_stat) and os (installed memory).
const machine = { sysctl: {} as Record<string, string>, vmStat: VM_STAT_M1, total: 16 * GiB };
const sysctlCalls: string[] = [];
const spawned = jest.fn();
type FakeProc = EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => boolean };
let proc: FakeProc | undefined;
jest.mock('child_process', () => ({
  execFileSync: (file: string, args?: string[]): string => {
    if (file === '/usr/sbin/sysctl') {
      const name = (args as string[])[1];
      sysctlCalls.push(name);
      if (!(name in machine.sysctl)) throw new Error(`sysctl: unknown oid '${name}'`);
      return `${machine.sysctl[name]}\n`;
    }
    if (file === '/usr/bin/vm_stat') return machine.vmStat;
    throw new Error(`unexpected ${file}`);
  },
  spawn: (...a: unknown[]): EventEmitter => {
    spawned(...a);
    const p = new EventEmitter() as FakeProc;
    p.stdout = new EventEmitter();
    p.stderr = new EventEmitter();
    p.kill = (): boolean => true;
    proc = p;
    return p;
  },
}));
jest.mock('os', () => {
  const real = jest.requireActual<typeof import('os')>('os');
  const fake = { ...real, totalmem: () => machine.total, cpus: () => new Array(8).fill(real.cpus()[0]) };
  return { __esModule: true, ...fake, default: fake };
});
jest.mock('../stem-splitter-installer', () => ({
  StemSplitterInstallerService: {
    isAvailable: () => true,
    getBinaryPath: () => '/opt/x/sas-stem-splitter',
    getModelPath: (name: string) => `/opt/x/models/${name}`,
  },
}));
jest.mock('../analytics', () => new Proxy({}, { get: () => jest.fn() }));
jest.mock('fs/promises', () => ({
  access: async (): Promise<void> => undefined,
  mkdtemp: async (): Promise<string> => '/tmp/sas-stems-884',
  rm: async (): Promise<void> => undefined,
}));
jest.mock('../stem-splitter-cpu', () => ({ stemSplitterCpuProblemOnce: async () => null }));
const toastInfo = jest.fn();
jest.mock('../../toast-helper', () => ({ toast: { info: (...a: unknown[]) => toastInfo(...a) } }));
jest.mock('../engine-sample-rate', () => ({ getCachedEngineSampleRate: () => 48_000 }));

import * as model from '../stem-splitter-model';
import { splitStems } from '../stem-split-service';

const realPlatform = process.platform;
const setPlatform = (p: NodeJS.Platform): void => {
  Object.defineProperty(process, 'platform', { value: p, configurable: true });
};
const appleSilicon = { 'hw.perflevel0.physicalcpu': '4', 'hw.physicalcpu': '8' };

beforeEach(() => {
  machine.sysctl = { ...appleSilicon };
  machine.vmStat = VM_STAT_M1;
  machine.total = 16 * GiB;
  sysctlCalls.length = 0;
  spawned.mockClear();
  toastInfo.mockClear();
  model.resetDarwinCoresCache();
});
afterAll(() => setPlatform(realPlatform));

describe('D-884: macOS cores', () => {
  it('Apple silicon: the performance cores only (hw.perflevel0.physicalcpu), not all physical cores', () => {
    expect(model.darwinCores()).toBe(4);
    expect(model.physicalCores('darwin')).toBe(4);
  });

  it('Intel Macs (no perflevel0): hw.physicalcpu; neither readable: the logical-count rule', () => {
    machine.sysctl = { 'hw.physicalcpu': '6' };
    expect(model.darwinCores()).toBe(6);
    machine.sysctl = {};
    expect(model.darwinCores(undefined, 8)).toBe(4);
    expect(model.darwinCores(undefined, 3)).toBe(3);
    // A garbled or zero value is not a core count.
    machine.sysctl = { 'hw.perflevel0.physicalcpu': '0', 'hw.physicalcpu': 'x4' };
    expect(model.darwinCores(undefined, 10)).toBe(5);
  });

  it('read once per process: later plans reuse the first answer', () => {
    expect(model.physicalCores('darwin')).toBe(4);
    machine.sysctl = { 'hw.perflevel0.physicalcpu': '12' };
    expect(model.physicalCores('darwin')).toBe(4);
    expect(sysctlCalls).toEqual(['hw.perflevel0.physicalcpu']);
    model.resetDarwinCoresCache();
    expect(model.physicalCores('darwin')).toBe(12);
  });
});

describe('D-884: macOS available memory from vm_stat', () => {
  it('parses real output: (free + inactive + speculative + purgeable) × the header page size', () => {
    expect(model.parseVmStat(VM_STAT_M1)).toBe(M1_AVAILABLE);
    expect(model.parseVmStat(vmStat(6 * GiB))).toBeGreaterThan(5.99 * GiB);
  });

  it('garbage, a missing header or a missing count is null, never a guess', () => {
    expect(model.parseVmStat('')).toBeNull();
    expect(model.parseVmStat('command not found')).toBeNull();
    expect(model.parseVmStat(VM_STAT_M1.replace('(page size of 16384 bytes)', ''))).toBeNull();
    expect(model.parseVmStat(VM_STAT_M1.replace(/^Pages speculative:.*$/m, ''))).toBeNull();
    expect(model.parseVmStat(VM_STAT_M1.replace('Pages inactive:                          215991.', 'Pages inactive: lots.'))).toBeNull();
  });

  it('available is the parsed figure, at most installed memory; unreadable or unparsable: half the installed', () => {
    expect(model.darwinAvailableBytes()).toBe(M1_AVAILABLE);
    expect(model.darwinAvailableBytes(() => vmStat(64 * GiB), 16 * GiB)).toBe(16 * GiB);
    expect(model.darwinAvailableBytes(() => 'garbage', 8 * GiB)).toBe(4 * GiB);
    expect(model.darwinAvailableBytes(() => { throw new Error('ETIMEDOUT'); }, 16 * GiB)).toBe(8 * GiB);
    expect(model.availableMemoryBytes('darwin')).toBe(M1_AVAILABLE);
  });
});

describe('D-884: the macOS plan', () => {
  it('htdemucs with --threads = the performance cores when memory allows', () => {
    expect(model.splitterPlan('darwin')).toEqual({
      model: 'htdemucs', threadArgs: ['--threads', '4'], threads: 4, cores: 4, memoryLimited: false, problem: null,
    });
  });

  it('Intel fallback: hw.physicalcpu threads', () => {
    machine.sysctl = { 'hw.physicalcpu': '6' };
    machine.vmStat = vmStat(30 * GiB);
    machine.total = 32 * GiB;
    expect(model.splitterPlan('darwin')).toMatchObject({ threadArgs: ['--threads', '6'], threads: 6, cores: 6, memoryLimited: false });
  });

  it('an 8 GB Mac with 5 GiB available runs 2 threads, not 4, and says memory limited it', () => {
    machine.total = 8 * GiB;
    machine.vmStat = vmStat(5 * GiB);
    expect(model.splitterPlan('darwin')).toEqual({
      model: 'htdemucs', threadArgs: ['--threads', '2'], threads: 2, cores: 4, memoryLimited: true, problem: null,
    });
  });

  it('D-872 on macOS: under 2 GiB available the plan refuses with the reason', () => {
    machine.total = 8 * GiB;
    machine.vmStat = vmStat(1.5 * GiB);
    const p = model.splitterPlan('darwin');
    expect(p.problem).toBe(model.memoryRefusal(model.parseVmStat(machine.vmStat) as number));
    expect(p.problem).toContain('needs about 2.0 GB of free memory');
    expect(p.problem).toContain('1.5 GB free right now');
  });
});

describe('D-884: the split service on macOS', () => {
  beforeEach(() => setPlatform('darwin'));

  it('spawns htdemucs with the performance-core thread count', async () => {
    void splitStems('/tmp/in.wav');
    for (let i = 0; i < 20 && spawned.mock.calls.length === 0; i++) await Promise.resolve();
    const args = spawned.mock.calls[0][1] as string[];
    expect(args.slice(args.indexOf('--model'), args.indexOf('--model') + 4)).toEqual(['--model', 'htdemucs', '--model-path', '/opt/x/models/htdemucs']);
    expect(args.slice(args.indexOf('--threads'), args.indexOf('--threads') + 2)).toEqual(['--threads', '4']);
  });

  it('short memory: 1 thread, and the expected-time notice says how many cores and why (8 GB Mac, 3 GiB available)', async () => {
    jest.useFakeTimers();
    try {
      machine.total = 8 * GiB;
      machine.vmStat = vmStat(3 * GiB);
      const result = splitStems('/tmp/in.wav');
      for (let i = 0; i < 20 && spawned.mock.calls.length === 0; i++) await Promise.resolve();
      await jest.advanceTimersByTimeAsync(0);
      const args = spawned.mock.calls[0][1] as string[];
      expect(args.slice(args.indexOf('--threads'), args.indexOf('--threads') + 2)).toEqual(['--threads', '1']);
      const progress = (percent: number): void => {
        proc?.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'progress', stage: 'separating', percent }) + '\n'));
      };
      progress(25);
      await jest.advanceTimersByTimeAsync(60_000);
      progress(27);
      await jest.advanceTimersByTimeAsync(0);
      expect(toastInfo).toHaveBeenCalledTimes(1);
      expect(toastInfo.mock.calls[0][1]).toContain('Using 1 of 4 processor cores because free memory is short; closing other apps makes the next split faster.');
      proc?.stdout.emit('data', Buffer.from(JSON.stringify({
        type: 'stem-split', success: true, model: 'htdemucs', stem_names: ['drums', 'bass', 'other', 'vocals'],
        stems: { drums: '/tmp/d.wav', bass: '/tmp/b.wav', other: '/tmp/o.wav', vocals: '/tmp/v.wav' },
      }) + '\n'));
      proc?.emit('close', 0);
      expect((await result).success).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('under 2 GiB: refused before anything starts, as a memory requirement', async () => {
    machine.vmStat = vmStat(1 * GiB);
    const r = await splitStems('/tmp/in.wav');
    expect(r).toMatchObject({ success: false, stems: [], requirement: 'memory' });
    expect(r.error).toContain('1.0 GB free right now');
    expect(spawned).not.toHaveBeenCalled();
  });
});
