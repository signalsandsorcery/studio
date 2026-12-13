/**
 * S-183 (yapyap, 10-02): three "failed" health pings restarted an engine that completed 59 other
 * calls meanwhile, and the restart crashed it (S-184) — twice today. A missed ping now counts only
 * when the engine sent NOTHING lately and our own event loop didn't stall; a silent engine still
 * restarts after three. Harness: audio-engine-manager-auto-restart-recovery.test.ts (fake timers,
 * pingDetailed / stop / start stubbed) with the liveness facts mocked.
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

// S-183: the two facts the health check consults — controlled per test.
let mockAnsweredAgo: number | null = null;
let mockLoopStall = 0;
jest.mock('../../../audio-engine/engine-liveness', () => ({
  msSinceEngineMessage: (): number | null => mockAnsweredAgo,
  takeEventLoopStallMs: (): number => mockLoopStall,
}));

// Import after mocking
import { AudioEngineManager } from '../audio-engine-manager';
import { ENGINE_ANSWERED_GRACE_MS, LOOP_STALL_EXCUSE_MS } from '../audio-engine-manager';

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

const failures = (m: AudioEngineManager): number => (m as unknown as { consecutiveHealthCheckFailures: number }).consecutiveHealthCheckFailures;

beforeEach(() => {
  mockAnsweredAgo = null;
  mockLoopStall = 0;
});

describe('S-183: a missed ping is not always a dead engine', () => {
  it('the engine keeps answering other calls: misses never count, no restart', async () => {
    const { m, stop } = managerWith({ alive: false, messageThreadStallMs: null, pendingRequests: null });
    mockAnsweredAgo = 400; // the shared bridge heard from it 0.4 s ago
    runHealthCheck(m);
    for (let i = 0; i < 6; i++) await jest.advanceTimersByTimeAsync(10_000);
    expect(stop).not.toHaveBeenCalled();
    expect(recovering(m)).toBe(false);
    expect(failures(m)).toBe(0);
  });

  it('proof of life resets misses already counted', async () => {
    const { m, stop } = managerWith({ alive: false, messageThreadStallMs: null, pendingRequests: null });
    runHealthCheck(m);
    await jest.advanceTimersByTimeAsync(20_000); // two genuine misses
    expect(failures(m)).toBe(2);
    mockAnsweredAgo = ENGINE_ANSWERED_GRACE_MS - 1;
    await jest.advanceTimersByTimeAsync(10_000);
    expect(failures(m)).toBe(0);
    expect(stop).not.toHaveBeenCalled();
  });

  it('our own event loop stalled: the miss is not counted (and earlier ones stay as they were)', async () => {
    const { m, stop } = managerWith({ alive: false, messageThreadStallMs: null, pendingRequests: null });
    runHealthCheck(m);
    await jest.advanceTimersByTimeAsync(20_000);
    expect(failures(m)).toBe(2);
    mockLoopStall = LOOP_STALL_EXCUSE_MS + 200;
    await jest.advanceTimersByTimeAsync(10_000);
    expect(failures(m)).toBe(2);
    expect(stop).not.toHaveBeenCalled();
    mockLoopStall = 0;
    await jest.advanceTimersByTimeAsync(10_000); // a real third miss
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('a genuinely silent engine (nothing heard, our loop fine) still restarts after three — with recovery', async () => {
    const { m, stop } = managerWith({ alive: false, messageThreadStallMs: null, pendingRequests: null });
    mockAnsweredAgo = ENGINE_ANSWERED_GRACE_MS + 5_000; // heard from it, but long ago
    runHealthCheck(m);
    for (let i = 0; i < 3; i++) await jest.advanceTimersByTimeAsync(10_000);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(recovering(m)).toBe(true);
  });
});
