/**
 * D-871 ("Fast model now"): Linux and Windows run htdemucs on physical cores, capped by available memory at 2 GiB a
 * thread, at least one; the split service passes exactly that. macOS follows the same rule since D-884
 * (stem-splitter-model.884.test.ts).
 */
import { describe, it, expect, jest } from '@jest/globals';
import { EventEmitter } from 'events';

const spawned = jest.fn();
jest.mock('child_process', () => ({
  spawn: (...a: unknown[]): EventEmitter => {
    spawned(...a);
    const p = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => boolean };
    p.stdout = new EventEmitter();
    p.stderr = new EventEmitter();
    p.kill = (): boolean => true;
    setTimeout(() => p.emit('close', 1), 0);
    return p;
  },
}));
const modelPaths: string[] = [];
jest.mock('../stem-splitter-installer', () => ({
  StemSplitterInstallerService: {
    isAvailable: () => true,
    getBinaryPath: () => '/opt/x/sas-stem-splitter',
    getModelPath: (name: string) => {
      modelPaths.push(name);
      return `/opt/x/models/${name}`;
    },
  },
}));
jest.mock('../analytics', () => new Proxy({}, { get: () => jest.fn() }));
jest.mock('fs/promises', () => ({
  access: async (): Promise<void> => undefined,
  mkdtemp: async (): Promise<string> => '/tmp/sas-stems-871',
  rm: async (): Promise<void> => undefined,
}));
jest.mock('../stem-splitter-cpu', () => ({ stemSplitterCpuProblemOnce: async () => null }));
jest.mock('../../toast-helper', () => ({ toast: { info: jest.fn() } }));
jest.mock('../engine-sample-rate', () => ({ getCachedEngineSampleRate: () => 48_000 }));
const basePlan = { model: 'htdemucs', threadArgs: ['--threads', '3'], threads: 3, cores: 4, memoryLimited: true, problem: null as string | null };
const plan = jest.fn(() => basePlan);
jest.mock('../stem-splitter-model', () => ({ splitterPlan: () => plan() }));

import { splitStems } from '../stem-split-service';

const real = jest.requireActual<typeof import('../stem-splitter-model')>('../stem-splitter-model');
const GiB = 1024 ** 3;

describe('D-871: the model', () => {
  it('every platform runs htdemucs (macOS since D-884)', () => {
    expect(real.splitterModelFor('darwin')).toBe('htdemucs');
    expect(real.splitterModelFor('linux')).toBe('htdemucs');
    expect(real.splitterModelFor('win32')).toBe('htdemucs');
  });
});

describe('D-871: physical cores', () => {
  const cpu = (phys: number, core: number): string => `processor\t: x\nphysical id\t: ${phys}\ncore id\t\t: ${core}\nflags\t\t: avx\n`;
  it('Linux counts distinct (physical id, core id) pairs, so hyper-threads are not cores', () => {
    const fourCoreEightThread = [0, 1, 2, 3, 0, 1, 2, 3].map((c) => cpu(0, c)).join('\n');
    expect(real.physicalCores('linux', 8, () => fourCoreEightThread)).toBe(4);
    const twoSockets = [0, 1, 0, 1].map((c, i) => cpu(i < 2 ? 0 : 1, c)).join('\n');
    expect(real.physicalCores('linux', 4, () => twoSockets)).toBe(4);
  });
  it('without core ids (some VMs), unreadable, or elsewhere: half an even logical count, else the count', () => {
    expect(real.physicalCores('linux', 8, () => 'processor\t: 0\nflags\t\t: avx\n')).toBe(4);
    expect(real.physicalCores('linux', 6, () => { throw new Error('no /proc'); })).toBe(3);
    expect(real.physicalCores('win32', 16)).toBe(8);
    expect(real.physicalCores('win32', 3)).toBe(3);
    expect(real.physicalCores('win32', 1)).toBe(1);
  });
});

describe('D-871: threads', () => {
  it('physical cores, capped by available memory at 2 GiB each, at least one, at most 64', () => {
    expect(real.splitterThreads(4, 32 * GiB)).toBe(4);
    expect(real.splitterThreads(8, 7 * GiB)).toBe(3);
    expect(real.splitterThreads(8, 1 * GiB)).toBe(1);
    expect(real.splitterThreads(8, 0)).toBe(1);
    expect(real.splitterThreads(128, 1024 * GiB)).toBe(64);
  });
  it('the plan: Linux and Windows pass the computed count', () => {
    expect(real.splitterPlan('linux', () => 4, () => 6 * GiB)).toEqual({ model: 'htdemucs', threadArgs: ['--threads', '3'], threads: 3, cores: 4, memoryLimited: true, problem: null });
    expect(real.splitterPlan('win32', () => 6, () => 64 * GiB)).toEqual({ model: 'htdemucs', threadArgs: ['--threads', '6'], threads: 6, cores: 6, memoryLimited: false, problem: null });
  });

  it('D-872: under one thread\'s memory (2 GiB) the plan refuses, naming the requirement, what is free and the remedy', () => {
    const p = real.splitterPlan('linux', () => 4, () => 1.2 * GiB);
    expect(p.problem).toBe(real.memoryRefusal(1.2 * GiB));
    expect(p.problem).toContain('needs about 2.0 GB of free memory');
    expect(p.problem).toContain('1.2 GB free right now');
    expect(p.problem).toContain('Close other apps');
    expect(real.splitterPlan('win32', () => 8, () => 2 * GiB - 1).problem).not.toBeNull();
    // Exactly one thread's worth runs, on one thread, and says memory limited it.
    expect(real.splitterPlan('linux', () => 4, () => 2 * GiB)).toMatchObject({ threads: 1, memoryLimited: true, problem: null });
  });
});

describe('D-871: the split service runs the plan', () => {
  it('spawns the planned model from its own directory with the planned threads', async () => {
    await splitStems('/tmp/in.wav');
    const args = spawned.mock.calls[0][1] as string[];
    expect(args.slice(args.indexOf('--model'), args.indexOf('--model') + 4)).toEqual(['--model', 'htdemucs', '--model-path', '/opt/x/models/htdemucs']);
    expect(args.slice(args.indexOf('--threads'), args.indexOf('--threads') + 2)).toEqual(['--threads', '3']);
    expect(modelPaths).toEqual(['htdemucs']);
  });
  it('D-872: a refusing plan never spawns, and returns the reason as a memory requirement', async () => {
    spawned.mockClear();
    plan.mockReturnValueOnce({ ...basePlan, problem: 'not enough memory' });
    const r = await splitStems('/tmp/in.wav');
    expect(r).toEqual({ success: false, stems: [], error: 'not enough memory', requirement: 'memory' });
    expect(spawned).not.toHaveBeenCalled();
  });
});
