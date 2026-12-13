/**
 * Windows-simulation regression tests for the electron-builder afterPack
 * hook. The old hook located resources ONLY via the mac .app bundle and
 * returned early otherwise — so on Windows the mac arm64/x86_64 binaries
 * (hundreds of MB) shipped inside the NSIS installer, and Resources/shared
 * (required by the out-of-asar MCP server) was never staged.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const hook = require('../fix-python-framework');

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'afterpack-test-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function mkdirs(...dirs: string[]): void {
  for (const dir of dirs) fs.mkdirSync(path.join(tmpDir, dir), { recursive: true });
}

describe('resolveResourcesDir', () => {
  it('finds Contents/Resources inside a mac .app bundle', () => {
    mkdirs('Signals & Sorcery.app/Contents/Resources');
    const { appBundle, resourcesDir } = hook.resolveResourcesDir(tmpDir);
    expect(appBundle).toBe(path.join(tmpDir, 'Signals & Sorcery.app'));
    expect(resourcesDir).toBe(path.join(tmpDir, 'Signals & Sorcery.app', 'Contents', 'Resources'));
  });

  it('finds the flat resources dir of a Windows/Linux unpacked layout', () => {
    mkdirs('resources');
    const { appBundle, resourcesDir } = hook.resolveResourcesDir(tmpDir);
    expect(appBundle).toBeNull();
    expect(resourcesDir).toBe(path.join(tmpDir, 'resources'));
  });

  it('returns null resourcesDir when neither layout exists', () => {
    expect(hook.resolveResourcesDir(tmpDir).resourcesDir).toBeNull();
  });
});

describe('stripNonMatchingArch', () => {
  it('keeps win32-x64 and strips the mac arch dirs on a Windows build', () => {
    mkdirs(
      'resources/sas-core/arm64',
      'resources/sas-core/x86_64',
      'resources/sas-core/win32-x64',
      'resources/sas-core/models',
    );
    const engineDir = path.join(tmpDir, 'resources', 'sas-core');

    hook.stripNonMatchingArch(engineDir, 'sas-core', 'win32-x64');

    expect(fs.readdirSync(engineDir).sort()).toEqual(['models', 'win32-x64']);
  });

  it('keeps arm64 and strips the others on a mac arm64 build', () => {
    mkdirs(
      'resources/audio-tool/arm64',
      'resources/audio-tool/x86_64',
      'resources/audio-tool/win32-x64',
    );
    const toolDir = path.join(tmpDir, 'resources', 'audio-tool');

    hook.stripNonMatchingArch(toolDir, 'audio-tool', 'arm64');

    expect(fs.readdirSync(toolDir)).toEqual(['arm64']);
  });

  it('is a no-op on a missing resource dir', () => {
    expect(() =>
      hook.stripNonMatchingArch(path.join(tmpDir, 'nope'), 'nope', 'arm64'),
    ).not.toThrow();
  });
});

describe('removeNonMatchingArchitectures', () => {
  it('sweeps all three binary resource dirs against the target folder', () => {
    mkdirs(
      'resources/sas-core/arm64',
      'resources/sas-core/win32-x64',
      'resources/audio-tool/x86_64',
      'resources/audio-tool/win32-x64',
      'resources/stem-splitter/arm64',
      'resources/stem-splitter/win32-x64',
      'resources/stem-splitter/models',
    );
    const resourcesDir = path.join(tmpDir, 'resources');

    hook.removeNonMatchingArchitectures(resourcesDir, 'win32-x64');

    expect(fs.readdirSync(path.join(resourcesDir, 'sas-core'))).toEqual(['win32-x64']);
    expect(fs.readdirSync(path.join(resourcesDir, 'audio-tool'))).toEqual(['win32-x64']);
    expect(fs.readdirSync(path.join(resourcesDir, 'stem-splitter')).sort()).toEqual([
      'models',
      'win32-x64',
    ]);
  });

  it('keeps the engine core on a mac arm64 build and strips any other arch staged beside it', () => {
    mkdirs('resources/sas-core/arm64', 'resources/sas-core/x86_64');
    fs.writeFileSync(path.join(tmpDir, 'resources/sas-core/arm64/sas-core'), 'core');
    const resourcesDir = path.join(tmpDir, 'resources');

    hook.removeNonMatchingArchitectures(resourcesDir, 'arm64');

    expect(fs.readdirSync(path.join(resourcesDir, 'sas-core'))).toEqual(['arm64']);
    expect(fs.readFileSync(path.join(resourcesDir, 'sas-core/arm64/sas-core'), 'utf-8')).toBe('core');
  });
});
