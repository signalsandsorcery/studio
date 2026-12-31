/**
 * S-182 (yapyap, 10-02): an AUTO-restart — three failed health checks, or a deadlocked message
 * thread — brings the engine back with an EMPTY Edit, exactly like a crash. It must take the
 * crash-recovery path (the next good start() runs the recovery handler that reopens the bound
 * project). Before S-182 only a crash did, and the app was left with "Nothing is built".
 * Harness: audio-engine-manager.test.ts (process / net / fs mocked); the real health-check loop
 * runs on fake timers with pingDetailed / stop / start stubbed.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type { EventEmitter } from 'events';

// Mock configuration
const mockIsPackaged = false;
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

// The mocked modules read these; this suite never reassigns them (no spawn / socket / fs work runs).
const mockFsExistsSync: jest.Mock = jest.fn(() => true);
const mockSocketConnect: jest.Mock = jest.fn();
const mockSocketWrite: jest.Mock = jest.fn();
const mockSocketDestroy: jest.Mock = jest.fn();
const mockSocketOn: jest.Mock | undefined = undefined;
const mockExecSync: jest.Mock = jest.fn(() => '');
const mockBufferSize: number | undefined = undefined;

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
import { AudioEngineManager } from '../audio-engine-manager';
import { STALL_RESTART_MS } from '../engine-health-policy';

type Ping = { alive: boolean; messageThreadStallMs: number | null; pendingRequests: number | null };

function managerWith(ping: Ping): { m: AudioEngineManager; stop: jest.Mock; start: jest.Mock } {
  const m = new AudioEngineManager(10200);
  const internals = m as unknown as Record<string, unknown>;
  internals.process = { pid: 4242, killed: false };
  internals.pingDetailed = jest.fn(async () => ping);
  const stop = jest.fn(async () => undefined);
  const start = jest.fn(async () => ({ status: 'running' }));
  internals.stop = stop;
  internals.start = start;
  return { m, stop, start };
}
const recovering = (m: AudioEngineManager): boolean => (m as unknown as { recovering: boolean }).recovering;
const runHealthCheck = (m: AudioEngineManager): void => (m as unknown as { startHealthCheck(): void }).startHealthCheck();

beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('S-182: every auto-restart reopens the project', () => {
  it('three failed health checks → stop, then start with recovery armed', async () => {
    const { m, stop, start } = managerWith({ alive: false, messageThreadStallMs: null, pendingRequests: null });
    runHealthCheck(m);
    for (let i = 0; i < 3; i++) await jest.advanceTimersByTimeAsync(10_000);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(recovering(m)).toBe(true);
    expect(start).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(2_000);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('a deadlocked message thread → the same recovery restart', async () => {
    const { m, stop, start } = managerWith({ alive: true, messageThreadStallMs: STALL_RESTART_MS + 1000, pendingRequests: 7 });
    runHealthCheck(m);
    await jest.advanceTimersByTimeAsync(10_000);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(recovering(m)).toBe(true);
    await jest.advanceTimersByTimeAsync(2_000);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('the health timer leaves an engine on its way back as starting, and calls one that is gone stopped', async () => {
    const { m } = managerWith({ alive: true, messageThreadStallMs: null, pendingRequests: null });
    const internals = m as unknown as { process: unknown; lastStatus: { status: string } };
    internals.process = null;
    internals.lastStatus = { status: 'starting' };
    runHealthCheck(m);
    await jest.advanceTimersByTimeAsync(10_000);
    expect(internals.lastStatus.status).toBe('starting');
    internals.lastStatus = { status: 'running' };
    await jest.advanceTimersByTimeAsync(10_000);
    expect(internals.lastStatus.status).toBe('stopped');
  });

  it('two failures then a pong: no restart, nothing armed', async () => {
    const ping: Ping = { alive: false, messageThreadStallMs: null, pendingRequests: null };
    const { m, stop } = managerWith(ping);
    runHealthCheck(m);
    await jest.advanceTimersByTimeAsync(20_000);
    ping.alive = true;
    await jest.advanceTimersByTimeAsync(10_000);
    expect(stop).not.toHaveBeenCalled();
    expect(recovering(m)).toBe(false);
  });

  it('no auto-restart site bypasses the recovery path (source guard)', () => {
    const src = jest.requireActual<typeof import('fs')>('fs').readFileSync(require.resolve('../audio-engine-manager'), 'utf8');
    // A "stop(); setTimeout(() => this.start()" restart anywhere but restartAndRecover's own body
    // would come back with an empty Edit.
    // S-481 N2/N5: the restart now goes through the one restart owner (scheduleRestart), same 2 s.
    const restarts = [...src.matchAll(/this\.stop\(\);\s*(?:setTimeout\(\(\) => this\.start\(\), 2000\)|void this\.scheduleRestart\(2000\));/g)];
    const outside = restarts.filter((m) => !src.slice(Math.max(0, (m.index ?? 0) - 200), m.index).includes('private restartAndRecover(): void {'));
    expect(restarts.length).toBeGreaterThanOrEqual(1); // the helper itself
    expect(outside).toHaveLength(0);
  });
});
