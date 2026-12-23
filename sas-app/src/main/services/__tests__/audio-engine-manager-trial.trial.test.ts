/**
 * The trial path in the engine manager: T1 (a production core launch carries the staged plugin-host child) and U6
 * (Steve, D-452: every core start passes the verified-backup gate first; a refusal starts nothing). S-880 P10b: the
 * engine switch, its status-during-swap and its restart refusal are gone with the legacy profile. fs, child_process and net are mocked; no engine, folder or socket is real.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { EventEmitter } from 'events';

jest.mock('../analytics', () => new Proxy({}, { get: () => jest.fn() }));
jest.mock('electron-store', () => ({
  __esModule: true,
  default: class {
    get(): unknown {
      return undefined;
    }
    set(): void {}
  },
}));
jest.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: (): string => '/mock/app/dist/main',
    getPath: (): string => '/mock/home',
  },
}));
jest.mock('fs', () => ({
  existsSync: jest.fn(() => true),
  mkdirSync: jest.fn(),
  realpathSync: jest.fn((p: string) => p),
  statSync: jest.fn(() => ({ isFile: (): boolean => true, mtimeMs: 1 })),
}));
jest.mock('child_process', () => ({
  spawn: jest.fn(() => {
    const { EventEmitter: EE } = jest.requireActual<typeof import('events')>('events');
    const proc = new EE() as EventEmitter & Record<string, unknown>;
    proc.pid = 52000;
    proc.killed = false;
    proc.exitCode = null;
    proc.signalCode = null;
    proc.kill = jest.fn(() => true);
    proc.stdout = new EE();
    proc.stderr = new EE();
    return proc;
  }),
  execSync: jest.fn(() => ''),
  execFile: jest.fn(),
}));
jest.mock('../../../audio-engine/port-utils', () => ({ findAvailablePort: jest.fn(async (p: number) => p) }));
jest.mock('../../../audio-engine/port-registry', () => ({ setAudioEnginePort: jest.fn() }));
jest.mock('net', () => ({
  Socket: jest.fn().mockImplementation(() => {
    throw new Error('no socket may be opened in this suite');
  }),
}));
jest.mock('../engine-launch-check', () => ({ verifyCoreLaunch: jest.fn() }));

import * as fs from 'fs';
import { coreRenderCacheDirUnder } from '../core-render-cache';
import { AudioEngineManager } from '../audio-engine-manager';
import * as childProcess from 'child_process';
import { CORE_PROFILE, type EngineProfile } from '../engine-profile';
import { verifyCoreLaunch } from '../engine-launch-check';

const verify = verifyCoreLaunch as unknown as jest.Mock<(...a: unknown[]) => Promise<unknown>>;
const statSync = fs.statSync as unknown as jest.Mock;

interface Launch {
  args: string[];
  env: NodeJS.ProcessEnv;
}
interface Internals {
  checkedCoreLaunch(p: EngineProfile, port: number, log: boolean): Promise<{ launch: Launch; verdict: { ok: boolean } }>;
}

describe('the trial path in AudioEngineManager', () => {
  const saved = { ...process.env };
  let spies: Array<ReturnType<typeof jest.spyOn>> = [];

  beforeEach(() => {
    delete process.env.SAS_ENGINE_IMPL;
    delete process.env.SAS_CORE_LAB;
    delete process.env.SAS_ENGINE_DUMMY_DEVICE;
    delete process.env.SAS_MASTER_MONITOR;
    verify.mockReset();
    statSync.mockImplementation(() => ({ isFile: (): boolean => true, mtimeMs: 1 }));
    (childProcess.spawn as unknown as jest.Mock).mockClear();
    spies = [
      jest.spyOn(console, 'log').mockImplementation(() => undefined),
      jest.spyOn(console, 'warn').mockImplementation(() => undefined),
      jest.spyOn(console, 'error').mockImplementation(() => undefined),
    ];
  });

  afterEach(() => {
    for (const s of spies) s.mockRestore();
    process.env = { ...saved };
  });

  it('T1: a production core launch passes --plugin-host <the child beside the core>', async () => {
    verify.mockResolvedValue({ ok: true, build: 'production' });
    const m = new AudioEngineManager(9998) as unknown as Internals;
    const { launch } = await m.checkedCoreLaunch(CORE_PROFILE, 9998, false);
    const at = launch.args.indexOf('--plugin-host');
    expect(at).toBeGreaterThan(0);
    expect(launch.args[at + 1]!.replace(/\\/g, '/')).toMatch(/^\/mock\/app\/(dist\/main\/)?resources\/sas-core\/[a-z0-9_-]+\/sas-host-child(\.exe)?$/);
    // D-452 / S-553: its own render cache under the (mocked) home's sas-core folder, in SAS_CORE_RENDER_CACHE_DIR;
    // the C++ engine's SAS_RENDER_CACHE_DIR never
    expect(launch.env.SAS_CORE_RENDER_CACHE_DIR).toBe(coreRenderCacheDirUnder('/mock/home'));
    expect(launch.env.SAS_RENDER_CACHE_DIR).toBeUndefined();
    // the core's --check-only sees the very flags the spawn uses
    expect((verify.mock.calls[0] as unknown[])[1]).toEqual(launch.args);
  });

  it('T1: no child staged, no --plugin-host', async () => {
    verify.mockResolvedValue({ ok: true, build: 'production' });
    statSync.mockImplementation(() => {
      throw new Error('ENOENT');
    });
    const m = new AudioEngineManager(9998) as unknown as Internals;
    const { launch } = await m.checkedCoreLaunch(CORE_PROFILE, 9998, false);
    expect(launch.args).not.toContain('--plugin-host');
  });

  it('T1: a lab core (SAS_CORE_LAB=1) never gets it (nor a render cache under the live userData)', async () => {
    process.env.SAS_CORE_LAB = '1';
    verify.mockResolvedValue({ ok: true, build: 'lab' });
    const m = new AudioEngineManager(9998) as unknown as Internals;
    const { launch } = await m.checkedCoreLaunch(CORE_PROFILE, 9998, false);
    expect(launch.args).not.toContain('--plugin-host');
    // S-553: never the C++ engine's variable, even inherited; no folder of the live home either
    expect(launch.env.SAS_RENDER_CACHE_DIR).toBeUndefined();
    expect(launch.env.SAS_CORE_RENDER_CACHE_DIR).toBe(process.env.SAS_CORE_RENDER_CACHE_DIR);
  });

  it('U6: a core-only start runs the gate too, and a refusal spawns nothing', async () => {
    const m = new AudioEngineManager(9998);
    m.setCoreLaunchGate(async () => 'no backup');
    const status = await m.start();
    expect(status).toMatchObject({ status: 'error', error: "The new engine can't start: no backup" });
    expect(childProcess.spawn).not.toHaveBeenCalled();
  });

  it('U6: a gate that throws is a refusal, never a start', async () => {
    const m = new AudioEngineManager(9998);
    m.setCoreLaunchGate(async () => {
      throw new Error('disk full');
    });
    const status = await m.start();
    expect(status.status).toBe('error');
    expect(status.error).toMatch(/disk full/);
    expect(childProcess.spawn).not.toHaveBeenCalled();
  });
});

describe('restart()', () => {
  let spies: Array<ReturnType<typeof jest.spyOn>> = [];
  beforeEach(() => {
    spies = [jest.spyOn(console, 'log').mockImplementation(() => undefined), jest.spyOn(console, 'warn').mockImplementation(() => undefined)];
  });
  afterEach(() => {
    for (const s of spies) s.mockRestore();
  });

  it('stops, then starts (S-880 P10b: there is no engine swap to refuse it)', async () => {
    jest.useFakeTimers();
    try {
      const m = new AudioEngineManager(9998);
      const stop = jest.spyOn(m, 'stop').mockResolvedValue(undefined);
      const start = jest.spyOn(m, 'start').mockResolvedValue({ status: 'running', port: 9998 });
      const p = m.restart();
      await jest.advanceTimersByTimeAsync(1000);
      expect(await p).toEqual({ status: 'running', port: 9998 });
      expect(stop).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
});
