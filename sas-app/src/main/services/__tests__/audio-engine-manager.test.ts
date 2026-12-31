/**
 * Tests for AudioEngineManager
 *
 * Tests for the audio engine process manager including:
 * - Process lifecycle (start, stop, restart)
 * - Binary path resolution
 * - Ping/health check functionality
 * - Singleton pattern
 * - Error handling
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as path from 'path';
import { DEFAULT_BUFFER_SIZE } from '../../../shared/constants/audio-buffer';
import type { EventEmitter } from 'events';
import { notOnWindows } from '../../../test/helpers/not-on-windows';

// Mock configuration
let mockIsPackaged = false;
const mockAppPath = '/mock/app/dist/main';
const mockResourcesPath = '/mock/resources';

// Mock process.resourcesPath for production builds
Object.defineProperty(process, 'resourcesPath', {
  value: mockResourcesPath,
  writable: true,
  configurable: true,
});

// Track mock process state
interface MockProcess extends EventEmitter {
  pid: number;
  killed: boolean;
  kill: jest.Mock;
  stdout: EventEmitter | null;
  stderr: EventEmitter | null;
}

let mockProcess: MockProcess | null = null;
let mockFsExistsSync: jest.Mock;
let mockSocketConnect: jest.Mock;
let mockSocketWrite: jest.Mock;
let mockSocketDestroy: jest.Mock;
let mockSocketOn: jest.Mock;
let mockExecSync: jest.Mock;
let mockBufferSize: number | undefined;

// Mock electron
jest.mock('../analytics', () => new Proxy({}, { get: () => jest.fn() }));

// getPersistedBufferSize() lazily imports electron-store. Mock it so the spawn path
// doesn't load the real module (which throws without an Electron app) and so tests can
// control the persisted buffer size via mockBufferSize.
jest.mock('electron-store', () => ({
  __esModule: true,
  default: class {
    get(key: string): number | undefined {
      return key === 'audioDevice.bufferSizeSamples' ? mockBufferSize : undefined;
    }
    set(): void {}
  },
}));

jest.mock('electron', () => ({
  app: {
    getAppPath: jest.fn(() => mockAppPath),
    get isPackaged() {
      return mockIsPackaged;
    },
  },
}));

// Mock fs
jest.mock('fs', () => ({
  existsSync: jest.fn((filePath: string) => {
    return mockFsExistsSync ? mockFsExistsSync(filePath) : false;
  }),
}));

// Mock child_process
jest.mock('child_process', () => {
  const EventEmitter = require('events');

  return {
    spawn: jest.fn(() => {
      const proc = new EventEmitter() as MockProcess;
      proc.pid = 12345;
      proc.killed = false;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      proc.kill = jest.fn(((signal?: string): void => {
        proc.killed = true;
        proc.emit('exit', signal === 'SIGKILL' ? 137 : 0, signal || null);
      }) as any) as MockProcess['kill'];
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      mockProcess = proc;
      return proc;
    }),
    execSync: jest.fn((cmd: string) => {
      return mockExecSync ? mockExecSync(cmd) : '';
    }),
  };
});

// Mock port-utils - always return the requested port as available
jest.mock('../../../audio-engine/port-utils', () => ({
  findAvailablePort: jest.fn(async (preferred: number) => preferred),
}));

// Mock port-registry
jest.mock('../../../audio-engine/port-registry', () => ({
  setAudioEnginePort: jest.fn(),
}));

// Mock net
jest.mock('net', () => {
  const EventEmitter = require('events');

  return {
    Socket: jest.fn().mockImplementation(() => {
      const socket = new EventEmitter();
      socket.connect = mockSocketConnect || jest.fn();
      socket.write = mockSocketWrite || jest.fn();
      socket.destroy = mockSocketDestroy || jest.fn();

      // Allow test-specific event handling
      const originalOn = socket.on.bind(socket);
      socket.on = mockSocketOn || originalOn;

      return socket;
    }),
  };
});

// Import after mocking
import { AudioEngineManager, CORE_STOP_GRACE_MS, getAudioEngineManager } from '../audio-engine-manager';
import * as fs from 'fs';
import * as childProcess from 'child_process';
import type { EngineProfile } from '../engine-profile';
import type { CheckRunner, CheckRun } from '../engine-launch-check';
import { WINDOWS_JOB_DRAIN_MS, type WindowsEngineOwner, type WindowsOwnedGeneration } from '../windows-engine-owner';
import * as diagnostics from '../diagnostics/diag-log';

const checkedCoreLaunch = AudioEngineManager.prototype['checkedCoreLaunch'];

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((fulfill, refuse) => { resolve = fulfill; reject = refuse; });
  return { promise, resolve, reject };
}

interface TestWindowsGeneration {
  owned: WindowsOwnedGeneration;
  exit: Deferred<number>;
  streams: Deferred<void>;
  job: Deferred<void>;
  requestStop: jest.Mock<() => void>;
  terminateJob: jest.Mock<() => void>;
  finish(code: number): void;
}

function windowsGeneration(pid: number, creator = Promise.resolve<'live' | 'exited'>('live')): TestWindowsGeneration {
  const exit = deferred<number>();
  const streams = deferred<void>();
  const job = deferred<void>();
  const requestStop = jest.fn<() => void>();
  const terminateJob = jest.fn<() => void>();
  const owned: WindowsOwnedGeneration = {
    pid, stdout: null, stderr: null, creator, exit: exit.promise, streamsClosed: streams.promise,
    jobDrained: job.promise, requestStop, terminateJob,
  };
  const finish = (code: number): void => {
    exit.resolve(code);
    streams.resolve();
    job.resolve();
  };
  return { owned, exit, streams, job, requestStop, terminateJob, finish };
}

describe('AudioEngineManager', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockProcess = null;
    mockIsPackaged = false;
    mockFsExistsSync = jest.fn().mockReturnValue(true);
    mockSocketConnect = jest.fn();
    mockSocketWrite = jest.fn();
    mockSocketDestroy = jest.fn();
    mockSocketOn = undefined as unknown as jest.Mock;
    mockExecSync = jest.fn().mockReturnValue('');

    // This suite exercises supervisor orchestration. The separate engine-identity
    // suite exercises real check-only/identity policy through mocked native I/O.
    type LaunchOwner = {
      getConfiguredBufferSize(): Promise<number>;
      getBinaryPath(): string;
      checkedCoreLaunch(profile: EngineProfile, port: number, log: boolean): Promise<unknown>;
      confirmIdentityAndCapabilities(): Promise<void>;
    };
    const proto = AudioEngineManager.prototype as unknown as LaunchOwner;
    jest.spyOn(proto, 'checkedCoreLaunch').mockImplementation(async function(this: LaunchOwner, profile, port) {
      const settings = { bufferSize: await this.getConfiguredBufferSize(), dummyDevice: false, masterMonitor: undefined, crashLogDir: null, coreBuild: 'production' as const };
      return { launch: { binaryPath: this.getBinaryPath(), args: profile.args(port, settings), env: profile.env({}, settings), coreBuild: 'production', crashLogDir: null, diagFlags: false }, verdict: { ok: true, build: 'production' } };
    });
    jest.spyOn(proto, 'confirmIdentityAndCapabilities').mockResolvedValue(undefined);


    // Reset fs mock
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (fs.existsSync as jest.Mock).mockImplementation(((filePath: string): boolean => {
      return mockFsExistsSync(filePath) as boolean;
    }) as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllTimers();
  });

  describe('owned Windows engine', () => {
    const checkPass: CheckRun = { code: 0, stdout: 'sas-guard build: production', stderr: '' };

    beforeEach(() => { jest.useFakeTimers(); });
    afterEach(() => { jest.useRealTimers(); });

    function makeManager(): {
      manager: AudioEngineManager;
      checkOnly: jest.Mock<CheckRunner>;
      launch: jest.Mock<WindowsEngineOwner['launch']>;
      ping: jest.SpiedFunction<AudioEngineManager['ping']>;
    } {
      const checkOnly = jest.fn<CheckRunner>().mockResolvedValue(checkPass);
      const launch = jest.fn<WindowsEngineOwner['launch']>();
      const manager = new AudioEngineManager(12040, { checkOnly, launch });
      manager['checkedCoreLaunch'] = checkedCoreLaunch.bind(manager);
      manager['buildLaunch'] = jest.fn<typeof manager['buildLaunch']>().mockResolvedValue({
        binaryPath: 'fixture/sas-core.exe', args: ['--port', '12040'], env: {}, coreBuild: 'production',
        crashLogDir: null, diagFlags: false,
      });
      const ping = jest.spyOn(manager, 'ping').mockResolvedValue(true);
      return { manager, checkOnly, launch, ping };
    }

    function expectNoLegacyCleanup(): void {
      expect(childProcess.spawn).not.toHaveBeenCalled();
      expect(childProcess.execSync).not.toHaveBeenCalled();
      expect(mockExecSync).not.toHaveBeenCalled();
    }

    it('refuses Windows startup with no verified owner or staged engine', async () => {
      const manager = new AudioEngineManager(12040, null);
      expect(() => manager.assertCoreStaged()).toThrow('verified Windows engine and owner are unavailable');
      await expect(manager.start()).resolves.toMatchObject({ status: 'error', error: expect.stringContaining('unavailable') });
      expect(manager.snapshotOwnedProcesses()).toEqual([]);
      await manager.stop();
      expectNoLegacyCleanup();
      expect(mockSocketConnect).not.toHaveBeenCalled();
    });

    it('routes check-only through the owner and refuses startup before launch', async () => {
      const { manager, checkOnly, launch } = makeManager();
      checkOnly.mockResolvedValue({ code: 78, stdout: '', stderr: 'fixture refused' });
      await expect(manager.start()).resolves.toMatchObject({ status: 'error', error: expect.stringContaining('fixture refused') });
      expect(checkOnly).toHaveBeenCalledWith('fixture/sas-core.exe', ['--port', '12040', '--check-only'], {}, 5000);
      expect(launch).not.toHaveBeenCalled();
      expectNoLegacyCleanup();
    });

    it('reports a native launch refusal before contacting the port', async () => {
      const { manager, launch, ping } = makeManager();
      launch.mockImplementation(() => { throw new Error('exact Job admission refused'); });
      await expect(manager.start()).resolves.toEqual({ status: 'error', error: 'exact Job admission refused' });
      expect(ping).not.toHaveBeenCalled();
      expect(manager.isRunning()).toBe(false);
      expectNoLegacyCleanup();
    });

    it('uses the actual core PID and waits for exit, streams and Job drain on stop', async () => {
      const { manager, launch } = makeManager();
      const generation = windowsGeneration(4501);
      launch.mockReturnValue(generation.owned);
      await expect(manager.start()).resolves.toMatchObject({ status: 'running', pid: 4501 });
      expect(launch).toHaveBeenCalledWith('fixture/sas-core.exe', ['--port', '12040'], {});
      expect(manager.snapshotOwnedProcesses()).toEqual([]);
      let stopped = false;
      const stop = manager.stop().then(() => { stopped = true; });
      const concurrent = manager.stop();
      generation.exit.resolve(0);
      generation.job.resolve();
      await jest.advanceTimersByTimeAsync(0);
      expect(stopped).toBe(false);
      expect(generation.requestStop).toHaveBeenCalledTimes(1);
      expect(generation.terminateJob).not.toHaveBeenCalled();
      generation.streams.resolve();
      await Promise.all([stop, concurrent]);
      await expect(manager.getStatus()).resolves.toEqual({ status: 'stopped' });
      expectNoLegacyCleanup();
    });

    it('forces only the same Job after the grace expires and waits for complete teardown', async () => {
      const { manager, launch } = makeManager();
      const generation = windowsGeneration(4502);
      launch.mockReturnValue(generation.owned);
      await manager.start();
      const stop = manager.stop();
      await jest.advanceTimersByTimeAsync(CORE_STOP_GRACE_MS - 1);
      expect(generation.terminateJob).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(generation.terminateJob).toHaveBeenCalledTimes(1);
      generation.finish(0xc000013a);
      await stop;
      expect(generation.requestStop).toHaveBeenCalledTimes(1);
      expect(launch).toHaveBeenCalledTimes(1);
      expectNoLegacyCleanup();
    });

    it('reports a delivered stop followed by a nonzero core exit as a nonzero outcome', async () => {
      const { manager, launch } = makeManager();
      const generation = windowsGeneration(4520);
      const record = jest.spyOn(diagnostics, 'appDiag').mockImplementation(() => undefined);
      launch.mockReturnValue(generation.owned);
      await manager.start();
      const stop = manager.stop();
      generation.finish(17);
      await stop;
      expect(generation.requestStop).toHaveBeenCalledTimes(1);
      expect(generation.terminateJob).not.toHaveBeenCalled();
      expect(record).toHaveBeenCalledWith('bridge', 'warn', 'bridge.windows_stop', {
        pid: 4520, requestedMode: 'graceful', mode: 'graceful', delivery: 'sent',
        coreExitCode: 17, escalated: false, outcome: 'nonzero-exit',
      });
      await expect(manager.getStatus()).resolves.toEqual({ status: 'stopped' });
    });

    it.each(['delivery', 'timeout'] as const)('retains %s failure when forced teardown exits zero', async (kind) => {
      const { manager, launch } = makeManager();
      const generation = windowsGeneration(4521);
      const record = jest.spyOn(diagnostics, 'appDiag').mockImplementation(() => undefined);
      if (kind === 'delivery') generation.requestStop.mockImplementation(() => { throw new Error('fixture stop write failed'); });
      generation.terminateJob.mockImplementation(() => generation.finish(0));
      launch.mockReturnValue(generation.owned);
      await manager.start();
      const stop = manager.stop();
      if (kind === 'timeout') await jest.advanceTimersByTimeAsync(CORE_STOP_GRACE_MS);
      await stop;
      expect(generation.terminateJob).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenCalledWith('bridge', 'warn', 'bridge.windows_stop', {
        pid: 4521, requestedMode: 'graceful', mode: 'graceful',
        delivery: kind === 'delivery' ? 'failed' : 'sent',
        failure: { kind, message: kind === 'delivery' ? 'fixture stop write failed' : 'Windows engine did not drain in time' },
        coreExitCode: 0, escalated: true, outcome: 'forced',
      });
      expect(record).not.toHaveBeenCalledWith('bridge', 'info', 'bridge.windows_stop', expect.anything());
      await expect(manager.getStatus()).resolves.toEqual({ status: 'stopped' });
    });

    it('refuses a successor when termination never confirms Job drain', async () => {
      const { manager, launch } = makeManager();
      const generation = windowsGeneration(4504);
      launch.mockReturnValue(generation.owned);
      await manager.start();
      const stop = expect(manager.stop()).rejects.toThrow('Job teardown was not confirmed');
      await jest.advanceTimersByTimeAsync(CORE_STOP_GRACE_MS);
      generation.exit.resolve(0);
      generation.streams.resolve();
      await jest.advanceTimersByTimeAsync(WINDOWS_JOB_DRAIN_MS);
      await stop;
      await expect(manager.getStatus()).resolves.toMatchObject({ status: 'error' });
      await expect(manager.start()).resolves.toMatchObject({
        status: 'error', error: 'The previous Windows engine Job has not drained',
      });
      expect(launch).toHaveBeenCalledTimes(1);
      expect(generation.terminateJob).toHaveBeenCalledTimes(1);
      generation.job.resolve();
      await jest.advanceTimersByTimeAsync(0);
      expectNoLegacyCleanup();
    });

    it('keeps creator observation failure distinct from a confirmed creator exit', async () => {
      for (const failed of [false, true]) {
        const { manager, launch } = makeManager();
        const creator = deferred<'live' | 'exited'>();
        const generation = windowsGeneration(4503, creator.promise);
        generation.terminateJob.mockImplementation(() => generation.finish(0));
        launch.mockReturnValue(generation.owned);
        const start = manager.start();
        await jest.advanceTimersByTimeAsync(0);
        expect(launch).toHaveBeenCalledTimes(1);
        if (failed) creator.reject(new Error('wait failed'));
        else creator.resolve('exited');
        await expect(start).resolves.toMatchObject({
          status: 'error',
          error: expect.stringContaining(failed ? 'Windows creator observation failed: Error: wait failed' : 'registered Windows creator exited'),
        });
        expect(generation.terminateJob).toHaveBeenCalledTimes(1);
        expect(generation.requestStop).not.toHaveBeenCalled();
      }
      expectNoLegacyCleanup();
    });

    it('waits for the predecessor before restarting and ignores its late status', async () => {
      const { manager, launch, ping } = makeManager();
      const first = windowsGeneration(4510);
      const second = windowsGeneration(4511);
      launch.mockReturnValueOnce(first.owned).mockReturnValueOnce(second.owned);
      const recover = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
      manager.setRecoveryHandler(recover);
      await expect(manager.start()).resolves.toMatchObject({ pid: 4510 });
      const latePing = deferred<boolean>();
      ping.mockReturnValueOnce(latePing.promise);
      const stale = manager.getStatus();
      await jest.advanceTimersByTimeAsync(0);
      first.exit.resolve(0xc0000005);
      await jest.advanceTimersByTimeAsync(WINDOWS_JOB_DRAIN_MS - 1);
      expect(launch).toHaveBeenCalledTimes(1);
      first.streams.resolve();
      first.job.resolve();
      await jest.advanceTimersByTimeAsync(2_000);
      expect(launch).toHaveBeenCalledTimes(2);
      latePing.resolve(false);
      await expect(stale).resolves.toMatchObject({ status: 'running', pid: 4511 });
      expect(recover).toHaveBeenCalledTimes(1);
      expect(second.terminateJob).not.toHaveBeenCalled();
      expect(first.terminateJob).not.toHaveBeenCalled();
      const stop = manager.stop();
      second.finish(0);
      await stop;
      expectNoLegacyCleanup();
    });

    it('cancels an in-flight owned check before it can launch after intentional stop', async () => {
      const { manager, checkOnly, launch } = makeManager();
      const check = deferred<CheckRun>();
      checkOnly.mockReturnValue(check.promise);
      const starting = manager.start();
      await jest.advanceTimersByTimeAsync(0);
      const stopping = manager.stop();
      check.resolve(checkPass);
      await stopping;
      await expect(starting).resolves.toEqual({ status: 'stopped' });
      expect(launch).not.toHaveBeenCalled();
      expectNoLegacyCleanup();
    });
  });

  describe('owned startup abort', () => {
    it('deferred preparation cannot spawn or restart after fatal startup abort', async () => {
      jest.useFakeTimers();
      try {
        const manager = new AudioEngineManager();
        manager['killProcessOnPort'] = jest.fn(async () => false);
        let release: () => void = () => undefined;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const prepare = manager['checkedCoreLaunch'].bind(manager);
        const entered = jest.fn();
        manager['checkedCoreLaunch'] = async (...args: Parameters<typeof prepare>) => {
          entered(); await gate; return prepare(...args);
        };
        const starting = manager.start();
        await jest.advanceTimersByTimeAsync(500);
        expect(entered).toHaveBeenCalledTimes(1);
        await manager.stopOwnedStartupChild();
        release();
        await expect(starting).resolves.toMatchObject({ status: 'error', error: 'Application startup was aborted' });
        expect(childProcess.spawn).not.toHaveBeenCalled();
        await expect(manager.start()).rejects.toThrow('Application startup was aborted');
        await jest.advanceTimersByTimeAsync(10000);
        expect(childProcess.spawn).not.toHaveBeenCalled();
      } finally { jest.useRealTimers(); }
    });

    it('terminates only the captured child handle without RPC or process discovery', async () => {
      const { EventEmitter } = await import('events');
      const manager = new AudioEngineManager();
      const child = Object.assign(new EventEmitter(), {
        exitCode: null, signalCode: null,
        kill: jest.fn(() => { child.emit('exit', null, 'SIGKILL'); return true; }),
      });
      Object.assign(manager, { process: child });
      await manager.stopOwnedStartupChild();
      expect(child.kill).toHaveBeenCalledWith('SIGKILL');
      expect(mockSocketConnect).not.toHaveBeenCalled();
      expect(mockSocketWrite).not.toHaveBeenCalled();
      expect(mockExecSync).not.toHaveBeenCalled();
      expect(child.listenerCount('exit')).toBe(0);
    });

    it('refuses unconfirmed child exit and removes its exit listener', async () => {
      const { EventEmitter } = await import('events');
      jest.useFakeTimers();
      try {
        const manager = new AudioEngineManager();
        const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, kill: jest.fn(() => true) });
        Object.assign(manager, { process: child });
        const verdict = expect(manager.stopOwnedStartupChild()).rejects.toThrow('exit was not confirmed');
        await jest.advanceTimersByTimeAsync(1500);
        await verdict;
        expect(child.listenerCount('exit')).toBe(0);
        expect(mockSocketWrite).not.toHaveBeenCalled();
        expect(mockExecSync).not.toHaveBeenCalled();
      } finally { jest.useRealTimers(); }
    });
  });

  describe('constructor', () => {
    it('should use default port 9998', () => {
      const manager = new AudioEngineManager();
      expect(manager['port']).toBe(9998);
    });

    it('should accept custom port', () => {
      const manager = new AudioEngineManager(8888);
      expect(manager['port']).toBe(8888);
    });
  });

  describe('getInstance / getAudioEngineManager', () => {
    it('should return singleton instance', () => {
      const instance1 = AudioEngineManager.getInstance();
      const instance2 = AudioEngineManager.getInstance();
      expect(instance1).toBe(instance2);
    });

    it('should have getAudioEngineManager helper', () => {
      const instance = getAudioEngineManager();
      expect(instance).toBe(AudioEngineManager.getInstance());
    });
  });

  describe('getBinaryPath', () => {
    it('should return dev path when not packaged', () => {
      mockIsPackaged = false;
      const manager = new AudioEngineManager();
      const binaryPath = manager['getBinaryPath']();

      // Dev path: appPath (dist/main) -> up 2 levels -> resources/sas-core/sas-core
      expect(binaryPath).toContain('resources');
      expect(binaryPath).toContain('sas-core');
      expect(binaryPath).toContain('sas-core');
    });

    it('should return production path when packaged', () => {
      mockIsPackaged = true;
      const manager = new AudioEngineManager();
      const binaryPath = manager['getBinaryPath']();

      // Production uses process.resourcesPath
      expect(binaryPath).toContain('sas-core');
      expect(binaryPath).toContain('sas-core');
    });

    // Arch subdir the resolver uses per platform: Windows is platform-qualified
    // (win32-x64), macOS keeps the historical bare-arch dirs (arm64 / x86_64).
    const expectedArchDir = (): string =>
      process.platform === 'win32' ? 'win32-x64' : process.arch === 'arm64' ? 'arm64' : 'x86_64';

    it('should prefer arch-specific path when it exists', () => {
      mockIsPackaged = false;
      const arch = expectedArchDir();

      // Make arch-specific path exist
      mockFsExistsSync = jest.fn((filePath) => {
        if (typeof filePath === 'string' && filePath.includes(path.join('sas-core', arch))) {
          return true;
        }
        return false;
      });

      const manager = new AudioEngineManager();
      const binaryPath = manager['getBinaryPath']();

      expect(binaryPath).toContain(arch);
      expect(binaryPath).toContain('sas-core');
    });

    it('S-880 P10b: has no root-level fallback; a missing arch binary is still the arch path (and binaryExists says no)', () => {
      mockIsPackaged = false;
      const arch = expectedArchDir();

      // No arch-specific path exists
      mockFsExistsSync = jest.fn(() => false);

      const manager = new AudioEngineManager();
      const binaryPath = manager['getBinaryPath']();

      // the binary carries the platform's executable extension (.exe on Windows)
      expect(binaryPath.replace(/\\/g, '/')).toMatch(
        process.platform === 'win32'
          ? new RegExp(`resources/sas-core/${arch}/sas-core\\.exe$`)
          : new RegExp(`resources/sas-core/${arch}/sas-core$`)
      );
      expect(manager.binaryExists()).toBe(false);
    });

    it('should use process.resourcesPath in production with arch-specific path', () => {
      mockIsPackaged = true;
      const arch = expectedArchDir();

      mockFsExistsSync = jest.fn((filePath) => {
        if (typeof filePath === 'string' && filePath.includes(path.join('sas-core', arch))) {
          return true;
        }
        return false;
      });

      const manager = new AudioEngineManager();
      const binaryPath = manager['getBinaryPath']();

      expect(binaryPath.replace(/\\/g, '/')).toContain(mockResourcesPath);
      expect(binaryPath).toContain(arch);
    });

    it('should always use the bundled binary (no install/copy step)', () => {
      // The audio engine runs directly from app resources - verify path is under
      // resources, not a user directory like ~/Library/Application Support/
      mockIsPackaged = true;
      mockFsExistsSync = jest.fn(() => true);

      const manager = new AudioEngineManager();
      const binaryPath = manager['getBinaryPath']();

      // Should be in resources path, NOT in a user-writable directory
      expect(binaryPath.replace(/\\/g, '/')).toContain(mockResourcesPath);
      expect(binaryPath).not.toContain('Application Support');
      expect(binaryPath).not.toContain('home');
    });

    it('should resolve the win32-x64 arch dir and .exe filename when platform is win32', () => {
      // Windows port shape, asserted on every host platform: the arch dir is
      // platform-qualified (win32-x64) and the binary carries the .exe suffix.
      const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        mockIsPackaged = true;
        mockFsExistsSync = jest.fn(() => true);

        const manager = new AudioEngineManager();
        const binaryPath = manager['getBinaryPath']();

        expect(binaryPath.replace(/\\/g, '/')).toMatch(/win32-x64\/sas-core\.exe$/);
      } finally {
        Object.defineProperty(process, 'platform', platformDescriptor);
      }
    });
  });

  describe('binaryExists', () => {
    it('should return true when binary exists', () => {
      mockFsExistsSync.mockReturnValue(true);
      const manager = new AudioEngineManager();

      expect(manager.binaryExists()).toBe(true);
      expect(fs.existsSync).toHaveBeenCalled();
    });

    it('should return false when binary does not exist', () => {
      mockFsExistsSync.mockReturnValue(false);
      const manager = new AudioEngineManager();

      expect(manager.binaryExists()).toBe(false);
    });
  });

  describe('isRunning', () => {
    it('should return false when no process exists', () => {
      const manager = new AudioEngineManager();
      expect(manager.isRunning()).toBe(false);
    });

    it('should return false when process is killed', () => {
      const manager = new AudioEngineManager();
      // Simulate having a killed process
      manager['process'] = { killed: true } as unknown as typeof manager['process'];
      expect(manager.isRunning()).toBe(false);
    });

    it('should return true when process is running', () => {
      const manager = new AudioEngineManager();
      // Simulate having a running process
      manager['process'] = { killed: false } as unknown as typeof manager['process'];
      expect(manager.isRunning()).toBe(true);
    });
  });

  describe('start', () => {
    it('should return error when binary does not exist', async () => {
      mockFsExistsSync.mockReturnValue(false);
      const manager = new AudioEngineManager();

      const status = await manager.start();

      expect(status.status).toBe('error');
      expect(status.error).toContain('Binary not found');
    });

    it('should return current status when already running', async () => {
      mockFsExistsSync.mockReturnValue(true);
      const manager = new AudioEngineManager();

      // Simulate having a running process
      manager['process'] = {
        killed: false,
        pid: 99999,
      } as unknown as typeof manager['process'];

      // Mock ping to succeed
      jest.spyOn(manager, 'ping').mockResolvedValue(true);

      const status = await manager.start();

      expect(childProcess.spawn).not.toHaveBeenCalled();
      expect(status.status).toBe('running');
    });

    it('should return starting status when already starting', async () => {
      mockFsExistsSync.mockReturnValue(true);
      const manager = new AudioEngineManager();
      manager['isStarting'] = true;
      // Must also set startupPromise since the condition is: if (this.isStarting && this.startupPromise)
      manager['startupPromise'] = Promise.resolve({ status: 'starting' as const });

      const status = await manager.start();

      expect(status.status).toBe('starting');
      expect(childProcess.spawn).not.toHaveBeenCalled();
    });

    it('should spawn process with correct arguments', async () => {
      mockFsExistsSync.mockReturnValue(true);
      const manager = new AudioEngineManager(9998);

      // Mock ping to fail initially then succeed (simulating startup)
      let pingCount = 0;
      jest.spyOn(manager, 'ping').mockImplementation(async () => {
        pingCount++;
        return pingCount > 1;
      });

      // Don't wait for the full timeout
      jest.useFakeTimers();

      const startPromise = manager.start();

      // Fast-forward timers to complete waitForReady
      await jest.advanceTimersByTimeAsync(1000);

      jest.useRealTimers();

      const status = await startPromise;

      expect(childProcess.spawn).toHaveBeenCalledWith(
        expect.stringContaining('sas-core'),
        ['--port', '9998', '--buffer-size', String(DEFAULT_BUFFER_SIZE)],
        expect.objectContaining({
          detached: false,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      );
    });
  });

  describe('the time a start takes', () => {
    /** From the start until the engine is asked whether it is there, and until its answer counts. */
    const start = async (onPort: string): Promise<{ launched: number; ready: number }> => {
      jest.useFakeTimers();
      try {
        mockFsExistsSync.mockReturnValue(true);
        mockExecSync.mockImplementation((command) => (String(command).startsWith('lsof') ? onPort : String(command).includes('comm=') ? 'sas-core' : ''));
        const manager = new AudioEngineManager(9998);
        const began = Date.now();
        const times = { launched: -1, ready: -1 };
        // The engine listens 60 ms after its launch.
        jest.spyOn(manager, 'ping').mockImplementation(async () => {
          if (times.launched < 0) times.launched = Date.now() - began;
          const there = Date.now() - began >= times.launched + 60;
          if (there && times.ready < 0) times.ready = Date.now() - began;
          return there;
        });
        const starting = manager.start();
        await jest.advanceTimersByTimeAsync(3000);
        await starting;
        return times;
      } finally { jest.useRealTimers(); }
    };

    const itWherePortsAreAsked = notOnWindows('there the engine belongs to a job, and no port is asked');
    itWherePortsAreAsked('has no fixed wait when no engine was left over, and hears the new one soon after it is there', async () => {
      const { launched, ready } = await start('');
      expect(launched).toBeLessThan(50);
      expect(ready - launched).toBeLessThan(100);
    });

    it('gives an engine that had to be ended a moment to leave its port', async () => {
      expect((await start('4711')).launched).toBeGreaterThanOrEqual(500);
    });
  });

  describe('stop', () => {
    it('should clear health check interval', async () => {
      const manager = new AudioEngineManager();
      const mockInterval = setInterval(() => {}, 10000);
      manager['healthCheckInterval'] = mockInterval;

      await manager.stop();

      expect(manager['healthCheckInterval']).toBeNull();
    });

    it('should kill process on port', async () => {
      const manager = new AudioEngineManager();

      await manager.stop();

      expect(childProcess.execSync).toHaveBeenCalled();
    });

    it('should set status to stopped', async () => {
      const manager = new AudioEngineManager();

      await manager.stop();

      expect(manager['lastStatus'].status).toBe('stopped');
    });

    it('should send SIGTERM to running process', async () => {
      const manager = new AudioEngineManager();

      // Create a mock process
      const EventEmitter = require('events');
      const mockProc = new EventEmitter();
      mockProc.killed = false;
      mockProc.pid = 12345;
      mockProc.kill = jest.fn((signal?: string) => {
        mockProc.killed = true;
        // Emit exit after kill
        setTimeout(() => mockProc.emit('exit', 0, signal), 10);
      });

      manager['process'] = mockProc;

      const stopPromise = manager.stop();

      // Allow process exit event to fire
      await new Promise(resolve => setTimeout(resolve, 50));

      await stopPromise;

      expect(mockProc.kill).toHaveBeenCalledWith('SIGTERM');
    });

    it('should call sendGracefulShutdown before killing process', async () => {
      const net = require('net');
      const EventEmitter = require('events');

      // Track socket creation and commands sent
      let socketCreated = false;
      let commandSent: string | null = null;

      net.Socket.mockImplementation(() => {
        socketCreated = true;
        const socket = new EventEmitter();
        socket.connect = jest.fn((port: number, host: string, callback: () => void) => {
          // Simulate successful connection
          setTimeout(callback, 10);
        });
        socket.write = jest.fn((data: string) => {
          commandSent = data;
          // Simulate response after write
          setTimeout(() => {
            socket.emit('data', Buffer.from('{"result": "ok"}'));
          }, 10);
        });
        socket.destroy = jest.fn();
        return socket;
      });

      const manager = new AudioEngineManager();

      // Create a mock process
      const mockProc = new EventEmitter();
      mockProc.killed = false;
      mockProc.pid = 12345;
      mockProc.kill = jest.fn((signal?: string) => {
        mockProc.killed = true;
        setTimeout(() => mockProc.emit('exit', 0, signal), 10);
      });

      manager['process'] = mockProc;

      await manager.stop();

      // Verify socket was created for graceful shutdown
      expect(socketCreated).toBe(true);

      // Verify transport.stop command was sent
      expect(commandSent).not.toBeNull();
      const parsedCommand = JSON.parse(commandSent!.trim());
      expect(parsedCommand.method).toBe('transport.stop');
    });

    it('should proceed with kill even if graceful shutdown times out', async () => {
      const net = require('net');
      const EventEmitter = require('events');

      // Create socket that never responds (simulates timeout)
      net.Socket.mockImplementation(() => {
        const socket = new EventEmitter();
        socket.connect = jest.fn((port: number, host: string, callback: () => void) => {
          setTimeout(callback, 10);
        });
        socket.write = jest.fn(); // Never emits data response
        socket.destroy = jest.fn();
        return socket;
      });

      const manager = new AudioEngineManager();

      // Create a mock process
      const mockProc = new EventEmitter();
      mockProc.killed = false;
      mockProc.pid = 12345;
      mockProc.kill = jest.fn((signal?: string) => {
        mockProc.killed = true;
        setTimeout(() => mockProc.emit('exit', 0, signal), 10);
      });

      manager['process'] = mockProc;

      // Use fake timers to speed up the 2s timeout
      jest.useFakeTimers();

      const stopPromise = manager.stop();

      // Fast-forward past the graceful shutdown timeout (2s) and process exit
      await jest.advanceTimersByTimeAsync(2500);

      jest.useRealTimers();

      await stopPromise;

      // Should still have killed the process despite timeout
      expect(mockProc.kill).toHaveBeenCalledWith('SIGTERM');
    });

    it('should proceed with kill if graceful shutdown connection fails', async () => {
      const net = require('net');
      const EventEmitter = require('events');

      // Create socket that fails to connect
      net.Socket.mockImplementation(() => {
        const socket = new EventEmitter();
        socket.connect = jest.fn(() => {
          setTimeout(() => {
            socket.emit('error', new Error('Connection refused'));
          }, 10);
        });
        socket.write = jest.fn();
        socket.destroy = jest.fn();
        return socket;
      });

      const manager = new AudioEngineManager();

      // Create a mock process
      const mockProc = new EventEmitter();
      mockProc.killed = false;
      mockProc.pid = 12345;
      mockProc.kill = jest.fn((signal?: string) => {
        mockProc.killed = true;
        setTimeout(() => mockProc.emit('exit', 0, signal), 10);
      });

      manager['process'] = mockProc;

      const stopPromise = manager.stop();

      // Allow async operations to complete
      await new Promise(resolve => setTimeout(resolve, 100));

      await stopPromise;

      // Should still have killed the process despite connection error
      expect(mockProc.kill).toHaveBeenCalledWith('SIGTERM');
    });
  });

  describe('restart', () => {
    it('should call stop then start', async () => {
      const manager = new AudioEngineManager();

      jest.spyOn(manager, 'stop').mockResolvedValue();
      jest.spyOn(manager, 'start').mockResolvedValue({ status: 'running', pid: 123, port: 9998 });

      jest.useFakeTimers();

      const restartPromise = manager.restart();

      // Fast-forward the 1 second delay
      await jest.advanceTimersByTimeAsync(1000);

      jest.useRealTimers();

      const status = await restartPromise;

      expect(manager.stop).toHaveBeenCalled();
      expect(manager.start).toHaveBeenCalled();
      expect(status.status).toBe('running');
    });
  });

  describe('getStatus', () => {
    it('should return stopped status when no process', async () => {
      const manager = new AudioEngineManager();
      manager['lastStatus'] = { status: 'stopped' };

      // Mock ping to fail
      jest.spyOn(manager, 'ping').mockResolvedValue(false);

      const status = await manager.getStatus();

      expect(status.status).toBe('stopped');
    });

    it('should return running status when process is alive', async () => {
      const manager = new AudioEngineManager(9998);

      manager['process'] = {
        killed: false,
        pid: 12345,
      } as unknown as typeof manager['process'];
      manager['lastStatus'] = { status: 'running', pid: 12345, port: 9998 };

      // Mock ping to succeed
      jest.spyOn(manager, 'ping').mockResolvedValue(true);

      const status = await manager.getStatus();

      expect(status.status).toBe('running');
      expect(status.pid).toBe(12345);
      expect(status.port).toBe(9998);
    });

    it('should return error when process exists but not responding', async () => {
      const manager = new AudioEngineManager();

      manager['process'] = {
        killed: false,
        pid: 12345,
      } as unknown as typeof manager['process'];
      manager['lastStatus'] = { status: 'running', pid: 12345, port: 9998 };

      // Mock ping to fail
      jest.spyOn(manager, 'ping').mockResolvedValue(false);

      const status = await manager.getStatus();

      expect(status.status).toBe('error');
      expect(status.error).toContain('not responding');
    });

    it('should detect external process on port', async () => {
      const manager = new AudioEngineManager();
      manager['lastStatus'] = { status: 'stopped' };

      // Mock ping to succeed (external process)
      jest.spyOn(manager, 'ping').mockResolvedValue(true);

      const status = await manager.getStatus();

      expect(status.status).toBe('running');
      expect(status.error).toContain('External process');
    });

    it('should short-circuit to running during a transition render without pinging', async () => {
      // Regression: the transition-render-lock gate prevents a live
      // ping from false-alarming the UI while the engine is busy with
      // a 12-plugin restore + offline render.
      const lockModule = await import('../transition-render-lock');
      lockModule.resetTransitionRenderLockForTests();
      const lock = lockModule.configureTransitionRenderLock({
        deckController: { stopCueDeck: async () => {}, stopMainDeck: async () => {} },
      });

      const manager = new AudioEngineManager(9998);
      manager['process'] = { killed: false, pid: 12345 } as unknown as typeof manager['process'];
      manager['lastStatus'] = { status: 'running', pid: 12345, port: 9998 };

      const pingSpy = jest.spyOn(manager, 'ping').mockResolvedValue(false);

      // Hold the lock mid-test and call getStatus — should short-circuit.
      await lock.withLock(async () => {
        const status = await manager.getStatus();
        expect(status.status).toBe('running');
        expect(status.pid).toBe(12345);
      });

      expect(pingSpy).not.toHaveBeenCalled();
      lockModule.resetTransitionRenderLockForTests();
    });

    it('should short-circuit to running during the post-render grace window', async () => {
      // Regression: the post-release grace window covers the 1-3s
      // recovery tail after a render finishes. A poll landing there
      // would otherwise see a still-busy engine and flip to 'error'.
      const lockModule = await import('../transition-render-lock');
      lockModule.resetTransitionRenderLockForTests();
      const lock = lockModule.configureTransitionRenderLock({
        deckController: { stopCueDeck: async () => {}, stopMainDeck: async () => {} },
      });

      const manager = new AudioEngineManager(9998);
      manager['process'] = { killed: false, pid: 12345 } as unknown as typeof manager['process'];
      manager['lastStatus'] = { status: 'running', pid: 12345, port: 9998 };
      const pingSpy = jest.spyOn(manager, 'ping').mockResolvedValue(false);

      // Release the lock, then immediately call getStatus — we're in
      // the grace window, ping must not be called.
      await lock.withLock(async () => 'ok');
      const statusInGrace = await manager.getStatus();
      expect(statusInGrace.status).toBe('running');
      expect(pingSpy).not.toHaveBeenCalled();

      lockModule.resetTransitionRenderLockForTests();
    });

    it('should fall through to live ping once the grace window expires', async () => {
      // After the grace window, a failing ping must surface as 'error'
      // again — the gate should not mask a real crash.
      const lockModule = await import('../transition-render-lock');
      lockModule.resetTransitionRenderLockForTests();
      const lock = lockModule.configureTransitionRenderLock({
        deckController: { stopCueDeck: async () => {}, stopMainDeck: async () => {} },
      });

      const manager = new AudioEngineManager(9998);
      manager['process'] = { killed: false, pid: 12345 } as unknown as typeof manager['process'];
      manager['lastStatus'] = { status: 'running', pid: 12345, port: 9998 };
      const pingSpy = jest.spyOn(manager, 'ping').mockResolvedValue(false);

      await lock.withLock(async () => 'ok');
      // Simulate the grace window having expired by backdating the
      // lock's released-at timestamp 6s in the past.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (lock as any).lastReleasedAt = Date.now() - 6000;

      const status = await manager.getStatus();
      expect(status.status).toBe('error');
      expect(pingSpy).toHaveBeenCalled();

      lockModule.resetTransitionRenderLockForTests();
    });
  });

  describe('ping', () => {
    it('should resolve true when connection succeeds', async () => {
      const net = require('net');
      const EventEmitter = require('events');

      // Create a mock socket that simulates successful connection
      net.Socket.mockImplementation(() => {
        const socket = new EventEmitter();
        socket.connect = jest.fn((port: number, host: string, callback: () => void) => {
          // Simulate connection success
          setTimeout(callback, 10);
        });
        socket.write = jest.fn();
        socket.destroy = jest.fn();

        // Simulate receiving data
        setTimeout(() => {
          // the core's reply: the ping's id, newline-terminated (#568 reads a reply by its id)
          socket.emit('data', Buffer.from('{"jsonrpc": "2.0", "id": 1, "result": "pong"}\n'));
        }, 50);

        return socket;
      });

      const manager = new AudioEngineManager();
      const result = await manager.ping();

      expect(result).toBe(true);
    });

    it('should resolve false when connection fails', async () => {
      const net = require('net');
      const EventEmitter = require('events');

      // Create a mock socket that simulates connection failure
      net.Socket.mockImplementation(() => {
        const socket = new EventEmitter();
        socket.connect = jest.fn();
        socket.destroy = jest.fn();

        // Simulate error
        setTimeout(() => {
          socket.emit('error', new Error('Connection refused'));
        }, 10);

        return socket;
      });

      const manager = new AudioEngineManager();
      const result = await manager.ping();

      expect(result).toBe(false);
    });
  });

  describe('auto-restart', () => {
    it('should track restart attempts', () => {
      const manager = new AudioEngineManager();

      expect(manager['restartAttempts']).toBe(0);
      expect(manager['maxRestartAttempts']).toBe(3);
    });
  });

  describe('buffer size (--buffer-size)', () => {
    afterEach(() => {
      mockBufferSize = undefined;
    });

    const lastSpawnArgs = (): string[] => {
      const spawnMock = childProcess.spawn as unknown as jest.Mock;
      return (spawnMock.mock.calls.at(-1)?.[1] as string[]) ?? [];
    };

    it('passes the persisted buffer size, overriding the default', async () => {
      mockBufferSize = 512;
      mockFsExistsSync.mockReturnValue(true);
      const manager = new AudioEngineManager();
      jest.spyOn(manager, 'ping').mockResolvedValue(true);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      jest.spyOn(manager as any, 'startHealthCheck').mockImplementation(() => undefined);
      await manager.start();
      expect(lastSpawnArgs()).toEqual(expect.arrayContaining(['--buffer-size', '512']));
    });

    it('applies the large default buffer size when none is persisted', async () => {
      mockBufferSize = undefined;
      mockFsExistsSync.mockReturnValue(true);
      const manager = new AudioEngineManager();
      jest.spyOn(manager, 'ping').mockResolvedValue(true);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      jest.spyOn(manager as any, 'startHealthCheck').mockImplementation(() => undefined);
      await manager.start();
      expect(lastSpawnArgs()).toEqual(
        expect.arrayContaining(['--buffer-size', String(DEFAULT_BUFFER_SIZE)]),
      );
    });
  });

  describe('crash recovery', () => {
    // Bring a manager up to a clean 'running' state with a registered recovery
    // handler, the health-check interval stubbed out, and ping forced to succeed.
    const startRunningManager = async (recovery: () => Promise<void>) => {
      mockFsExistsSync.mockReturnValue(true);
      const manager = new AudioEngineManager();
      jest.spyOn(manager, 'ping').mockResolvedValue(true);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      jest.spyOn(manager as any, 'startHealthCheck').mockImplementation(() => undefined);
      manager.setRecoveryHandler(recovery);
      await manager.start();
      return manager;
    };

    it('stores the handler via setRecoveryHandler', () => {
      const manager = new AudioEngineManager();
      const handler = jest.fn(async (): Promise<void> => {});
      manager.setRecoveryHandler(handler);
      expect(manager['recoveryHandler']).toBe(handler);
    });

    it('an engine that starts well and ends at once is started three times, not for ever; one that ran a minute counts anew', async () => {
      const manager = await startRunningManager(async () => undefined);
      let now = performance.now();
      const clock = jest.spyOn(performance, 'now').mockImplementation(() => now);
      jest.useFakeTimers({ doNotFake: ['performance'] });
      try {
        const end = async (afterMs: number): Promise<void> => {
          now += afterMs;
          mockProcess!.emit('exit', null, 'SIGSEGV');
          await jest.advanceTimersByTimeAsync(3000);
        };
        const starts = childProcess.spawn as unknown as jest.Mock;
        const from = starts.mock.calls.length;
        for (let i = 0; i < 5; i++) await end(1_000);
        expect(starts.mock.calls.length - from).toBe(3);
        expect(manager['lastStatus'].error).toContain('gave up after 3 restarts');
      } finally { clock.mockRestore(); jest.useRealTimers(); }

      const steady = await startRunningManager(async () => undefined);
      steady['restartAttempts'] = 3;
      steady['runningSince'] = performance.now() - 61_000;
      expect(steady['mayStartAgain']()).toBe(true);
      expect(steady['restartAttempts']).toBe(0);
    });

    it('invokes the recovery handler after an auto-restart following a crash', async () => {
      const recovery = jest.fn(async (): Promise<void> => {});
      const manager = await startRunningManager(recovery);

      // A successful first start is NOT a crash recovery.
      expect(recovery).not.toHaveBeenCalled();
      const crashedProc = mockProcess!;

      jest.useFakeTimers();
      // Engine killed by SIGSEGV (code === null, signal !== null).
      crashedProc.emit('exit', null, 'SIGSEGV');
      // The crash branch marks recovery in flight before scheduling the restart.
      expect(manager['recovering']).toBe(true);
      expect(manager['restartAttempts']).toBe(1);

      // Fast-forward past the 2000ms restart delay AND the 500ms port-release wait
      // inside doStart(), so the restarted start() runs to its success path and
      // fires the recovery handler.
      await jest.advanceTimersByTimeAsync(3000);
      jest.useRealTimers();

      expect(recovery).toHaveBeenCalledTimes(1);
      expect(manager['recovering']).toBe(false);
    });

    it('says that it starts, never that it is stopped, from the crash until it runs again', async () => {
      const manager = await startRunningManager(async () => undefined);
      const said = new Set<string>();
      jest.useFakeTimers();
      mockProcess!.emit('exit', null, 'SIGSEGV');
      for (let i = 0; i < 30; i++) {
        said.add(manager['lastStatus'].status);
        await jest.advanceTimersByTimeAsync(100);
      }
      jest.useRealTimers();
      expect([...said]).toEqual(['starting', 'running']);
    });

    it('does NOT invoke the recovery handler on a clean exit (code 0)', async () => {
      const recovery = jest.fn(async (): Promise<void> => {});
      const manager = await startRunningManager(recovery);
      const proc = mockProcess!;

      jest.useFakeTimers();
      proc.emit('exit', 0, null); // graceful shutdown — no restart, no recovery
      expect(manager['recovering']).toBe(false);
      await jest.advanceTimersByTimeAsync(3000);
      jest.useRealTimers();
      await Promise.resolve();

      expect(recovery).not.toHaveBeenCalled();
    });

    it('does NOT invoke the recovery handler when the stop was intentional', async () => {
      const recovery = jest.fn(async (): Promise<void> => {});
      const manager = await startRunningManager(recovery);
      const proc = mockProcess!;
      manager['intentionalStop'] = true; // as stop() would set

      jest.useFakeTimers();
      // Even a signal exit must not restart/recover when the stop was intentional.
      proc.emit('exit', null, 'SIGTERM');
      expect(manager['recovering']).toBe(false);
      await jest.advanceTimersByTimeAsync(3000);
      jest.useRealTimers();
      await Promise.resolve();

      expect(recovery).not.toHaveBeenCalled();
    });
  });
});
