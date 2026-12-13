/**
 * @jest-environment node
 *
 * S-701: requests on FRESH sockets meet the trial core allowlist (SAS_TRIAL_CORE_METHOD_ALLOW) exactly as the shared
 * client's do. Three writers open their own socket: engine-handshake.ts `requestOverFreshSocket` (the start's
 * system.version / system.methods, and the Diagnostics sender's system.logInfo / system.setLog), the manager's
 * `openPingSocket` (system.ping: waitForReady, the port-in-use check) and `sendGracefulShutdown` (transport.stop).
 * Each asks `freshSocketGate` BEFORE it constructs the socket: a refusal opens no connection and writes no byte.
 * With the allowlist off (unset, packaged) or a C++ peer nothing they send changes. `net` is a recording fake: no
 * test opens a real socket (the port number is never dialled).
 */
import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const mockPackaged = { value: false };
jest.mock('electron', () => ({
  app: {
    get isPackaged(): boolean {
      return mockPackaged.value;
    },
    getAppPath: (): string => '/mock/app/dist/main',
    getPath: (name: string): string => (name === 'home' ? '/mock/home' : '/mock/userData'),
  },
}));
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
jest.mock('child_process', () => ({ spawn: jest.fn(), execSync: jest.fn(() => ''), execFile: jest.fn() }));
jest.mock('../../../audio-engine/port-utils', () => ({ findAvailablePort: jest.fn(async (p: number) => p) }));
jest.mock('../../../audio-engine/port-registry', () => ({ setAudioEnginePort: jest.fn() }));

/** What the fake engine answers, by method. */
const replies: Record<string, unknown> = {};
/** Every socket the code under test constructed, and what it wrote. */
const sockets: Array<{ port: number | null; writes: string[] }> = [];

