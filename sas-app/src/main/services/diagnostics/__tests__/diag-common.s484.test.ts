/**
 * @jest-environment node
 */
/**
 * S-484: the shared pieces: the D8 hash (ADR 0011's vectors, the same in core, child and app), the install salt
 * (0600, stable, never in a log folder), the folders (0700, canonical), the corr grammar and the file names.
 * Every path is a temp dir.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  appLevelFor,
  diagFileName,
  diagLogRoot,
  ensureDiagFolders,
  hashName,
  isoMicros,
  isValidCorr,
  launchLevelFor,
  levelPasses,
  loadOrCreateInstallSalt,
  parseDiagFileName,
} from '../diag-common';

/** The mode Windows reports for any file it may write; it has no such bits (the folder's own rights hold there). */
const mode = (unix: number): number => (process.platform === 'win32' ? 0o666 : unix);

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 's484-common-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('D8 name hash', () => {
  const salt = '000102030405060708090a0b0c0d0e0f';
  it('matches the ADR 0011 vectors', () => {
    expect(hashName(salt, 'My Secret Song')).toBe('h:72a9021a');
    expect(hashName(salt, 'SAS Lab Gain')).toBe('h:28d9b060');
  });
  it('is HMAC-SHA256 (RFC 4231 case 2, key "Jefe")', () => {
    const key = Buffer.from('Jefe').toString('hex');
    expect(hashName(key, 'what do ya want for nothing?')).toBe('h:5bdcc146');
    expect(crypto.createHmac('sha256', 'Jefe').update('what do ya want for nothing?').digest('hex')).toBe(
      '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843'
    );
  });
});

describe('install salt', () => {
  it('is made once: 32 hex, 0600, stable across reads', () => {
    const file = path.join(tmp, 'userData', 'diagnostics-log-salt');
    const a = loadOrCreateInstallSalt(file);
    expect(a.created).toBe(true);
    expect(a.salt).toMatch(/^[0-9a-f]{32}$/);
    expect(fs.statSync(file).mode & 0o777).toBe(mode(0o600));
    const b = loadOrCreateInstallSalt(file);
    expect(b).toEqual({ salt: a.salt, created: false, replacedMalformed: false });
    expect(fs.readdirSync(path.dirname(file))).toEqual(['diagnostics-log-salt']);
  });
  it('replaces a malformed salt (moved aside) and says so', () => {
    const file = path.join(tmp, 'salt');
    fs.writeFileSync(file, 'not hex');
    const r = loadOrCreateInstallSalt(file);
    expect(r.replacedMalformed).toBe(true);
    expect(r.salt).toMatch(/^[0-9a-f]{32}$/);
    expect(fs.readFileSync(`${file}.bad`, 'utf8')).toBe('not hex');
  });
});

describe('folders', () => {
  it('makes root/{core,host,app,bundles} 0700 and returns canonical paths', () => {
    const root = diagLogRoot(path.join(tmp, 'home'), 'darwin', path.join(tmp, 'ud'));
    expect(root).toBe(path.join(tmp, 'home', 'Library', 'Logs', 'Signals & Sorcery'));
    const f = ensureDiagFolders(root);
    for (const d of [f.root, f.core, f.host, f.app, f.bundles]) {
      expect(fs.statSync(d).mode & 0o777).toBe(mode(0o700));
      expect(fs.realpathSync(d)).toBe(d);
    }
    expect(path.basename(f.core)).toBe('core');
    expect(path.basename(f.host)).toBe('host');
  });
  it('narrows an existing folder to 0700', () => {
    const root = path.join(tmp, 'r');
    fs.mkdirSync(path.join(root, 'core'), { recursive: true, mode: 0o755 });
    fs.chmodSync(path.join(root, 'core'), 0o755);
    const f = ensureDiagFolders(root);
    expect(fs.statSync(f.core).mode & 0o777).toBe(mode(0o700));
  });
});

describe('grammar and names', () => {
  it('corr: 1-64 bytes of [A-Za-z0-9._:-]', () => {
    expect(isValidCorr('3f2a1c9e-1111-4222-8333-944455556666')).toBe(true);
    expect(isValidCorr('plan:run.1_x')).toBe(true);
    expect(isValidCorr('')).toBe(false);
    expect(isValidCorr('a'.repeat(65))).toBe(false);
    expect(isValidCorr('has space')).toBe(false);
    expect(isValidCorr('é')).toBe(false);
    expect(isValidCorr(7)).toBe(false);
  });
  it('file names round-trip', () => {
    const d = new Date(Date.UTC(2026, 10, 10, 9, 8, 7));
    expect(diagFileName('app', d, 42, 0)).toBe('app-20261110T090807Z-42.log');
    expect(diagFileName('app', d, 42, 3)).toBe('app-20261110T090807Z-42-3.log');
    expect(parseDiagFileName('core-20261110T090807Z-42-3.log.gz')).toEqual({
      comp: 'core',
      start: '20261110T090807Z',
      pid: 42,
      part: 3,
      gz: true,
      session: 'core-20261110T090807Z-42',
    });
    expect(parseDiagFileName('salt')).toBeNull();
    expect(parseDiagFileName('current')).toBeNull();
    expect(isoMicros(d)).toBe('2026-11-10T09:08:07.000000Z');
  });
  it('levels and modes', () => {
    expect(levelPasses('warn', 'warn')).toBe(true);
    expect(levelPasses('info', 'warn')).toBe(false);
    expect(levelPasses('error', 'off')).toBe(false);
    expect(launchLevelFor('off')).toBeNull();
    expect(launchLevelFor('normal')).toBe('info');
    expect(launchLevelFor('verbose')).toBe('info');
    expect(appLevelFor('off')).toBe('warn');
    expect(appLevelFor('verbose')).toBe('debug');
  });
});
