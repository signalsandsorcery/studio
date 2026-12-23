/**
 * S-481 (doc 12 §1.2 waitForReady, K7; S-469 C-6): the engine identity check, pure, and the start path around it in
 * AudioEngineManager: a mismatch is fatal and never restarted; the flag-off app reads nothing new; the core passes
 * its --check-only first and then reports its capabilities. Nothing here spawns a process or opens a socket: the
 * child, the handshake and the ping are mocked (tests never touch :9998).
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { EventEmitter } from 'events';
import * as path from 'path';
import { checkEngineIdentity } from '../engine-identity';
import { CORE_PROFILE } from '../engine-profile';

const CORE_VERSION_PROD = {
  version: 'sas-core 0.1.0-L1',
  engine: 'sas-core',
  build: 'production',
  buildId: '8ce8ec85d59f-20261105T000000Z',
  wire: 1,
  format: { schema: 'sas-project/1', formatVersion: 1 },
};
const CORE_VERSION_LAB = { ...CORE_VERSION_PROD, build: 'lab', buildId: 'lab' };

describe('checkEngineIdentity (pure)', () => {
  const dev = { packaged: false, allowLabCore: false };
  const packaged = { packaged: true, allowLabCore: false };

  it('refuses a reply with no version, or a version that is not the core', () => {
    expect(checkEngineIdentity(CORE_PROFILE, 'pong', dev).ok).toBe(false);
    expect(checkEngineIdentity(CORE_PROFILE, null, dev).ok).toBe(false);
    expect(checkEngineIdentity(CORE_PROFILE, { version: 'banana' }, dev).ok).toBe(false);
  });

  it('accepts a production core and keeps its build, wire and format', () => {
    const v = checkEngineIdentity(CORE_PROFILE, CORE_VERSION_PROD, packaged);
    expect(v).toEqual({
      ok: true,
      identity: {
        kind: 'core',
        version: 'sas-core 0.1.0-L1',
        build: 'production',
        buildId: '8ce8ec85d59f-20261105T000000Z',
        wire: 1,
        format: { schema: 'sas-project/1', formatVersion: 1 },
      },
    });
  });

  it('K7: a packaged app refuses a lab core, even when asked for one', () => {
    expect(checkEngineIdentity(CORE_PROFILE, CORE_VERSION_LAB, packaged).ok).toBe(false);
    expect(checkEngineIdentity(CORE_PROFILE, CORE_VERSION_LAB, { packaged: true, allowLabCore: true }).ok).toBe(false);
  });

  it('a dev app runs a lab core only when the launch asked for one, and then only a lab core', () => {
    expect(checkEngineIdentity(CORE_PROFILE, CORE_VERSION_LAB, dev).ok).toBe(false);
    expect(checkEngineIdentity(CORE_PROFILE, CORE_VERSION_LAB, { packaged: false, allowLabCore: true }).ok).toBe(true);
    expect(checkEngineIdentity(CORE_PROFILE, CORE_VERSION_PROD, { packaged: false, allowLabCore: true }).ok).toBe(false);
  });

  it('refuses the C++ engine where the core was launched', () => {
    expect(checkEngineIdentity(CORE_PROFILE, { version: '1.42.0' }, dev).ok).toBe(false);
  });

  it('refuses a core with no build, no buildId, or a wire this app does not speak', () => {
    expect(checkEngineIdentity(CORE_PROFILE, { ...CORE_VERSION_PROD, build: undefined }, dev).ok).toBe(false);
    expect(checkEngineIdentity(CORE_PROFILE, { ...CORE_VERSION_PROD, buildId: 'lab' }, dev).ok).toBe(false);
    expect(checkEngineIdentity(CORE_PROFILE, { ...CORE_VERSION_PROD, buildId: undefined }, dev).ok).toBe(false);
    expect(checkEngineIdentity(CORE_PROFILE, { ...CORE_VERSION_PROD, wire: 2 }, dev).ok).toBe(false);
  });
});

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

import { AudioEngineManager, type AudioEngineStatus } from '../audio-engine-manager';
import { getEngineCapabilities, resetEngineCapabilities } from '../engine-capabilities';
import { _resetEngineBootNoticeForTests, peekEngineBootNotice, takeEngineBootNoticeForToast } from '../engine-impl-flag';
import * as childProcess from 'child_process';
import { logsDirUnder } from '../../../shared/paths';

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

describe('AudioEngineManager start: identity + capabilities (S-481)', () => {
  let logSpy: ReturnType<typeof jest.spyOn>;
  let warnSpy: ReturnType<typeof jest.spyOn>;
  let errSpy: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    spawned = [];
    handshake.mockReset();
    answer({ 'system.version': CORE_VERSION_PROD, 'system.methods': { methods: [] } });
    execFileMock.mockReset();
    (childProcess.spawn as unknown as jest.Mock).mockClear();
    checkOnly = { err: null, stdout: PROD_CHECK, stderr: '' };
    resetEngineCapabilities();
    delete process.env.SAS_CORE_LAB;
    delete process.env.SAS_ENGINE_DUMMY_DEVICE;
    mockPackaged = false;
    takenPorts = new Set<number>();
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    errSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    logSpy.mockRestore();
    warnSpy.mockRestore();
    errSpy.mockRestore();
  });

  /** Stop the health timer a good start arms (never stop(): it would open a socket to the port). */
  async function settle(m: AudioEngineManager): Promise<void> {
    const timer = (m as unknown as { healthCheckInterval: NodeJS.Timeout | null }).healthCheckInterval;
    if (timer) clearInterval(timer);
  }

  it('a mismatch is fatal: the wrong engine is stopped and never restarted', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      answer({ 'system.version': { version: '1.42.0' } });
      const m = managerFor();
      const p = m.start();
      await jest.advanceTimersByTimeAsync(600);
      const status = await p;
      expect(status.status).toBe('error');
      expect(status.error).toMatch(/identity mismatch/);
      expect(spawned).toHaveLength(1);
      expect(spawned[0].kill).toHaveBeenCalledWith('SIGTERM');
      await jest.advanceTimersByTimeAsync(10_000);
      expect(spawned).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('core-only: the core passes --check-only, then answers its identity and its methods', async () => {
    answer({
      'system.version': CORE_VERSION_PROD,
      'system.methods': { methods: ['scene.renderOnly', 'plugin.scan'], early: ['plugin.scan'] },
    });
    const m = managerFor();
    const status = await m.start();
    await settle(m);
    expect(status.status).toBe('running');
    expect(status.version).toBe('sas-core 0.1.0-L1');
    // the check ran with the launch flags + --check-only
    const [bin, args] = execFileMock.mock.calls[0] as [string, string[]];
    expect(bin).toMatch(/sas-core[/\\]arm64[/\\]sas-core$|sas-core[/\\]x86_64[/\\]sas-core$|sas-core\.exe$/);
    expect(args).toEqual(['--port', '9998', '--buffer-size', expect.any(String), '--crash-log', expect.any(String), '--check-only']);
    // spawned with the same flags, minus --check-only, and SAS_EXIT_WITH_PARENT
    const call = (childProcess.spawn as unknown as jest.Mock).mock.calls[0] as [string, string[], { env: NodeJS.ProcessEnv }];
    expect(call[1]).toEqual(args.slice(0, -1));
    expect(call[2].env.SAS_EXIT_WITH_PARENT).toBe('1');
    const caps = getEngineCapabilities();
    expect(caps.source).toBe('system.methods');
    expect(caps.flags.sceneRender).toBe(true);
    expect(caps.flags.pluginScan).toBe(false);
    expect(m.getIdentity()?.build).toBe('production');
  });

  it('a core with no system.methods runs with every capability off', async () => {
    answer({ 'system.version': CORE_VERSION_PROD });
    const m = managerFor();
    const status = await m.start();
    await settle(m);
    expect(status.status).toBe('running');
    expect(getEngineCapabilities().source).toBe('unavailable');
  });

  it('a lab binary is never run as the app\'s engine (the marker check)', async () => {
    checkOnly = { err: null, stdout: 'sas-core: flags allowed (…); sas-guard build: lab (D-229 rings 2, 3 and 5 enforced)\n', stderr: '' };
    const m = managerFor();
    const status = await m.start();
    expect(status.status).toBe('error');
    expect(status.error).toMatch(/expected a production engine core/);
    expect(childProcess.spawn).not.toHaveBeenCalled();
  });

  it('a refused --check-only (exit 78) stops the launch before any spawn', async () => {
    const e = Object.assign(new Error('Command failed'), { code: 78 });
    checkOnly = { err: e, stdout: '', stderr: 'sas-core: REFUSED: --crash-log: not canonical\n' };
    const m = managerFor();
    const status = await m.start();
    expect(status.status).toBe('error');
    expect(status.error).toMatch(/refused its launch flags \(exit 78\)/);
    expect(childProcess.spawn).not.toHaveBeenCalled();
  });

  // --- ruling B2: nothing after the spawn is fatal ---------------------------------------------------------

  /** A manager whose engine exits with `codes[i]` on start i, and answers on the first start past them. */
  function exitingCore(codes: number[]): AudioEngineManager {
    const m = new AudioEngineManager(9998);
    jest.spyOn(m, 'ping').mockImplementation(async () => {
      const i = spawned.length - 1;
      const proc = spawned[i];
      if (proc && i < codes.length) {
        if (!proc.killed) {
          proc.killed = true;
          proc.exitCode = codes[i];
          proc.emit('exit', codes[i], null);
        }
        return false;
      }
      return true;
    });
    return m;
  }

  it('B2: a 78 after a passed --check-only is a start failure: restarted, and the next start runs', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      answer({ 'system.version': CORE_VERSION_PROD, 'system.methods': { methods: [] } });
      const m = exitingCore([78]);
      const first = m.start();
      await jest.advanceTimersByTimeAsync(1_200);
      const errors = (console.error as unknown as jest.Mock).mock.calls.map((c) => String(c.join(' ')));
      expect(errors.some((e) => /could not start \(exit 78/.test(e))).toBe(true);
      expect(errors.some((e) => /refused its launch flags/.test(e))).toBe(false);
      await jest.advanceTimersByTimeAsync(5_000);
      expect(spawned).toHaveLength(2);
      // N5: the caller's promise settles on the final outcome (the restart), not on the first attempt's error
      expect((await first).status).toBe('running');
      await settle(m);
    } finally {
      jest.useRealTimers();
    }
  });

  it('B2: a 78 on every start gives up after the budget with an error naming the crash log', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const m = exitingCore([78, 78, 78, 78, 78]);
      void m.start();
      await jest.advanceTimersByTimeAsync(30_000);
      expect(spawned).toHaveLength(4); // the first start + 3 restarts
      const st = (m as unknown as { lastStatus: { status: string; error?: string } }).lastStatus;
      expect(st.status).toBe('error');
      expect(st.error).toMatch(/gave up after 3 restarts/);
      const logDir = process.platform === 'darwin'
        ? path.join('/mock/home', 'Library', 'Logs')
        : logsDirUnder('/mock/home', '/mock/userData');
      const lastCrashLog = path.join(logDir, `sas-core-crash-${spawned[3].pid}.log`);
      expect(st.error).toContain(`crash log: ${lastCrashLog};`);
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([0xc0000409, 0xc0000409 | 0])(
    'an engine that aborted itself on Windows (%d) is restarted; the message says so and names no crash log',
    async (code) => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      try {
        const m = exitingCore([code, code, code, code, code]);
        void m.start();
        await jest.advanceTimersByTimeAsync(30_000);
        expect(spawned).toHaveLength(4);
        const st = (m as unknown as { lastStatus: { status: string; error?: string } }).lastStatus;
        expect(st.status).toBe('error');
        expect(st.error).toMatch(/stopped by itself after an internal error \(code 0xC0000409; Windows keeps no crash log for this\); gave up after 3 restarts/);
        expect(st.error).not.toContain('sas-core-crash-');
      } finally {
        jest.useRealTimers();
      }
    }
  );

  it('B2: a 69 keeps the legacy recovery: the restart rescans and moves to the next free port', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      answer({ 'system.version': CORE_VERSION_PROD, 'system.methods': { methods: [] } });
      const m = exitingCore([69]);
      const ping = m.ping as unknown as jest.Mock;
      const impl = ping.getMockImplementation() as () => Promise<boolean>;
      ping.mockImplementation(async () => {
        if (spawned.length === 1) takenPorts.add(9998); // another listener won 9998
        return impl();
      });
      void m.start();
      await jest.advanceTimersByTimeAsync(6_000);
      expect(spawned).toHaveLength(2);
      const second = (childProcess.spawn as unknown as jest.Mock).mock.calls[1] as [string, string[]];
      expect(second[1].slice(0, 2)).toEqual(['--port', '9999']);
      await settle(m);
    } finally {
      jest.useRealTimers();
    }
  });

  // --- ruling B1: transport failures are retried ---------------------------------------------------------

  it('B1 core: a system.version that times out is retried, never fatal', async () => {
    const version = CORE_VERSION_PROD;
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      let versionCalls = 0;
      handshake.mockImplementation(async (_p: number, method: string) => {
        if (method === 'system.version') {
          versionCalls++;
          // the first start's two reads both time out; the restart's read answers
          if (versionCalls <= 2) return { ok: false as const, error: 'system.version: no reply within 3000 ms' };
          return { ok: true as const, result: version };
        }
        return { ok: true as const, result: { methods: [] } };
      });
      const m = managerFor();
      const first = m.start();
      await jest.advanceTimersByTimeAsync(1_000);
      expect((m as unknown as { lastStatus: { error?: string } }).lastStatus.error).toMatch(/identity read failed/);
      expect(spawned[0].kill).toHaveBeenCalledWith('SIGTERM'); // the unconfirmed engine is ended…
      await jest.advanceTimersByTimeAsync(4_000);
      expect(spawned).toHaveLength(2); // …and started again
      expect((await first).status).toBe('running'); // N5: awaitable to the final outcome
      await settle(m);
    } finally {
      jest.useRealTimers();
    }
  });

  it('B1 core: a closed socket on system.version is retried; the budget ends in an error, not silence', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      handshake.mockResolvedValue({ ok: false, error: 'system.version: the engine closed the connection' });
      const m = managerFor();
      void m.start();
      await jest.advanceTimersByTimeAsync(30_000);
      expect(spawned).toHaveLength(4);
      const st = (m as unknown as { lastStatus: { status: string; error?: string } }).lastStatus;
      expect(st.status).toBe('error');
      expect(st.error).toMatch(/gave up after 3 restarts/);
    } finally {
      jest.useRealTimers();
    }
  });

  it('B1 core: a --check-only that times out is retried; a passing retry spawns', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      answer({ 'system.version': CORE_VERSION_PROD, 'system.methods': { methods: [] } });
      const timedOut = Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM' });
      checkOnly = { err: timedOut, stdout: '', stderr: '' };
      const m = managerFor();
      const first = m.start();
      await jest.advanceTimersByTimeAsync(600);
      expect((m as unknown as { lastStatus: { error?: string } }).lastStatus.error).toMatch(/did not run/);
      expect(childProcess.spawn).not.toHaveBeenCalled();
      checkOnly = { err: null, stdout: PROD_CHECK, stderr: '' };
      await jest.advanceTimersByTimeAsync(3_000);
      expect(spawned).toHaveLength(1);
      expect((await first).status).toBe('running');
      await settle(m);
    } finally {
      jest.useRealTimers();
    }
  });

  it('B1 core: a --check-only that cannot be spawned (EAGAIN) is retried, not fatal', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const eagain = Object.assign(new Error('spawn EAGAIN'), { code: 'EAGAIN' });
      checkOnly = { err: eagain, stdout: '', stderr: '' };
      const m = managerFor();
      void m.start();
      await jest.advanceTimersByTimeAsync(30_000);
      expect(execFileMock.mock.calls.length).toBe(4); // the first start + 3 retries
      expect(childProcess.spawn).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('B1: a verdict stays fatal (lab marker: no retry)', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      checkOnly = { err: null, stdout: 'sas-core: flags allowed (…); sas-guard build: lab (…)\n', stderr: '' };
      const m = managerFor();
      void m.start();
      await jest.advanceTimersByTimeAsync(30_000);
      expect(execFileMock).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  // --- S2, S5, S6 ----------------------------------------------------------------------------------------

  it('S5: packaged, SAS_CORE_LAB=1 is ignored: the check and the identity both expect production', async () => {
    mockPackaged = true;
    Object.defineProperty(process, 'resourcesPath', { value: '/mock/resources', configurable: true, writable: true });
    process.env.SAS_CORE_LAB = '1';
    answer({ 'system.version': CORE_VERSION_LAB, 'system.methods': { methods: [] } });
    // a production marker passes the check (so it expected production), then the lab identity is refused
    const m = managerFor();
    const status = await m.start();
    expect(execFileMock).toHaveBeenCalledTimes(1);
    const [, args] = execFileMock.mock.calls[0] as [string, string[]];
    expect(args).toContain('--crash-log'); // a production launch
    expect(status.status).toBe('error');
    expect(status.error).toMatch(/packaged app runs a production engine core only/);
  });

  it('S5: packaged, a lab --check-only marker is refused even with SAS_CORE_LAB=1', async () => {
    mockPackaged = true;
    Object.defineProperty(process, 'resourcesPath', { value: '/mock/resources', configurable: true, writable: true });
    process.env.SAS_CORE_LAB = '1';
    checkOnly = { err: null, stdout: 'sas-core: flags allowed (…); sas-guard build: lab (…)\n', stderr: '' };
    const m = managerFor();
    const status = await m.start();
    expect(status.error).toMatch(/expected a production engine core/);
    expect(childProcess.spawn).not.toHaveBeenCalled();
  });

  it('a missing core fails closed at boot (assertCoreStaged): no other engine, no notice, no spawn', async () => {
    const fsMock = jest.requireMock<{ existsSync: jest.Mock }>('fs');
    fsMock.existsSync.mockReturnValue(false);
    try {
      const m = new AudioEngineManager(9998);
      expect(() => m.assertCoreStaged()).toThrow('there is no other engine to start');
      expect(m.getProfile()).toBe(CORE_PROFILE);
      expect(childProcess.spawn).not.toHaveBeenCalled();
      expect(takeEngineBootNoticeForToast()).toBeNull(); expect(peekEngineBootNotice()).toBeNull();
    } finally { fsMock.existsSync.mockReturnValue(true); _resetEngineBootNoticeForTests(); }
  });

  it('a staged core passes the boot check and boots the core', () => {
    const m = new AudioEngineManager(9998);
    expect(() => m.assertCoreStaged()).not.toThrow();
    expect(m.getProfile()).toBe(CORE_PROFILE);
  });

  it('S6: a previous child\'s late exit never touches the running engine', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const m = managerFor();
      const p1 = m.start();
      await jest.advanceTimersByTimeAsync(600);
      expect((await p1).status).toBe('running');
      await settle(m);
      // the old child is replaced without its exit having arrived (a switch that spawned the successor first)
      const old = spawned[0];
      (m as unknown as { process: unknown }).process = null;
      const p2 = m.start();
      await jest.advanceTimersByTimeAsync(600);
      expect((await p2).status).toBe('running');
      await settle(m);
      old.emit('exit', 1, null); // a late crash code from the OLD child
      await jest.advanceTimersByTimeAsync(5_000);
      expect(m.isRunning()).toBe(true);
      expect(spawned).toHaveLength(2); // no spurious restart
    } finally {
      jest.useRealTimers();
    }
  });

  // --- round 2 (mgmt re-read 2026-11-05) ------------------------------------------------------------------

  it('N2: an engine that dies during the identity read is restarted ONCE (one exit, one restart owner)', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      let calls = 0;
      handshake.mockImplementation(async (_p: number, method: string) => {
        calls++;
        if (calls === 1) {
          // the core exits 78 while the app reads system.version
          const proc = spawned[0];
          proc.killed = true;
          proc.exitCode = 78;
          proc.emit('exit', 78, null);
          return { ok: false as const, error: 'system.version: the engine closed the connection' };
        }
        return { ok: true as const, result: method === 'system.version' ? CORE_VERSION_PROD : { methods: [] } };
      });
      const m = managerFor();
      const p = m.start();
      await jest.advanceTimersByTimeAsync(30_000);
      expect((await p).status).toBe('running');
      expect(spawned).toHaveLength(2); // exactly one restart
      expect((m as unknown as { restartAttempts: number }).restartAttempts).toBe(1); // a good start alone does not clear the count
      await settle(m);

      const told = jest.spyOn(jest.requireActual<typeof import('../engine-gone')>('../engine-gone'), 'tellEngineGaveUp').mockResolvedValue(undefined);
      const state = m as unknown as { restartAttempts: number; runningSince: number };
      const end = async (ranMs: number): Promise<void> => {
        state.runningSince = performance.now() - ranMs;
        spawned[spawned.length - 1]!.emit('exit', 78, null);
        await jest.advanceTimersByTimeAsync(10_000);
      };
      await end(60_000); // it ran for a minute: counted from none
      expect([state.restartAttempts, spawned.length]).toEqual([1, 3]);
      await end(59_000);
      await end(1_000);
      expect([state.restartAttempts, spawned.length, told.mock.calls.length]).toEqual([3, 5, 0]);
      await end(1_000); // the limit: not started again, and Studio says so
      expect([spawned.length, told.mock.calls.length]).toEqual([5, 1]);
      told.mockRestore();
    } finally {
      jest.useRealTimers();
    }
  });

  it('N2: the restart owner: a second restart request while one is pending is the same restart', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const m = managerFor();
      const owner = m as unknown as { scheduleRestart(ms: number): Promise<AudioEngineStatus> };
      const a = owner.scheduleRestart(2000); // e.g. the exit handler
      const b = owner.scheduleRestart(2000); // e.g. the health check or a transient retry, same moment
      expect(b).toBe(a);
      await jest.advanceTimersByTimeAsync(3_000);
      expect((await a).status).toBe('running');
      expect(spawned).toHaveLength(1);
      await settle(m);
    } finally {
      jest.useRealTimers();
    }
  });

  it('N2: two restart requests in the doStart 500 ms window open ONE doStart', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const m = managerFor();
      const a = m.start();
      const b = m.start(); // inside the first start's 500 ms reap wait, before isStarting is set
      await jest.advanceTimersByTimeAsync(1_000);
      await Promise.all([a, b]);
      expect(spawned).toHaveLength(1);
      await settle(m);
    } finally {
      jest.useRealTimers();
    }
  });

  it('N3 core: stop() SIGKILLs a child still alive after its grace (S-481 N3, mgmt 2026-11-05)', async () => {
    const grace = 15_000;
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      answer({ 'system.version': CORE_VERSION_PROD, 'system.methods': { methods: [] } });
      const m = managerFor();
      const p = m.start();
      await jest.advanceTimersByTimeAsync(600);
      expect((await p).status).toBe('running');
      await settle(m);
      const child = spawned[0];
      // this child ignores SIGTERM: `killed` turns true (the signal was sent) but it never exits
      child.kill.mockImplementation((signal?: string) => {
        child.killed = true;
        if (signal === 'SIGKILL') {
          child.signalCode = 'SIGKILL';
          child.emit('exit', null, 'SIGKILL');
        }
        return true;
      });
      const stopped = m.stop();
      await jest.advanceTimersByTimeAsync(grace - 100);
      expect(child.kill).not.toHaveBeenCalledWith('SIGKILL');
      await jest.advanceTimersByTimeAsync(200);
      expect(child.kill).toHaveBeenCalledWith('SIGKILL');
      await jest.advanceTimersByTimeAsync(3_000);
      await stopped;
    } finally {
      jest.useRealTimers();
    }
  });

  it('N3: stop() does not SIGKILL a child that exits within the grace', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const m = managerFor();
      const p = m.start();
      await jest.advanceTimersByTimeAsync(600);
      await p;
      await settle(m);
      const child = spawned[0];
      child.kill.mockImplementation((signal?: string) => {
        child.killed = true;
        if (signal === 'SIGTERM') {
          setTimeout(() => {
            child.signalCode = 'SIGTERM';
            child.emit('exit', null, 'SIGTERM');
          }, 1_000);
        }
        return true;
      });
      const stopped = m.stop();
      await jest.advanceTimersByTimeAsync(8_000);
      await stopped;
      expect(child.kill).not.toHaveBeenCalledWith('SIGKILL');
    } finally {
      jest.useRealTimers();
    }
  });

  it('N5: stop() cancels a pending restart, and its awaiting caller hears why', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      handshake.mockResolvedValue({ ok: false, error: 'system.version: no reply within 3000 ms' });
      const m = managerFor();
      const p = m.start();
      await jest.advanceTimersByTimeAsync(1_000); // the first attempt failed; a retry is pending
      expect((m as unknown as { pendingRestart: unknown }).pendingRestart).not.toBeNull();
      await m.stop();
      const st = await p;
      expect(st.error).toMatch(/Restart cancelled/);
      await jest.advanceTimersByTimeAsync(30_000);
      expect(spawned).toHaveLength(1); // never came back by itself
    } finally {
      jest.useRealTimers();
    }
  });

  it('S-701: a trial-refused system.version is a verdict: one read, no retry, no restart', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      handshake.mockResolvedValue({
        ok: false,
        error: 'system.version is refused for this trial run (SAS_TRIAL_CORE_METHOD_ALLOW): not on the trial allowlist',
        code: 'TRIAL_METHOD_REFUSED',
      } as { ok: false; error: string });
      const m = managerFor();
      const p = m.start();
      await jest.advanceTimersByTimeAsync(30_000);
      const st = await p;
      expect(st.status).toBe('error');
      expect(st.error).toMatch(/Engine identity read refused/);
      expect(handshake).toHaveBeenCalledTimes(1); // HANDSHAKE_ATTEMPTS would make it 2
      expect(spawned).toHaveLength(1); // never restarted (a transient failure restarts up to 3 times)
      expect(spawned[0].kill).toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('N6: a core that cannot list its methods runs degraded, visibly', async () => {
    answer({ 'system.version': CORE_VERSION_PROD }); // system.methods: transport failure, both tries
    const m = managerFor();
    const st = await m.start();
    await settle(m);
    expect(st.status).toBe('running');
    expect(st.error).toMatch(/did not list its methods/);
    expect(getEngineCapabilities().reason).toMatch(/did not list its methods/);
    expect(handshake.mock.calls.filter((c) => c[1] === 'system.methods')).toHaveLength(2); // retried once
  });
});
