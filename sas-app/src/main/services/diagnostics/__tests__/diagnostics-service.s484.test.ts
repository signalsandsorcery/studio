/**
 * @jest-environment node
 */
/**
 * S-484: Settings → Diagnostics drives the core launch (flags + env), `system.setLog` at runtime (Verbose with an
 * expiry, ruling S7), and the bundle. Every path is a temp home / userData; nothing reads the real ones.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DiagnosticsService, MODE_KEY, type CoreRequest, type KeyValueStore } from '../diagnostics-service';
import { getAppDiagLog, installAppDiagLog } from '../diag-log';
import { VERBOSE_WINDOW_SEC } from '../diag-common';

let tmp: string;
let home: string;
let userData: string;
let clock: number;

class MemStore implements KeyValueStore {
  data = new Map<string, unknown>();
  get(k: string): unknown {
    return this.data.get(k);
  }
  set(k: string, v: unknown): void {
    this.data.set(k, v);
  }
}

function service(store: KeyValueStore = new MemStore()): DiagnosticsService {
  return new DiagnosticsService({ homeDir: home, userDataDir: userData, platform: 'darwin', store, now: () => new Date(clock), startSweeper: () => (): void => undefined });
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 's484-svc-'));
  home = path.join(tmp, 'home');
  userData = path.join(tmp, 'ud');
  clock = Date.UTC(2026, 10, 10, 12);
});
afterEach(() => {
  installAppDiagLog(null);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('DiagnosticsService', () => {
  it('defaults to Off: no SAS_LOG, the salt passed, production folders made 0700 and canonical', () => {
    const s = service();
    expect(s.getMode()).toBe('off');
    const l = s.prepareCoreLaunch('production');
    const root = fs.realpathSync(path.join(home, 'Library', 'Logs', 'Signals & Sorcery'));
    expect(l.logDir).toBe(path.join(root, 'core'));
    expect(l.hostLogDir).toBe(path.join(root, 'host'));
    expect(l.env.SAS_LOG).toBeUndefined();
    expect(l.env.SAS_LOG_SALT).toMatch(/^[0-9a-f]{32}$/);
    // the salt sits in userData, outside every log folder
    expect(fs.readFileSync(path.join(userData, 'diagnostics-log-salt'), 'utf8').trim()).toBe(l.env.SAS_LOG_SALT);
    expect(fs.readdirSync(root).sort()).toEqual(['app', 'bundles', 'core', 'host']);
    expect(getAppDiagLog()?.getLevel()).toBe('warn');
    s.dispose();
  });

  it('NIT 7: a lab core gets no folder flags, its own random salt, and nothing is made under the home or userData', () => {
    const store = new MemStore();
    store.set(MODE_KEY, 'normal');
    const s = service(store);
    const a = s.prepareCoreLaunch('lab');
    const b = s.prepareCoreLaunch('lab');
    expect(a.logDir).toBeNull();
    expect(a.hostLogDir).toBeNull();
    expect(a.env.SAS_LOG).toBe('info');
    expect(a.env.SAS_LOG_SALT).toMatch(/^[0-9a-f]{32}$/);
    expect(b.env.SAS_LOG_SALT).not.toBe(a.env.SAS_LOG_SALT);
    expect(fs.existsSync(home)).toBe(false);
    expect(fs.existsSync(userData)).toBe(false);
    expect(getAppDiagLog()).toBeNull();
    // and the install's salt, once made by a production launch, is never what a lab core gets
    const prod = s.prepareCoreLaunch('production').env.SAS_LOG_SALT;
    expect(s.prepareCoreLaunch('lab').env.SAS_LOG_SALT).not.toBe(prod);
    s.dispose();
  });

  it('Verbose: launched at info, then system.setLog debug with an expiry; after the window it reads Normal', async () => {
    const s = service();
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const req: CoreRequest = async (method, params) => {
      calls.push({ method, params });
      return { ok: true, result: {} };
    };
    await s.setMode('verbose');
    expect(s.prepareCoreLaunch('production').env.SAS_LOG).toBe('info');
    await s.onCoreReady(req);
    expect(calls).toEqual([{ method: 'system.setLog', params: { levels: 'debug', expiresInSec: VERBOSE_WINDOW_SEC } }]);
    expect(getAppDiagLog()?.getLevel()).toBe('debug');
    clock += (VERBOSE_WINDOW_SEC + 1) * 1000;
    expect(s.getMode()).toBe('normal');
    expect(s.getState().verboseUntil).toBeNull();
    s.dispose();
  });

  it('a running core takes Off and Normal at once (no expiry needed below debug)', async () => {
    const s = service();
    const calls: Array<Record<string, unknown>> = [];
    await s.onCoreReady(async (_m, p) => {
      calls.push(p);
      return { ok: true, result: {} };
    });
    expect(calls).toEqual([]); // Off at start: the launch already says so
    await s.setMode('normal');
    await s.setMode('off');
    expect(calls).toEqual([{ levels: 'info' }, { levels: 'warn' }]);
    s.onCoreStopped();
    await s.setMode('normal');
    expect(calls).toHaveLength(2); // no core: the next launch takes it
  });

  it('a refused setLog is reported, the mode is still stored', async () => {
    const s = service();
    await s.onCoreReady(async () => ({ ok: false, error: 'method not found' }));
    const r = await s.setMode('verbose');
    expect(r.ok).toBe(false);
    expect(r.error).toBe('method not found');
    expect(r.state.mode).toBe('verbose');
  });

  it('saves a bundle into bundles/ by default, without the salt', async () => {
    const s = service();
    s.prepareCoreLaunch('production');
    const r = await s.saveBundle(null, false, { manifest: { appVersion: 't' } });
    expect(path.dirname(r.path)).toBe(fs.realpathSync(path.join(home, 'Library', 'Logs', 'Signals & Sorcery', 'bundles')));
    expect(path.basename(r.path)).toBe('sas-diag-20261110T120000Z.zip');
    const salt = fs.readFileSync(path.join(userData, 'diagnostics-log-salt'), 'utf8').trim();
    expect(fs.readFileSync(r.path).includes(Buffer.from(salt))).toBe(false);
    s.dispose();
  });

  it('SHOULD 1: a bundle on a Mac that never ran the core makes no folder, salt, writer or sweeper', async () => {
    const sweeper = jest.fn(() => (): void => undefined);
    const s = new DiagnosticsService({ homeDir: home, userDataDir: userData, platform: 'darwin', store: new MemStore(), now: () => new Date(clock), startSweeper: sweeper });
    expect(s.hasLogs()).toBe(false);
    expect(s.getState().hasLogs).toBe(false);
    expect(s.defaultBundlePath()).toBe(path.join(home, 'Desktop', 'sas-diag-20261110T120000Z.zip'));
    const out = path.join(tmp, 'out', 'b.zip');
    fs.mkdirSync(path.dirname(out));
    const r = await s.saveBundle(out, false);
    expect(r.files).toEqual([]);
    expect(fs.existsSync(path.join(home, 'Library'))).toBe(false);
    expect(fs.existsSync(userData)).toBe(false);
    expect(getAppDiagLog()).toBeNull();
    expect(sweeper).not.toHaveBeenCalled();
  });

  it('SHOULD 1: a bundle reads the existing logs and the existing salt, and still makes nothing', async () => {
    const root = path.join(home, 'Library', 'Logs', 'Signals & Sorcery');
    fs.mkdirSync(path.join(root, 'core'), { recursive: true });
    fs.writeFileSync(path.join(root, 'core', 'core-20261110T000000Z-1.log'), '{"msg":"x"}\n');
    fs.mkdirSync(userData, { recursive: true });
    fs.writeFileSync(path.join(userData, 'diagnostics-log-salt'), '00'.repeat(16));
    const s = service();
    expect(s.hasLogs()).toBe(true);
    const out = path.join(tmp, 'b.zip');
    const r = await s.saveBundle(out, false);
    expect(r.files).toEqual(['core/core-20261110T000000Z-1.log']);
    expect(fs.readdirSync(root)).toEqual(['core']);
    expect(getAppDiagLog()).toBeNull();
  });
});
