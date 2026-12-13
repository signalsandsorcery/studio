/**
 * S-484 (D-418): the manager adds the diagnostic log's flags and env to an engine CORE launch only, and only when
 * the app installed the diagnostics service. A core that does not know `--log-dir` (clap's usage exit 2 at
 * --check-only) is launched without them; any other refusal stands. No real folder, salt or socket: fs, child_process and net are mocked, the service is a fake.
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
jest.mock('fs', () => ({ existsSync: jest.fn(() => true), mkdirSync: jest.fn(), realpathSync: jest.fn((p: string) => p) }));
jest.mock('child_process', () => ({
  spawn: jest.fn(() => {
    const { EventEmitter: EE } = jest.requireActual<typeof import('events')>('events');
    const proc = new EE() as EventEmitter & Record<string, unknown>;
    proc.pid = 51000;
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

import { AudioEngineManager } from '../audio-engine-manager';
import * as childProcess from 'child_process';
import { CORE_PROFILE, type EngineProfile } from '../engine-profile';
import { verifyCoreLaunch } from '../engine-launch-check';
import { setEngineDiagnostics, type DiagnosticsService } from '../diagnostics/diagnostics-service';

const verify = verifyCoreLaunch as unknown as jest.Mock<(...a: unknown[]) => Promise<unknown>>;
const SALT = '000102030405060708090a0b0c0d0e0f';

interface Launch {
  args: string[];
  env: NodeJS.ProcessEnv;
  diagFlags: boolean;
}
interface Internals {
  checkedCoreLaunch(p: EngineProfile, port: number, log: boolean): Promise<{ launch: Launch; verdict: { ok: boolean } }>;
}

describe('S-484 manager: diagnostic launch flags', () => {
  const saved = { ...process.env };
  const prepare = jest.fn((build: unknown) => ({
    logDir: build === 'production' ? '/L/core' : null,
    hostLogDir: build === 'production' ? '/L/host' : null,
    env: { SAS_LOG: 'info', SAS_LOG_SALT: SALT },
  }));
  let spies: Array<ReturnType<typeof jest.spyOn>> = [];

  beforeEach(() => {
    delete process.env.SAS_ENGINE_IMPL;
    delete process.env.SAS_CORE_LAB;
    delete process.env.SAS_ENGINE_DUMMY_DEVICE;
    delete process.env.SAS_MASTER_MONITOR;
    prepare.mockClear();
    verify.mockReset();
    (childProcess.spawn as unknown as jest.Mock).mockClear();
    setEngineDiagnostics({ prepareCoreLaunch: prepare, onCoreReady: async () => undefined, onCoreStopped: () => undefined } as unknown as DiagnosticsService);
    spies = [
      jest.spyOn(console, 'log').mockImplementation(() => undefined),
      jest.spyOn(console, 'warn').mockImplementation(() => undefined),
      jest.spyOn(console, 'error').mockImplementation(() => undefined),
    ];
  });

  afterEach(() => {
    setEngineDiagnostics(null);
    for (const s of spies) s.mockRestore();
    process.env = { ...saved };
  });

  it('a production core launch carries --log-dir, --host-log-dir, SAS_LOG and SAS_LOG_SALT', async () => {
    verify.mockResolvedValue({ ok: true, build: 'production' });
    const m = new AudioEngineManager(9998) as unknown as Internals;
    const { launch, verdict } = await m.checkedCoreLaunch(CORE_PROFILE, 9998, false);
    expect(verdict.ok).toBe(true);
    expect(launch.args.slice(-4)).toEqual(['--log-dir', '/L/core', '--host-log-dir', '/L/host']);
    expect(launch.env.SAS_LOG).toBe('info');
    expect(launch.env.SAS_LOG_SALT).toBe(SALT);
    expect(launch.diagFlags).toBe(true);
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it('an older core (usage exit 2) is launched without the log flags and env', async () => {
    verify.mockResolvedValueOnce({ ok: false, reason: 'unexpected argument --log-dir', code: 2, transient: false });
    verify.mockResolvedValueOnce({ ok: true, build: 'production' });
    const m = new AudioEngineManager(9998) as unknown as Internals;
    const { launch, verdict } = await m.checkedCoreLaunch(CORE_PROFILE, 9998, false);
    expect(verdict.ok).toBe(true);
    expect(launch.args).not.toContain('--log-dir');
    expect(launch.env.SAS_LOG_SALT).toBeUndefined();
    expect(verify).toHaveBeenCalledTimes(2);
  });

  it('any other refusal stands (no retry without the flags)', async () => {
    verify.mockResolvedValue({ ok: false, reason: 'refused', code: 78, transient: false });
    const m = new AudioEngineManager(9998) as unknown as Internals;
    const { verdict } = await m.checkedCoreLaunch(CORE_PROFILE, 9998, false);
    expect(verdict.ok).toBe(false);
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it('NIT 2: an older core is remembered: its next launch runs one check, without the flags', async () => {
    verify.mockResolvedValueOnce({ ok: false, reason: 'unexpected argument --log-dir', code: 2, transient: false });
    verify.mockResolvedValue({ ok: true, build: 'production' });
    const m = new AudioEngineManager(9998) as unknown as Internals;
    await m.checkedCoreLaunch(CORE_PROFILE, 9998, false);
    expect(verify).toHaveBeenCalledTimes(2);
    prepare.mockClear();
    const { launch } = await m.checkedCoreLaunch(CORE_PROFILE, 9998, false);
    expect(verify).toHaveBeenCalledTimes(3);
    expect(launch.args).not.toContain('--log-dir');
    expect(prepare).not.toHaveBeenCalled();
  });

  it('SHOULD 2: a diagnostics service that throws everywhere never stops a launch', async () => {
    const boom = (): never => {
      throw new Error('diagnostics broke');
    };
    setEngineDiagnostics({ prepareCoreLaunch: boom, onCoreReady: boom, onCoreStopped: boom } as unknown as DiagnosticsService);
    verify.mockResolvedValue({ ok: true, build: 'production' });
    const core = new AudioEngineManager(9998) as unknown as Internals;
    const { launch, verdict } = await core.checkedCoreLaunch(CORE_PROFILE, 9998, false);
    expect(verdict.ok).toBe(true);
    expect(launch.args).not.toContain('--log-dir');
    const m = new AudioEngineManager(9998);
    jest.spyOn(m, 'ping').mockResolvedValue(true);
    // the identity read goes over a socket (none in this suite); the start's diagnostics calls are what is tested
    jest.spyOn(m as unknown as { confirmIdentityAndCapabilities(): Promise<void> }, 'confirmIdentityAndCapabilities').mockResolvedValue(undefined);
    const status = await m.start();
    const timer = (m as unknown as { healthCheckInterval: NodeJS.Timeout | null }).healthCheckInterval;
    if (timer) clearInterval(timer);
    expect(status.status).toBe('running');
    expect((childProcess.spawn as unknown as jest.Mock).mock.calls).toHaveLength(1);
  });
});
