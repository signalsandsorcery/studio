/**
 * S-189: the health check excused EVERY missed ping while a render held the lock — so an engine that
 * hung during a long arrangement prep was never restarted until the lock let go (30 min worst case).
 * Now a render excuses a busy engine only: a miss counts when the engine has said NOTHING (no
 * response, no event) for RENDER_SILENCE_RESTART_MS while our own loop ran fine. A hung engine
 * during a prep render restarts in about a minute; a busy-but-talking one never does.
 * Harness: audio-engine-manager-false-health.test.ts, with the render lock mocked and the engine's
 * silence growing with the fake clock.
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

// S-189: the engine's silence grows with the (fake) clock from its last word; null = never heard.
let mockLastHeardAt: number | null = null;
let mockLoopStall = 0;
jest.mock('../../../audio-engine/engine-liveness', () => ({
  msSinceEngineMessage: (): number | null => (mockLastHeardAt === null ? null : Date.now() - mockLastHeardAt),
  takeEventLoopStallMs: (): number => mockLoopStall,
}));
// The render lock as the health check reads it.
let mockInRender = false;
let mockReleasedAt: number | null = null;
jest.mock('../transition-render-lock', () => ({
  isTransitionRenderInProgress: (): boolean => mockInRender,
  getTransitionRenderLockLastReleasedAt: (): number | null => mockReleasedAt,
}));

// Import after mocking
import { AudioEngineManager } from '../audio-engine-manager';
import { LOOP_STALL_EXCUSE_MS, RENDER_SILENCE_RESTART_MS } from '../audio-engine-manager';
import { reserveRecordingProjectChange } from '../core-recording-store';
import { audio_engine_restart } from '../../tools/app-care-tools';

// The tool asks this suite's manager.
let mockStarting = false;
let mockManager: AudioEngineManager;
jest.mock('../audio-engine-manager', () => ({ ...(jest.requireActual('../audio-engine-manager') as object), getAudioEngineManager: () => mockManager }));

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
  mockLastHeardAt = Date.now();
  mockLoopStall = 0;
  mockInRender = true; // a prep render holds the lock throughout unless a test says otherwise
  mockReleasedAt = null;
});

const missedPing = { alive: false, messageThreadStallMs: null, pendingRequests: null };
/** Advance the fake clock tick by tick until the engine is stopped; the ms it took (or null). */
async function msUntilRestart(stop: jest.Mock, maxMs: number, talkEveryMs?: number): Promise<number | null> {
  for (let t = 0; t < maxMs; t += 1_000) {
    if (talkEveryMs !== undefined && t % talkEveryMs === 0) mockLastHeardAt = Date.now(); // a response / an event
    await jest.advanceTimersByTimeAsync(1_000);
    if (stop.mock.calls.length > 0) return t + 1_000;
  }
  return null;
}

describe('S-189: a hung engine during a render restarts; a busy one never does', () => {
  it('hung during a prep render (pings miss, nothing heard): restarts about a minute after its last word — with recovery', async () => {
    const { m, stop } = managerWith(missedPing);
    runHealthCheck(m);
    const took = await msUntilRestart(stop, 5 * 60_000);
    expect(took).not.toBeNull();
    expect(took).toBeGreaterThanOrEqual(RENDER_SILENCE_RESTART_MS);
    expect(took).toBeLessThanOrEqual(RENDER_SILENCE_RESTART_MS + 10_000); // the next 10 s tick
    expect(stop).toHaveBeenCalledTimes(1);
    expect(recovering(m)).toBe(true);
  });

  it('busy but talking during a render (pings miss, it answers other calls every 5 s): never restarts — 10 minutes', async () => {
    const { m, stop } = managerWith(missedPing);
    runHealthCheck(m);
    expect(await msUntilRestart(stop, 10 * 60_000, 5_000)).toBeNull();
    expect(failures(m)).toBe(0);
    expect(recovering(m)).toBe(false);
  });

  it('talking slowly (every 50 s) through a long render is still busy, not hung', async () => {
    const { m, stop } = managerWith(missedPing);
    runHealthCheck(m);
    expect(await msUntilRestart(stop, 10 * 60_000, 50_000)).toBeNull();
  });

  it('it talked, then went silent mid-render: the minute counts from its last word', async () => {
    const { m, stop } = managerWith(missedPing);
    runHealthCheck(m);
    expect(await msUntilRestart(stop, 2 * 60_000, 5_000)).toBeNull(); // two busy minutes
    const took = await msUntilRestart(stop, 5 * 60_000); // now it says nothing
    expect(took).toBeGreaterThanOrEqual(RENDER_SILENCE_RESTART_MS - 5_000);
    expect(took).toBeLessThanOrEqual(RENDER_SILENCE_RESTART_MS + 10_000);
  });

  it('our own event loop stalled on that tick: not then (we may not have read its messages) — the next tick', async () => {
    const { m, stop } = managerWith(missedPing);
    runHealthCheck(m);
    mockLoopStall = LOOP_STALL_EXCUSE_MS + 500;
    expect(await msUntilRestart(stop, RENDER_SILENCE_RESTART_MS + 10_000)).toBeNull();
    mockLoopStall = 0;
    expect(await msUntilRestart(stop, 10_000)).not.toBeNull();
  });

  it('the post-render grace window excuses a settling engine, not a silent one', async () => {
    const { m, stop } = managerWith(missedPing);
    mockInRender = false;
    runHealthCheck(m);
    mockLastHeardAt = Date.now() - RENDER_SILENCE_RESTART_MS; // silent a minute already
    mockReleasedAt = Date.now() + 9_000; // the lock lets go just before the first tick
    expect(await msUntilRestart(stop, 10_000)).toBe(10_000);
  });

  it('never heard from (null) during a render: excused as before', async () => {
    const { m, stop } = managerWith(missedPing);
    mockLastHeardAt = null;
    runHealthCheck(m);
    expect(await msUntilRestart(stop, 5 * 60_000)).toBeNull();
  });

  it('out of restart attempts: no restart, the status says it is not responding', async () => {
    const { m, stop } = managerWith(missedPing);
    (m as unknown as { restartAttempts: number }).restartAttempts = 3;
    runHealthCheck(m);
    expect(await msUntilRestart(stop, 3 * 60_000)).toBeNull();
    expect((m as unknown as { lastStatus: { status: string } }).lastStatus.status).toBe('error');
  });
});

