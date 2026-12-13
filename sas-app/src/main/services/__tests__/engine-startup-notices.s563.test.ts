/**
 * S-563: a core start's `system.version` `startupNotices` (fdLimitLow, ...) are held for the core project session,
 * which does not listen yet at the launch handshake; each core spawn drops what was held for the previous process.
 * The S-481 start-path harness (engine-identity.test.ts): nothing spawns a process or opens a socket.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { EventEmitter } from 'events';

const CORE_VERSION_PROD = {
  version: 'sas-core 0.1.0-L1',
  engine: 'sas-core',
  build: 'production',
  buildId: '8ce8ec85d59f-20261105T000000Z',
  wire: 1,
  format: { schema: 'sas-project/1', formatVersion: 1 },
};
// ---------------------------------------------------------------------------
// The start path (AudioEngineManager), every external piece mocked
// ---------------------------------------------------------------------------

interface FakeProc extends EventEmitter {
  pid: number;
  killed: boolean;
  exitCode: number | null;
  signalCode: string | null;
  kill: jest.Mock<(signal?: string) => boolean>;
  stdout: EventEmitter;
  stderr: EventEmitter;
}

let spawned: FakeProc[] = [];
let checkOnly: { err: (Error & { code?: number | string; killed?: boolean }) | null; stdout: string; stderr: string } = { err: null, stdout: '', stderr: '' };
const handshake = jest.fn<(port: number, method: string) => Promise<{ ok: true; result: unknown } | { ok: false; error: string }>>();
const execFileMock = jest.fn();
let mockPackaged = false;
/** ports another listener holds (the port scan skips them) */
let takenPorts = new Set<number>();

jest.mock('../analytics', () => new Proxy({}, { get: () => jest.fn() }));
jest.mock('electron-store', () => ({
  __esModule: true,
  default: class {
    get(): undefined {
      return undefined;
    }
    set(): void {}
  },
}));
jest.mock('electron', () => ({
  app: {
    get isPackaged(): boolean {
      return mockPackaged;
    },
    getAppPath: (): string => '/mock/app/dist/main',
    getPath: (name: string): string => (name === 'home' ? '/mock/home' : '/mock/userData'),
  },
}));
jest.mock('fs', () => {
  const actual = jest.requireActual<typeof import('fs')>('fs');
  return {
    ...actual,
    existsSync: jest.fn(() => true),
    mkdirSync: jest.fn(),
    realpathSync: jest.fn((p: string) => p),
  };
});
jest.mock('child_process', () => ({
  spawn: jest.fn(() => {
    const { EventEmitter: EE } = jest.requireActual<typeof import('events')>('events');
    const proc = new EE() as FakeProc;
    proc.pid = 40000 + spawned.length;
    proc.killed = false;
    proc.exitCode = null;
    proc.signalCode = null;
    proc.kill = jest.fn((signal?: string) => {
      proc.killed = true;
      proc.signalCode = signal ?? 'SIGTERM';
      proc.emit('exit', null, signal ?? 'SIGTERM');
      return true;
    });
    proc.stdout = new EE();
    proc.stderr = new EE();
    spawned.push(proc);
    return proc;
  }),
  execSync: jest.fn(() => ''),
  execFile: jest.fn((...args: unknown[]) => {
    execFileMock(...args);
    const cb = args[args.length - 1] as (e: unknown, out: string, err: string) => void;
    cb(checkOnly.err, checkOnly.stdout, checkOnly.stderr);
  }),
}));
jest.mock('../../../audio-engine/port-utils', () => ({
  findAvailablePort: jest.fn(async (p: number) => {
    let port = p;
    while (takenPorts.has(port)) port++;
    return port;
  }),
}));
// Belt and braces: no test here may reach a real socket (stop()'s graceful shutdown, a fresh-socket ping).
jest.mock('net', () => {
  const { EventEmitter: EE } = jest.requireActual<typeof import('events')>('events');
  return {
    Socket: jest.fn().mockImplementation(() => {
      const socket = new EE() as InstanceType<typeof EE> & { connect: () => void; write: () => void; destroy: () => void };
      socket.connect = (): void => {
        void Promise.resolve().then(() => socket.emit('error', new Error('net is mocked in this suite')));
      };
      socket.write = (): void => undefined;
      socket.destroy = (): void => undefined;
      return socket;
    }),
  };
});
jest.mock('../../../audio-engine/port-registry', () => ({ setAudioEnginePort: jest.fn() }));
jest.mock('../engine-handshake', () => ({
  requestOverFreshSocket: (port: number, method: string): Promise<unknown> => handshake(port, method),
}));

import { AudioEngineManager } from '../audio-engine-manager';
import { resetEngineCapabilities } from '../engine-capabilities';

const PROD_CHECK = 'sas-core: flags allowed (port 9998, …); sas-guard build: production (S-469 C-1 D-292, C-3 D-293)\n';

function managerFor(): AudioEngineManager {
  const m = new AudioEngineManager(9998);
  jest.spyOn(m, 'ping').mockResolvedValue(true);
  return m;
}

function answer(map: Record<string, unknown>): void {
  handshake.mockImplementation(async (_port: number, method: string) =>
    method in map ? { ok: true as const, result: map[method] } : { ok: false as const, error: `${method}: not served` }
  );
}

import { holdEngineNotice, takeHeldEngineNotices, coreEngineStartGeneration } from '../core-project-state';

describe('S-563: the launch handshake holds the core\'s startup notices', () => {
  let spies: Array<ReturnType<typeof jest.spyOn>> = [];
  beforeEach(() => {
    spawned = [];
    handshake.mockReset();
    execFileMock.mockReset();
    checkOnly = { err: null, stdout: PROD_CHECK, stderr: '' };
    resetEngineCapabilities();
    mockPackaged = false;
    takenPorts = new Set<number>();
    takeHeldEngineNotices();
    spies = [jest.spyOn(console, 'log').mockImplementation(() => undefined), jest.spyOn(console, 'warn').mockImplementation(() => undefined), jest.spyOn(console, 'error').mockImplementation(() => undefined)];
  });
  afterEach(() => {
    for (const s of spies) s.mockRestore();
    takeHeldEngineNotices();
  });

  async function settle(m: AudioEngineManager): Promise<void> {
    const timer = (m as unknown as { healthCheckInterval: NodeJS.Timeout | null }).healthCheckInterval;
    if (timer) clearInterval(timer);
  }

  it('core: the stale hold is dropped at the spawn, and the startupNotices are held after the identity check', async () => {
    holdEngineNotice({ kind: 'deviceRefused', device: 'old engine' });
    const fd = { kind: 'fdLimitLow', softLimit: 256, hardLimit: null, fdBudget: 590, clientCap: 1, maxClients: 32 };
    answer({ 'system.version': { ...CORE_VERSION_PROD, startupNotices: [fd] }, 'system.methods': { methods: [] } });
    const before = coreEngineStartGeneration();
    const m = managerFor();
    const status = await m.start();
    await settle(m);
    expect(status.status).toBe('running');
    expect(coreEngineStartGeneration()).toBe(before + 1);
    expect(takeHeldEngineNotices()).toEqual([fd]);
  });

  it('core with no startupNotices (an older core): nothing held', async () => {
    answer({ 'system.version': CORE_VERSION_PROD, 'system.methods': { methods: [] } });
    const m = managerFor();
    await m.start();
    await settle(m);
    expect(takeHeldEngineNotices()).toEqual([]);
  });
});
