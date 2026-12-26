/**
 * @jest-environment node
 *
 * S-387: the door's credentials — tokens (hash-only in memory), bearer resolution, and the discovery file
 * (0600, atomic, removed only by the process that wrote it). Always a temp path: never the real api.json.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ApiDoor, apiAuthMode, defaultDiscoveryFilePath, parseBearer } from '../api-door';
import { getRuntimeDir, runtimeDirUnder } from '../../../shared/paths';

/** The mode Windows reports for any file it may write; it has no such bits (the folder's own rights hold there). */
const mode = (unix: number): number => (process.platform === 'win32' ? 0o666 : unix);

describe('ApiDoor (S-387)', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-door-'));
    ApiDoor.resetForTests();
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('jest never points the door at the real file', () => {
    expect(defaultDiscoveryFilePath()).not.toBe(path.join(os.homedir(), '.signals-and-sorcery', 'api.json'));
    // Without the override: api.json in the runtime folder (~/.signals-and-sorcery on macOS; XDG runtime on Linux).
    expect(defaultDiscoveryFilePath({})).toBe(path.join(runtimeDirUnder(os.homedir(), process.platform, {}), 'api.json'));
    // jest isolates the runtime folder (jest.setup.js): never the session's real one.
    if (process.platform === 'linux') expect(getRuntimeDir()).toBe(path.join(os.tmpdir(), 'sas-jest-runtime', 'signals-and-sorcery'));
    if (process.platform !== 'linux') expect(defaultDiscoveryFilePath({})).toBe(path.join(os.homedir(), '.signals-and-sorcery', 'api.json'));
  });

  it('parses bearer headers', () => {
    expect(parseBearer('Bearer abc')).toBe('abc');
    expect(parseBearer('bearer   abc ')).toBe('abc');
    expect(parseBearer('Basic abc')).toBeUndefined();
    expect(parseBearer(undefined)).toBeUndefined();
  });

  it('issues tokens and resolves them; unknown and missing are distinguished', () => {
    const door = ApiDoor.getInstance();
    const { token, record } = door.issueToken({ participantId: 'agent:brain', label: 'brain' });
    expect(token).toMatch(/^sas_/);
    expect(door.resolveBearer(`Bearer ${token}`)).toEqual({ status: 'valid', record });
    expect(door.resolveBearer('Bearer sas_nope')).toEqual({ status: 'unknown' });
    expect(door.resolveBearer(undefined)).toEqual({ status: 'none' });
    expect(door.revoke(record.tokenId)).toBe(true);
    expect(door.resolveBearer(`Bearer ${token}`)).toEqual({ status: 'unknown' });
  });

  it('one CLI token per boot', () => {
    const door = ApiDoor.getInstance();
    expect(door.ensureCliToken().token).toBe(door.ensureCliToken().token);
    expect(door.ensureCliToken().record.participantId).toBe('local:cli-door');
  });

  it('writes the discovery file 0600 in a 0700 dir, with the bound port and a working token', () => {
    const door = ApiDoor.getInstance();
    const file = path.join(dir, 'nested', 'api.json');
    door.writeDiscoveryFile({ host: '127.0.0.1', port: 7657, filePath: file, env: {} });
    const data = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(data).toMatchObject({ version: 1, url: 'http://127.0.0.1:7657', port: 7657, auth: 'strict', pid: process.pid, participantId: 'local:cli-door' });
    expect(door.resolveBearer(`Bearer ${String(data.token)}`).status).toBe('valid');
    expect(fs.statSync(file).mode & 0o777).toBe(mode(0o600));
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(mode(0o700));
    expect(fs.readdirSync(path.dirname(file))).toEqual(['api.json']); // no tmp left behind
  });

  it('Linux: narrows an existing runtime folder to 0700, never the parent of an overridden path', () => {
    if (process.platform !== 'linux') return;
    const door = ApiDoor.getInstance();
    // An overridden path in an existing 0755 folder: the folder keeps its mode.
    const shared = path.join(dir, 'shared');
    fs.mkdirSync(shared, { mode: 0o755 });
    fs.chmodSync(shared, 0o755);
    door.writeDiscoveryFile({ host: '127.0.0.1', port: 1, filePath: path.join(shared, 'api.json'), env: {} });
    expect(fs.statSync(shared).mode & 0o777).toBe(mode(0o755));
    // The runtime folder itself, existing and 0755 before: narrowed to 0700, the file 0600.
    const env = { XDG_RUNTIME_DIR: path.join(dir, 'run') };
    const runtime = path.join(dir, 'run', 'signals-and-sorcery');
    fs.mkdirSync(runtime, { recursive: true, mode: 0o755 });
    fs.chmodSync(runtime, 0o755);
    const written = door.writeDiscoveryFile({ host: '127.0.0.1', port: 1, env });
    expect(written).toBe(path.join(runtime, 'api.json'));
    expect(fs.statSync(runtime).mode & 0o777).toBe(mode(0o700));
    expect(fs.statSync(written).mode & 0o777).toBe(mode(0o600));
  });

  it('removes the file only while it still names this process', () => {
    const door = ApiDoor.getInstance();
    const file = path.join(dir, 'api.json');
    door.writeDiscoveryFile({ host: '127.0.0.1', port: 1, filePath: file, env: {} });
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid + 1 }));
    door.removeDiscoveryFile();
    expect(fs.existsSync(file)).toBe(true); // another app instance owns it now
    door.writeDiscoveryFile({ host: '127.0.0.1', port: 1, filePath: file, env: {} });
    door.removeDiscoveryFile();
    expect(fs.existsSync(file)).toBe(false);
  });

  it('auth mode: strict by default and on non-loopback binds; compat only via explicit opt-in on loopback (SAS-011)', () => {
    expect(apiAuthMode({})).toBe('strict');
    expect(apiAuthMode({ SAS_API_AUTH: 'STRICT' })).toBe('strict');
    expect(apiAuthMode({ SAS_API_AUTH: 'off' })).toBe('strict');
    expect(apiAuthMode({ SAS_API_AUTH: 'compat' }, '127.0.0.1')).toBe('compat');
    expect(apiAuthMode({ SAS_API_AUTH: 'compat' }, '0.0.0.0')).toBe('strict');
  });
});
