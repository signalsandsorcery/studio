/**
 * Windows-simulation tests for the existing shared/paths.ts helpers — these
 * predate the win32-sim suite and had no direct coverage. toPosixPath takes
 * an injectable platform; the others read process.platform/arch/env, so the
 * house Object.defineProperty pattern (see stem-splitter-installer.test.ts)
 * stands in for a Windows process. jest.replaceProperty is NOT usable here:
 * process.platform is non-writable, so its restore step throws.
 */

import * as os from 'os';
import * as path from 'path';
import {
  APP_NAME,
  getConsistentUserDataPath,
  getNativeBinaryArchDir,
  toPosixPath,
  withExecutableExtension,
} from '../paths';

const realPlatform = process.platform;
const realArch = process.arch;
const realAppData = process.env.APPDATA;

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

function setArch(arch: NodeJS.Architecture): void {
  Object.defineProperty(process, 'arch', { value: arch, configurable: true });
}

afterEach(() => {
  setPlatform(realPlatform);
  setArch(realArch);
  if (realAppData === undefined) {
    delete process.env.APPDATA;
  } else {
    process.env.APPDATA = realAppData;
  }
});

describe('toPosixPath', () => {
  it('flips backslashes on win32', () => {
    expect(toPosixPath('C:\\Users\\fixtureuser\\kit.wav', 'win32')).toBe('C:/Users/fixtureuser/kit.wav');
  });

  it('handles mixed separators on win32', () => {
    expect(toPosixPath('C:\\Users/fixtureuser\\kit.wav', 'win32')).toBe('C:/Users/fixtureuser/kit.wav');
  });

  it('flips UNC prefixes on win32', () => {
    expect(toPosixPath('\\\\nas\\share\\kit.wav', 'win32')).toBe('//nas/share/kit.wav');
  });

  it('is the identity for already-posix paths on win32', () => {
    expect(toPosixPath('C:/Users/fixtureuser/kit.wav', 'win32')).toBe('C:/Users/fixtureuser/kit.wav');
  });

  it('preserves backslashes on POSIX — they are legal filename characters there', () => {
    expect(toPosixPath('/tmp/weird\\name.wav', 'darwin')).toBe('/tmp/weird\\name.wav');
    expect(toPosixPath('/tmp/weird\\name.wav', 'linux')).toBe('/tmp/weird\\name.wav');
  });
});

describe('withExecutableExtension', () => {
  it('appends .exe only on win32', () => {
    setPlatform('win32');
    expect(withExecutableExtension('sas-audio-engine')).toBe('sas-audio-engine.exe');
  });

  it('leaves the name bare on darwin and linux', () => {
    setPlatform('darwin');
    expect(withExecutableExtension('sas-audio-engine')).toBe('sas-audio-engine');
    setPlatform('linux');
    expect(withExecutableExtension('sas-audio-engine')).toBe('sas-audio-engine');
  });
});

describe('getNativeBinaryArchDir', () => {
  it('returns win32-x64 on Windows regardless of arch', () => {
    setPlatform('win32');
    setArch('x64');
    expect(getNativeBinaryArchDir()).toBe('win32-x64');
    setArch('arm64');
    expect(getNativeBinaryArchDir()).toBe('win32-x64');
  });

  it('returns bare arch dirs on macOS', () => {
    setPlatform('darwin');
    setArch('arm64');
    expect(getNativeBinaryArchDir()).toBe('arm64');
    setArch('x64');
    expect(getNativeBinaryArchDir()).toBe('x86_64');
  });
});

describe('getConsistentUserDataPath', () => {
  it('uses %APPDATA% on win32 when set', () => {
    setPlatform('win32');
    process.env.APPDATA = 'C:\\Users\\fixtureuser\\AppData\\Roaming';
    expect(getConsistentUserDataPath()).toBe(
      path.join('C:\\Users\\fixtureuser\\AppData\\Roaming', APP_NAME),
    );
  });

  it('falls back to homedir AppData/Roaming on win32 without APPDATA', () => {
    setPlatform('win32');
    delete process.env.APPDATA;
    expect(getConsistentUserDataPath()).toBe(
      path.join(os.homedir(), 'AppData', 'Roaming', APP_NAME),
    );
  });

  it('uses Library/Application Support on darwin', () => {
    setPlatform('darwin');
    expect(getConsistentUserDataPath()).toBe(
      path.join(os.homedir(), 'Library', 'Application Support', APP_NAME),
    );
  });
});