describe('a restart that is asked for while a recording runs', () => {
  const heldByRecording = async (pings: Ping[]): Promise<{ answer: unknown; restarted: number; asked: number; tookMs: number; stillHeld: boolean }> => {
    const { m, stop, start } = managerWith(missedPing);
    const ping = jest.fn(async () => pings.length > 1 ? pings.shift()! : pings[0]!);
    Object.assign(m, { pingDetailed: ping, lastStatus: { status: mockStarting ? 'starting' : 'running' } });
    mockManager = m;
    const recording = reserveRecordingProjectChange()!;
    const begun = Date.now();
    let answer: unknown;
    void audio_engine_restart.handler({}).then((said) => { answer = said; });
    for (let t = 0; t < 30_000 && answer === undefined; t += 100) await jest.advanceTimersByTimeAsync(100);
    const stillHeld = reserveRecordingProjectChange() === undefined;
    recording();
    return { answer, restarted: Math.max(stop.mock.calls.length, start.mock.calls.length), asked: ping.mock.calls.length, tookMs: Date.now() - begun, stillHeld };
  };
  const answered = { alive: true, messageThreadStallMs: 0, pendingRequests: 0 };
  const refused = { success: false, error: 'recording_in_progress' };
  beforeEach(() => { mockInRender = false; mockStarting = false; mockLastHeardAt = Date.now() - 1_000; });

  it.each([1, 2])('%s missed answers are a busy machine: refused, the recording goes on', async (missed) => {
    const { answer, restarted, stillHeld } = await heldByRecording([...Array<Ping>(missed).fill(missedPing), answered]);
    expect({ answer, restarted, stillHeld }).toEqual({ answer: expect.objectContaining(refused), restarted: 0, stillHeld: true });
  });

  it('an engine that says anything meanwhile is not hung', async () => {
    const talking = setInterval(() => { mockLastHeardAt = Date.now(); }, 400);
    const { answer, restarted } = await heldByRecording([missedPing]);
    clearInterval(talking);
    expect([answer, restarted]).toEqual([expect.objectContaining(refused), 0]);
  });

  it('nor is one that is just starting', async () => {
    mockStarting = true;
    const { answer, restarted } = await heldByRecording([missedPing]);
    expect([answer, restarted]).toEqual([expect.objectContaining(refused), 0]);
  });

  it('a hung engine is restarted, after three misses spread over seconds', async () => {
    const { answer, restarted, asked, tookMs } = await heldByRecording([missedPing]);
    expect([answer, restarted, asked]).toEqual([expect.objectContaining({ success: true }), 1, 3]);
    expect(tookMs).toBeGreaterThanOrEqual(3_000);
  });

  it('while something renders, the engine has to be silent for as long as the health timer wants', async () => {
    const { m } = managerWith(missedPing);
    mockInRender = true;
    const ask = async (): Promise<boolean> => { const said = m.noLongerAnswers(); await jest.advanceTimersByTimeAsync(5_000); return said; };
    expect(await ask()).toBe(false);
    mockLastHeardAt = Date.now() - RENDER_SILENCE_RESTART_MS;
    expect(await ask()).toBe(true);
  });
});
