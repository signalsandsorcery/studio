/**
 * @jest-environment node
 *
 * The electron-builder pack hooks dispatch on the platform: a Linux build checks its payload and notices, and a
 * macOS build still reaches the arm64 stage, signing and packaged verification exactly as before.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as path from 'path';

const mockContract = { assertReleaseResources: jest.fn() };
const mockStems = { assertDarwinStemModelStage: jest.fn() };
let mockPrivateFiles = true;
jest.mock('../private-release-step', () => ({
  hasPayloadList: (): boolean => mockPrivateFiles,
  privateReleaseStep: (name: string): unknown =>
    !mockPrivateFiles ? null : name === 'rust-release-contract' ? mockContract : name === 'stage-stem-splitter-models' ? mockStems : null,
}));
jest.mock('../release-native-signing', () => ({ signNativeResources: jest.fn(), verifyPackaged: jest.fn() }));
jest.mock('../fix-python-framework', () => ({ __esModule: true, default: jest.fn(async (): Promise<void> => undefined) }));
jest.mock('../stage-linux-payload', () => ({
  assertLinuxStage: jest.fn(),
  assertDescendsFrom: jest.fn(),
  loadPayload: jest.fn(() => ({ selection: { studioCommit: 'c'.repeat(40) } })),
}));

jest.mock('../stage-windows-payload', () => ({
  assertWindowsStage: jest.fn(),
  loadPayload: jest.fn(() => ({ selection: { studioCommit: 'w'.repeat(40) } })),
}));

jest.mock('../simulacrum-stage', () => ({ assertSimulacrumStage: jest.fn() }));
jest.mock('../release-folders', () => ({ assertReleaseFolders: jest.fn() }));

type Hook = (context: Record<string, unknown>) => Promise<void>;
interface Mocked { [name: string]: jest.Mock }

// eslint-disable-next-line @typescript-eslint/no-var-requires
const beforePack = require('../release-before-pack') as Hook;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const afterPack = require('../release-after-pack') as Hook;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const afterSign = require('../release-after-sign') as Hook;
const contract = mockContract;
const stems = mockStems;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const signing = require('../release-native-signing') as Mocked;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const linux = require('../stage-linux-payload') as Mocked;

// eslint-disable-next-line @typescript-eslint/no-var-requires
const win = require('../stage-windows-payload') as Mocked;

// eslint-disable-next-line @typescript-eslint/no-var-requires
const simulacrum = require('../simulacrum-stage') as Mocked;

// eslint-disable-next-line @typescript-eslint/no-var-requires
const folders = require('../release-folders') as Mocked;

const ARCH = { x64: 1, arm64: 3 };
const linuxBuild = (productName: string): Record<string, unknown> => ({ electronPlatformName: 'linux', packager: { appInfo: { productName } } });

const PRESETS = path.resolve(__dirname, '../../resources/synth-presets/PRESET_VERSION');
let presets = true;

describe('the pack hooks dispatch on the platform', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPrivateFiles = true;
    presets = true;
    const files = jest.requireActual('fs') as typeof import('fs');
    const real = files.existsSync;
    jest.spyOn(files, 'existsSync').mockImplementation((file) => (file === PRESETS ? presets : real(file)));
  });
  afterEach(() => { jest.restoreAllMocks(); });

  it.each([['win32', 'Signals & Sorcery'], ['linux', 'signals-and-sorcery']])('before-pack, %s: a release without the synth presets is refused by name', async (electronPlatformName, productName) => {
    presets = false;
    await expect(beforePack({ electronPlatformName, packager: { appInfo: { productName } } })).rejects.toThrow('Not staged: the synth presets (resources/synth-presets)');
  });

  it.each([['win32', 'Signals & Sorcery'], ['linux', 'signals-and-sorcery']])("before-pack, %s: a release without the default synth's presets is refused", async (electronPlatformName, productName) => {
    simulacrum.assertSimulacrumStage.mockImplementationOnce(() => { throw new Error('no Simulacrum'); });
    await expect(beforePack({ electronPlatformName, packager: { appInfo: { productName } } })).rejects.toThrow('no Simulacrum');
    expect(simulacrum.assertSimulacrumStage).toHaveBeenCalledWith({ resources: path.resolve(__dirname, '../../resources') });
  });

  it.each([['win32', 'Signals & Sorcery'], ['linux', 'signals-and-sorcery']])('%s from the public source: one line says what was skipped, and the notices are still checked', async (electronPlatformName, productName) => {
    mockPrivateFiles = false;
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const context = { electronPlatformName, arch: ARCH.x64, appOutDir: path.join(__dirname, 'no-such-folder'), packager: { appInfo: { productName } } };
    await beforePack(context);
    expect(String(log.mock.calls[0]?.[0])).toMatch(/from the public source: skipped the release checks/);
    await expect(afterPack(context)).rejects.toThrow(/LICENSE|no-such-folder/);
    expect(win.assertWindowsStage).not.toHaveBeenCalled();
    expect(linux.assertLinuxStage).not.toHaveBeenCalled();
  });

  it('before-pack, Linux: the base-commit gate and the Linux stage, never the macOS stage', async () => {
    await beforePack(linuxBuild('signals-and-sorcery'));
    expect(linux.assertDescendsFrom).toHaveBeenCalledWith(expect.any(String), 'c'.repeat(40));
    expect(linux.assertLinuxStage).toHaveBeenCalledTimes(1);
    expect(folders.assertReleaseFolders).toHaveBeenCalledWith({ root: path.resolve(__dirname, '../../resources') });
    expect(contract.assertReleaseResources).not.toHaveBeenCalled();
    expect(stems.assertDarwinStemModelStage).not.toHaveBeenCalled();
  });

  it('before-pack, Linux: refuses a build that would install anywhere but /opt/signals-and-sorcery (E12)', async () => {
    await expect(beforePack(linuxBuild('Signals & Sorcery'))).rejects.toThrow(
      'A Linux build installs to /opt/Signals & Sorcery, not /opt/signals-and-sorcery: build through npm run release:linux-deb');
    await expect(beforePack({ electronPlatformName: 'linux' })).rejects.toThrow('installs to /opt/undefined');
    expect(linux.assertLinuxStage).not.toHaveBeenCalled();
  });

  it('before-pack, macOS: the arm64 stage and the stem models, never the Linux checks', async () => {
    await beforePack({ electronPlatformName: 'darwin' });
    expect(contract.assertReleaseResources).toHaveBeenCalledTimes(1);
    expect(stems.assertDarwinStemModelStage).toHaveBeenCalledTimes(1);
    expect(simulacrum.assertSimulacrumStage).toHaveBeenCalledWith({ resources: path.resolve(__dirname, '../../resources') });
    simulacrum.assertSimulacrumStage.mockImplementationOnce(() => { throw new Error('no Simulacrum'); });
    await expect(beforePack({ electronPlatformName: 'darwin' })).rejects.toThrow('no Simulacrum');
    expect(linux.assertLinuxStage).not.toHaveBeenCalled();
    expect(linux.assertDescendsFrom).not.toHaveBeenCalled();
  });

  it('after-pack, Linux x64: checks the payload, both notices, and the architecture', async () => {
    const fs = jest.requireActual('fs') as typeof import('fs');
    const os = jest.requireActual('os') as typeof import('os');
    const p = jest.requireActual('path') as typeof import('path');
    const out = fs.mkdtempSync(p.join(os.tmpdir(), 'linux-pack-'));
    const resources = p.join(out, 'resources');
    const notices = p.join(resources, 'notices');
    const context = { electronPlatformName: 'linux', arch: ARCH.x64, appOutDir: out };
    try {
      fs.mkdirSync(notices, { recursive: true });
      const names = ['LICENSE', 'THIRD_PARTY_NOTICES.md'];
      for (const name of names) {
        fs.copyFileSync(p.resolve(__dirname, '../../..', name), p.join(notices, name));
      }
      await afterPack(context);
      expect(linux.assertLinuxStage).toHaveBeenCalledWith({ resources });
      expect(folders.assertReleaseFolders).toHaveBeenCalledWith({ root: resources });
      expect(simulacrum.assertSimulacrumStage).toHaveBeenCalledWith({ resources });
      expect(signing.signNativeResources).not.toHaveBeenCalled();

      for (const name of names) {
        const packaged = p.join(notices, name);
        fs.unlinkSync(packaged);
        await expect(afterPack(context)).rejects.toMatchObject({ code: 'ENOENT', path: packaged });
        fs.writeFileSync(packaged, 'synthetic mismatch');
        await expect(afterPack(context)).rejects.toThrow(`Packaged notice differs from release source: ${name}`);
        fs.copyFileSync(p.resolve(__dirname, '../../..', name), packaged);
      }
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
    await expect(afterPack({ electronPlatformName: 'linux', arch: ARCH.arm64, appOutDir: '/out' })).rejects.toThrow('x64 only');
  });

  it('after-pack, macOS arm64: native signing as before; other platforms are refused', async () => {
    await afterPack({ electronPlatformName: 'darwin', arch: ARCH.arm64, appOutDir: '/out/mac-arm64' });
    expect(signing.signNativeResources).toHaveBeenCalledWith(expect.any(String), path.join('/out/mac-arm64/Signals & Sorcery.app/Contents/Resources'));
    expect(simulacrum.assertSimulacrumStage).toHaveBeenCalledWith({ resources: path.join('/out/mac-arm64/Signals & Sorcery.app/Contents/Resources') });
    expect(linux.assertLinuxStage).not.toHaveBeenCalled();
    signing.signNativeResources.mockClear();
    simulacrum.assertSimulacrumStage.mockImplementationOnce(() => { throw new Error('no Simulacrum'); });
    await expect(afterPack({ electronPlatformName: 'darwin', arch: ARCH.arm64, appOutDir: '/out/mac-arm64' })).rejects.toThrow('no Simulacrum');
    expect(signing.signNativeResources).not.toHaveBeenCalled();
    await expect(afterPack({ electronPlatformName: 'freebsd', arch: ARCH.x64, appOutDir: '/out' })).rejects.toThrow('macOS arm64');
  });

  it('macOS from the public source: one line says what was skipped, the notices are still checked, nothing is signed', async () => {
    mockPrivateFiles = false;
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const fs = jest.requireActual('fs') as typeof import('fs');
    const p = jest.requireActual('path') as typeof import('path');
    const out = fs.mkdtempSync(p.join((jest.requireActual('os') as typeof import('os')).tmpdir(), 'mac-pack-'));
    const packager = { config: { electronFuses: { runAsNode: true } } };
    const context = { electronPlatformName: 'darwin', arch: ARCH.arm64, appOutDir: out, packager };
    const notices = p.join(out, 'Signals & Sorcery.app/Contents/Resources/notices');
    try {
      await beforePack(context);
      const lines = log.mock.calls.map((c) => String(c[0]));
      expect(lines[0]).toMatch(/skipped the release checks, the stem models and signing/);
      const staged = fs.existsSync(p.resolve(__dirname, '../../resources/sas-core'));
      expect(lines.some((l) => l.includes('the audio engine (resources/sas-core)'))).toBe(!staged);
      await expect(afterPack(context)).rejects.toMatchObject({ code: 'ENOENT' });
      fs.mkdirSync(notices, { recursive: true });
      for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) fs.copyFileSync(p.resolve(__dirname, '../../..', name), p.join(notices, name));
      await afterPack(context);
      expect(packager.config.electronFuses).toEqual({ runAsNode: true, resetAdHocDarwinSignature: true });
      await afterSign(context);
      expect(signing.signNativeResources).not.toHaveBeenCalled();
      expect(signing.verifyPackaged).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      fs.rmSync(out, { recursive: true, force: true });
    }
  });

  it.each([[null, { runAsNode: true, resetAdHocDarwinSignature: true }], ['Somebody', { runAsNode: true }]])(
    'macOS, signed by %s: only an app that nobody signs is signed locally after its switches are set', async (identity, electronFuses) => {
      const packager = { config: { electronFuses: { runAsNode: true } }, platformSpecificBuildOptions: { identity } };
      await afterPack({ electronPlatformName: 'darwin', arch: ARCH.arm64, appOutDir: '/out/mac-arm64', packager });
      expect(packager.config.electronFuses).toEqual(electronFuses);
    });

  it('before-pack, Windows: the base-commit gate and the Windows stage, never the macOS stage', async () => {
    await beforePack({ electronPlatformName: 'win32' });
    expect(linux.assertDescendsFrom).toHaveBeenCalledWith(expect.any(String), 'w'.repeat(40));
    expect(win.assertWindowsStage).toHaveBeenCalledWith({ appRoot: expect.any(String) });
    expect(contract.assertReleaseResources).not.toHaveBeenCalled();
  });

  it('after-pack, Windows x64: checks the payload, both notices, and the architecture', async () => {
    const fs = jest.requireActual('fs') as typeof import('fs');
    const os = jest.requireActual('os') as typeof import('os');
    const p = jest.requireActual('path') as typeof import('path');
    const out = fs.mkdtempSync(p.join(os.tmpdir(), 'win-pack-'));
    const resources = p.join(out, 'resources');
    const notices = p.join(resources, 'notices');
    const context = { electronPlatformName: 'win32', arch: ARCH.x64, appOutDir: out };
    try {
      fs.mkdirSync(p.join(resources, 'sas-core', 'win32-x64'), { recursive: true });
      fs.mkdirSync(notices);
      for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
        fs.copyFileSync(p.resolve(__dirname, '../../..', name), p.join(notices, name));
      }
      await afterPack(context);
      expect(win.assertWindowsStage).toHaveBeenCalledWith({ resources });
      expect(simulacrum.assertSimulacrumStage).toHaveBeenCalledWith({ resources });
      expect(signing.signNativeResources).not.toHaveBeenCalled();

      for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
        const packaged = p.join(notices, name);
        fs.unlinkSync(packaged);
        await expect(afterPack(context)).rejects.toMatchObject({ code: 'ENOENT', path: packaged });
        fs.writeFileSync(packaged, 'synthetic mismatch');
        await expect(afterPack(context)).rejects.toThrow(`Packaged notice differs from release source: ${name}`);
        fs.copyFileSync(p.resolve(__dirname, '../../..', name), packaged);
      }

      fs.mkdirSync(p.join(resources, 'sas-core', 'arm64'));
      await expect(afterPack(context)).rejects.toThrow('other sas-core folders');
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
    await expect(afterPack({ electronPlatformName: 'win32', arch: ARCH.arm64, appOutDir: '/out' })).rejects.toThrow('x64 only');
  });

  it('after-sign: nothing on Windows (unsigned for now)', async () => {
    await afterSign({ electronPlatformName: 'win32', appOutDir: '/out/win-unpacked' });
    expect(signing.verifyPackaged).not.toHaveBeenCalled();
  });

  it('after-sign: nothing on Linux; the packaged verification on macOS', async () => {
    await afterSign({ electronPlatformName: 'linux', appOutDir: '/out/linux-unpacked' });
    expect(signing.verifyPackaged).not.toHaveBeenCalled();
    await afterSign({ electronPlatformName: 'darwin', appOutDir: '/out/mac-arm64' });
    expect(signing.verifyPackaged).toHaveBeenCalledWith(expect.any(String), path.join('/out/mac-arm64/Signals & Sorcery.app'));
  });
});
