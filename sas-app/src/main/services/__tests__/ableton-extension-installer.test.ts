/**
 * Tests for the Ableton extension auto-installer (decision logic + idempotent
 * copy). Uses real fs + temp dirs; no Electron.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  decideInstall,
  getAbletonExtensionInstallDir,
  installAbletonExtension,
  ABLETON_EXTENSION_ID,
  type AbletonInstallerDeps,
} from '../ableton-extension-installer';

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-installer-'));
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

function stageResources(version: string): string {
  const dir = path.join(tmp, 'resources', 'ableton-extension');
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ name: 'sas-ableton-extension', version }));
  fs.writeFileSync(path.join(dir, 'dist', 'extension.cjs'), `// extension v${version}`);
  return dir;
}

function makeDeps(over: Partial<AbletonInstallerDeps> = {}): AbletonInstallerDeps {
  const abletonBaseDir = path.join(tmp, 'Ableton');
  return {
    platform: 'darwin',
    abletonBaseDir,
    extensionsDir: path.join(abletonBaseDir, 'Extensions'),
    resourcesExtDir: path.join(tmp, 'resources', 'ableton-extension'),
    fs,
    ...over,
  };
}

const installedManifest = (d: AbletonInstallerDeps): string =>
  path.join(d.extensionsDir, ABLETON_EXTENSION_ID, 'manifest.json');
const installedEntry = (d: AbletonInstallerDeps): string =>
  path.join(d.extensionsDir, ABLETON_EXTENSION_ID, 'dist', 'extension.cjs');

describe('getAbletonExtensionInstallDir (per-OS, host-independent)', () => {
  it('uses %APPDATA%\\Ableton\\Extensions on win32', () => {
    const dir = getAbletonExtensionInstallDir(
      'win32',
      { APPDATA: 'C:\\Users\\steve\\AppData\\Roaming' },
      'C:\\Users\\steve',
    );
    expect(dir).toBe(
      path.win32.join(
        'C:\\Users\\steve\\AppData\\Roaming', 'Ableton', 'Extensions', ABLETON_EXTENSION_ID,
      ),
    );
    expect(dir).not.toContain('Library');
  });

  it('falls back to homedir AppData/Roaming on win32 without APPDATA', () => {
    const dir = getAbletonExtensionInstallDir('win32', {}, 'C:\\Users\\steve');
    expect(dir).toBe(
      path.win32.join(
        'C:\\Users\\steve', 'AppData', 'Roaming', 'Ableton', 'Extensions', ABLETON_EXTENSION_ID,
      ),
    );
  });

  it('uses ~/Library/Application Support/Ableton on darwin', () => {
    expect(getAbletonExtensionInstallDir('darwin', {}, '/Users/steve')).toBe(
      `/Users/steve/Library/Application Support/Ableton/Extensions/${ABLETON_EXTENSION_ID}`,
    );
  });
});

describe('decideInstall', () => {
  it('installs when nothing is installed, updates on version change, skips when equal', () => {
    expect(decideInstall('1.0.0', null)).toBe('installed');
    expect(decideInstall('1.1.0', '1.0.0')).toBe('updated');
    expect(decideInstall('1.0.0', '1.0.0')).toBe('skipped');
  });
});

describe('installAbletonExtension', () => {
  it('skips on non-macOS', () => {
    stageResources('1.0.0');
    const d = makeDeps({ platform: 'win32' });
    expect(installAbletonExtension(d).action).toBe('skipped');
  });

  it('skips (without creating folders) when Ableton is not installed', () => {
    stageResources('1.0.0');
    const d = makeDeps(); // abletonBaseDir does not exist
    const res = installAbletonExtension(d);
    expect(res).toMatchObject({ action: 'skipped', reason: 'ableton-not-installed' });
    expect(fs.existsSync(d.abletonBaseDir)).toBe(false);
  });

  it('skips when there is no bundled extension', () => {
    const d = makeDeps();
    fs.mkdirSync(d.abletonBaseDir, { recursive: true });
    expect(installAbletonExtension(d)).toMatchObject({ action: 'skipped', reason: 'no-bundled-extension' });
  });

  it('installs when Ableton is present and the extension is missing', () => {
    stageResources('1.0.0');
    const d = makeDeps();
    fs.mkdirSync(d.abletonBaseDir, { recursive: true });

    const res = installAbletonExtension(d);
    expect(res.action).toBe('installed');
    expect(res.version).toBe('1.0.0');
    expect(fs.existsSync(installedManifest(d))).toBe(true);
    expect(fs.readFileSync(installedEntry(d), 'utf8')).toContain('v1.0.0');
  });

  it('skips when the same version is already installed', () => {
    stageResources('1.0.0');
    const d = makeDeps();
    fs.mkdirSync(d.abletonBaseDir, { recursive: true });
    installAbletonExtension(d); // first install
    const again = installAbletonExtension(d);
    expect(again).toMatchObject({ action: 'skipped', reason: 'up-to-date' });
  });

  it('updates when the bundled version differs', () => {
    stageResources('1.0.0');
    const d = makeDeps();
    fs.mkdirSync(d.abletonBaseDir, { recursive: true });
    installAbletonExtension(d);

    stageResources('1.1.0'); // newer bundled payload
    const res = installAbletonExtension(d);
    expect(res.action).toBe('updated');
    expect(res.version).toBe('1.1.0');
    expect(fs.readFileSync(installedEntry(d), 'utf8')).toContain('v1.1.0');
  });
});