jest.mock('net', () => {
  const { EventEmitter: EE } = jest.requireActual<typeof import('events')>('events');
  return {
    Socket: jest.fn().mockImplementation(() => {
      const rec: { port: number | null; writes: string[] } = { port: null, writes: [] };
      sockets.push(rec);
      const socket = new EE() as InstanceType<typeof EE> & Record<string, unknown>;
      socket.connect = (port: number, _host: string, cb?: () => void): void => {
        rec.port = port;
        void Promise.resolve().then(() => cb?.());
      };
      socket.write = (line: string, cb?: (err?: Error | null) => void): boolean => {
        rec.writes.push(line);
        cb?.(null);
        const method = (JSON.parse(line) as { method: string }).method;
        void Promise.resolve().then(() =>
          socket.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id: 1, result: replies[method] ?? null })}\n`))
        );
        return true;
      };
      socket.destroy = (): void => undefined;
      socket.end = (): void => undefined;
      return socket;
    }),
  };
});

import * as guards from '../trial-core-guards';
import {
  EXPLICIT_ALLOW,
  TRIAL_CORE_METHOD_ALLOW_ENV,
  TRIAL_METHOD_REFUSED,
  _resetTrialCoreGuardsForTests,
  classifyCoreMethod,
  parseTrialAllow,
} from '../trial-core-guards';
import { requestOverFreshSocket } from '../engine-handshake';
import { AudioEngineManager, EngineStartRefusedError } from '../audio-engine-manager';
import { CORE_PROFILE } from '../engine-profile';
import { noteEnginePeerKind, __resetEnginePeerKindsForTesting } from '../../../audio-engine/engine-peer-kind';
import { DiagnosticsService, type CoreRequest, type KeyValueStore } from '../diagnostics/diagnostics-service';

const PORT = 12701;
const CORE_VERSION = {
  version: 'sas-core 0.1.0-L1',
  engine: 'sas-core',
  build: 'production',
  buildId: '8ce8ec85d59f-20261105T000000Z',
  wire: 1,
  format: { schema: 'sas-project/1', formatVersion: 1 },
};

type Internals = {
  port: number;
  handshake(method: string): Promise<{ ok: boolean; code?: unknown; error?: string }>;
  confirmIdentityAndCapabilities(profile: typeof CORE_PROFILE, build: 'production' | 'lab'): Promise<void>;
  openPingSocket(): Promise<{ alive: boolean }>;
  sendGracefulShutdown(): Promise<void>;
  coreDiagnosticsRequest(port: number): CoreRequest;
};

function manager(): { m: AudioEngineManager; i: Internals } {
  const m = new AudioEngineManager(PORT);
  return { m, i: m as unknown as Internals };
}

/** The exact line each writer sends today (byte-for-byte, pre-S-701). */
const line = (method: string, params: Record<string, unknown> = {}): string => JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n';

let gateSpy: ReturnType<typeof jest.spyOn>;
let warnSpy: ReturnType<typeof jest.spyOn>;
let errSpy: ReturnType<typeof jest.spyOn>;

const gatedMethods = (): string[] => gateSpy.mock.calls.map((c: unknown[]) => String(c[0]));
const warnLines = (): string[] => warnSpy.mock.calls.map((c: unknown[]) => c.map(String).join(' '));
const errLines = (): string[] => errSpy.mock.calls.map((c: unknown[]) => c.map(String).join(' '));

function trialOn(): void {
  process.env[TRIAL_CORE_METHOD_ALLOW_ENV] = '1';
  _resetTrialCoreGuardsForTests();
}

/** Take a method off the default allowlist for one test (restored in afterEach). */
const removed: Array<[string, string]> = [];
function offTheAllowlist(method: string): void {
  const map = EXPLICIT_ALLOW as Map<string, string>;
  const v = map.get(method);
  if (v === undefined) throw new Error(`${method} is not on the allowlist`);
  removed.push([method, v]);
  map.delete(method);
}

beforeEach(() => {
  sockets.length = 0;
  for (const k of Object.keys(replies)) delete replies[k];
  Object.assign(replies, {
    'system.version': CORE_VERSION,
    'system.methods': { methods: [] },
    'system.ping': { pong: true },
    'transport.stop': { ok: true },
    'system.logInfo': { level: 'info' },
    'system.setLog': { ok: true },
  });
  mockPackaged.value = false;
  delete process.env[TRIAL_CORE_METHOD_ALLOW_ENV];
  _resetTrialCoreGuardsForTests();
  __resetEnginePeerKindsForTesting();
  gateSpy = jest.spyOn(guards, 'coreMethodGate');
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  for (const [k, v] of removed.splice(0)) (EXPLICIT_ALLOW as Map<string, string>).set(k, v);
  delete process.env[TRIAL_CORE_METHOD_ALLOW_ENV];
  _resetTrialCoreGuardsForTests();
  __resetEnginePeerKindsForTesting();
  jest.restoreAllMocks();
});

describe('S-701 trial on, core peer: every fresh-socket path is checked by the allowlist', () => {
  beforeEach(() => {
    trialOn();
    noteEnginePeerKind(PORT, 'core');
  });

  it('the handshake: system.version and system.methods', async () => {
    const { i } = manager();
    await i.handshake('system.version');
    await i.handshake('system.methods');
    expect(gatedMethods()).toEqual(['system.version', 'system.methods']);
    expect(sockets.map((s) => s.writes)).toEqual([[line('system.version')], [line('system.methods')]]);
  });

  it('the Diagnostics sender: system.logInfo goes out (a read); system.setLog is refused, no socket', async () => {
    const { i } = manager();
    const send = i.coreDiagnosticsRequest(PORT);
    const info = await send('system.logInfo', {});
    expect(info).toEqual({ ok: true, result: { level: 'info' } });
    const set = await send('system.setLog', { levels: 'debug', expiresInSec: 60 });
    expect(set.ok).toBe(false);
    expect(gatedMethods()).toEqual(['system.logInfo', 'system.setLog']);
    expect(sockets).toHaveLength(1); // the logInfo only
    // the diagnostics sender drops the code (review item 3): the refusal shows in the guard's line
    expect(warnLines().filter((l) => l.includes('system.setLog refused before sending'))).toHaveLength(1);
    expect(errLines().filter((l) => l.includes('[FreshSocketGate] handshake: system.setLog'))).toHaveLength(1);
  });

  it('the ping: waitForReady\'s ping() and getStatus\'s port-in-use check', async () => {
    const { m } = manager();
    expect(await m.ping()).toBe(true);
    (m as unknown as { lastPing: unknown }).lastPing = null;
    const st = await m.getStatus();
    expect(st.error).toBe('External process (not managed by app)');
    expect(gatedMethods()).toEqual(['system.ping', 'system.ping']);
    expect(sockets.every((s) => s.writes[0] === line('system.ping'))).toBe(true);
  });

  it('the graceful shutdown: stop() sends transport.stop through the gate', async () => {
    const { m } = manager();
    await m.stop();
    expect(gatedMethods()).toContain('transport.stop');
    expect(sockets.some((s) => s.writes[0] === line('transport.stop'))).toBe(true);
  });

  it('an unnoted port (a crashed or external process) is gated too: fail closed', async () => {
    __resetEnginePeerKindsForTesting();
    const r = await requestOverFreshSocket(PORT, 'track.create', {});
    expect(r).toMatchObject({ ok: false, code: TRIAL_METHOD_REFUSED });
    expect(sockets).toHaveLength(0);
  });
});

describe('S-701 a write method on a fresh socket is refused before any socket opens', () => {
  beforeEach(() => {
    trialOn();
    noteEnginePeerKind(PORT, 'core');
  });

  it.each([
    ['track.create', { name: 'x' }],
    ['project.save', {}],
    ['plugin.setParameter', { trackId: 't', index: 3, value: 0.5 }],
    ['system.setLog', { levels: 'debug' }],
    ['some.futureMethod', {}],
  ])('%s', async (method, params) => {
    const r = await requestOverFreshSocket(PORT, method, params as Record<string, unknown>);
    expect(r.ok).toBe(false);
    expect(r).toMatchObject({ code: TRIAL_METHOD_REFUSED });
    expect(sockets).toHaveLength(0); // no connection, no byte
    expect(errLines().some((l) => l.includes(`[FreshSocketGate] handshake: ${method} to port ${PORT} refused`))).toBe(true);
  });

  it('the allowed reads still go out (start, health and stop keep working in a trial)', async () => {
    for (const method of ['system.version', 'system.methods', 'system.ping', 'transport.stop', 'system.logInfo']) {
      const r = await requestOverFreshSocket(PORT, method, {});
      expect(r.ok).toBe(true);
    }
    expect(sockets.map((s) => s.writes[0])).toEqual(
      ['system.version', 'system.methods', 'system.ping', 'transport.stop', 'system.logInfo'].map((mth) => line(mth))
    );
    expect(sockets.every((s) => s.port === PORT)).toBe(true);
  });
});

describe('S-701 review item 2: a refused handshake is a verdict, never a retry loop', () => {
  beforeEach(() => {
    trialOn();
    noteEnginePeerKind(PORT, 'core');
  });

  it('system.version off the allowlist: one attempt, no socket, EngineStartRefusedError', async () => {
    offTheAllowlist('system.version');
    const { i } = manager();
    const err = await i.confirmIdentityAndCapabilities(CORE_PROFILE, 'production').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EngineStartRefusedError);
    expect((err as Error).message).toMatch(/Engine identity read refused: system\.version is refused for this trial run/);
    expect(gatedMethods()).toEqual(['system.version']); // HANDSHAKE_ATTEMPTS is 2: a retry would show twice
    expect(sockets).toHaveLength(0);
  });

  it('system.methods off the allowlist: one attempt, EngineStartRefusedError (not a silent degraded start)', async () => {
    offTheAllowlist('system.methods');
    const { i } = manager();
    const err = await i.confirmIdentityAndCapabilities(CORE_PROFILE, 'production').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EngineStartRefusedError);
    expect((err as Error).message).toMatch(/Engine capability read refused/);
    expect(gatedMethods()).toEqual(['system.version', 'system.methods']);
    expect(sockets.map((s) => s.writes[0])).toEqual([line('system.version')]);
  });

  it('a transport failure is still retried (HANDSHAKE_ATTEMPTS), unchanged', async () => {
    const { i } = manager();
    (jest.requireMock('net') as { Socket: jest.Mock }).Socket.mockImplementationOnce(() => {
      const { EventEmitter: EE } = jest.requireActual<typeof import('events')>('events');
      const s = new EE() as InstanceType<typeof EE> & Record<string, unknown>;
      sockets.push({ port: null, writes: [] });
      s.connect = (): void => void Promise.resolve().then(() => s.emit('error', new Error('ECONNREFUSED')));
      s.destroy = (): void => undefined;
      return s;
    });
    const r = await i.handshake('system.version');
    expect(r.ok).toBe(true);
    expect(gatedMethods()).toEqual(['system.version', 'system.version']);
  });
});

describe('S-701 ruling Q2: a refused ping or shutdown is loud and opens nothing', () => {
  beforeEach(() => {
    trialOn();
    noteEnginePeerKind(PORT, 'core');
  });

  it('system.ping off the allowlist: {alive:false}, no socket, one error line', async () => {
    offTheAllowlist('system.ping');
    const { i } = manager();
    expect(await i.openPingSocket()).toEqual({ alive: false, messageThreadStallMs: null, pendingRequests: null });
    expect(sockets).toHaveLength(0);
    expect(errLines().filter((l) => l.includes('[FreshSocketGate] ping: system.ping'))).toHaveLength(1);
  });

  it('transport.stop off the allowlist: the graceful stop is skipped at once, no socket, one error line', async () => {
    offTheAllowlist('transport.stop');
    const { i } = manager();
    await i.sendGracefulShutdown();
    expect(sockets).toHaveLength(0);
    expect(errLines().filter((l) => l.includes('[FreshSocketGate] graceful-shutdown: transport.stop'))).toHaveLength(1);
  });

  it('pins: system.ping, system.version, system.methods, transport.stop and system.logInfo are allowed; system.setLog is not', () => {
    const cfg = parseTrialAllow('1', undefined, false).cfg;
    if (!cfg) throw new Error('allowlist config expected');
    for (const m of ['system.ping', 'system.version', 'system.methods', 'transport.stop', 'system.logInfo']) {
      expect([m, classifyCoreMethod(m, {}, cfg).allow]).toEqual([m, true]);
    }
    expect(classifyCoreMethod('system.setLog', { levels: 'debug' }, cfg).allow).toBe(false);
  });
});

describe('S-701 ruling Q1: a refused system.setLog is one warn line, never a loop', () => {
  let tmp: string;
  beforeEach(() => {
    trialOn();
    noteEnginePeerKind(PORT, 'core');
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 's701-diag-'));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('Settings → Verbose with a trial core: ok:false, one [Diagnostics] warn, one guard line, one gate call', async () => {
    const store = new Map<string, unknown>();
    const kv: KeyValueStore = { get: (k: string): unknown => store.get(k), set: (k: string, v: unknown): void => void store.set(k, v) };
    const svc = new DiagnosticsService({
      homeDir: path.join(tmp, 'home'),
      userDataDir: path.join(tmp, 'ud'),
      platform: 'darwin',
      store: kv,
      startSweeper: () => (): void => undefined,
    });
    const { i } = manager();
    await svc.onCoreReady(i.coreDiagnosticsRequest(PORT)); // mode off: nothing sent yet
    expect(gatedMethods()).toEqual([]);
    const r = await svc.setMode('verbose');
    expect(r.ok).toBe(false);
    expect(gatedMethods()).toEqual(['system.setLog']);
    expect(warnLines().filter((l) => l.startsWith('[Diagnostics] system.setLog'))).toHaveLength(1);
    expect(warnLines().filter((l) => l.includes('system.setLog refused before sending'))).toHaveLength(1);
    expect(sockets).toHaveLength(0);
    svc.dispose();
  });
});

describe('S-701 trial off: what every writer sends is byte-identical', () => {
  async function sendAll(): Promise<string[]> {
    const { m, i } = manager();
    await requestOverFreshSocket(PORT, 'system.version', {});
    await i.coreDiagnosticsRequest(PORT)('system.setLog', { levels: 'info' });
    expect(await m.ping()).toBe(true);
    await i.sendGracefulShutdown();
    return sockets.map((s) => s.writes.join(''));
  }
  const EXPECTED = [line('system.version'), line('system.setLog', { levels: 'info' }), line('system.ping'), line('transport.stop')];

  it('env unset (core peer)', async () => {
    noteEnginePeerKind(PORT, 'core');
    expect(await sendAll()).toEqual(EXPECTED);
    expect(sockets.every((s) => s.port === PORT)).toBe(true);
  });

  it('env set in a packaged app', async () => {
    mockPackaged.value = true;
    trialOn();
    noteEnginePeerKind(PORT, 'core');
    expect(await sendAll()).toEqual(EXPECTED);
  });
});

describe('S-701 tripwire: no fresh-socket engine writer without the gate', () => {
  const SRC = path.resolve(__dirname, '../../..');
  const OPENS = /new net\.Socket\(|net\.connect\(|createConnection\(/;
  type Rule = { kind: 'gate-before-each-socket'; gate: RegExp } | { kind: 'shared-client' } | { kind: 'not-engine' };
  /** Every file under src/ that may open a socket, and how it is gated. */
  const KNOWN: Record<string, Rule> = {
    'audio-engine/engine-client-core.ts': { kind: 'shared-client' }, // S-700: gated at its one request writer
    'main/services/engine-handshake.ts': { kind: 'gate-before-each-socket', gate: /freshSocketGate\(/ },
    'main/services/audio-engine-manager.ts': { kind: 'gate-before-each-socket', gate: /freshSocketGate\(/ },
    'main/plugin-connector-worker.ts': { kind: 'not-engine' }, // a unix socket to the plugin router, never the engine
  };

  function sources(dir: string, out: string[] = []): string[] {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== '__tests__' && e.name !== 'node_modules') sources(p, out);
      } else if (/\.(ts|tsx|js|mjs|cjs)$/.test(e.name) && !/\.(test|spec)\.[a-z]+$/.test(e.name) && !e.name.endsWith('.d.ts')) {
        out.push(p);
      }
    }
    return out;
  }

  it('every socket opener under src/ (.ts and .js alike) is a known one', () => {
    const openers = sources(SRC)
      .filter((f) => OPENS.test(fs.readFileSync(f, 'utf8')))
      .map((f) => path.relative(SRC, f).split(path.sep).join('/'))
      .sort();
    expect(openers).toEqual(Object.keys(KNOWN).sort());
  });

  it('each fresh-socket writer asks its gate before every socket it constructs', () => {
    for (const [rel, rule] of Object.entries(KNOWN)) {
      if (rule.kind !== 'gate-before-each-socket') continue;
      const text = fs.readFileSync(path.join(SRC, rel), 'utf8');
      const at = [...text.matchAll(/new net\.Socket\(/g)].map((mt) => mt.index ?? 0);
      expect([rel, at.length > 0]).toEqual([rel, true]);
      for (const idx of at) {
        // the gate call sits in the same function, just before the constructor
        const before = text.slice(Math.max(0, idx - 600), idx);
        expect([rel, idx, rule.gate.test(before)]).toEqual([rel, idx, true]);
      }
    }
  });

  it('the shared client still gates its one request writer before the write', () => {
    const text = fs.readFileSync(path.join(SRC, 'audio-engine/engine-client-core.ts'), 'utf8');
    const start = text.indexOf('private async sendRequestUnmarked(');
    const body = text.slice(start, text.indexOf('this.enqueueWrite(', start));
    expect(start).toBeGreaterThan(0);
    expect(body).toMatch(/coreMethodGate\(/);
  });
});
