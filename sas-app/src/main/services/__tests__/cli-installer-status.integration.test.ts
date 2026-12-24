/** @jest-environment node */

import * as actualFs from 'node:fs';
import * as actualOs from 'node:os';
import * as path from 'node:path';
import * as asar from '@electron/asar';
import type { Configuration, PlatformSpecificBuildOptions } from 'app-builder-lib';
import type { FileMatcher } from 'app-builder-lib/out/fileMatcher';
import { build } from '../../../../package.json';
import { spawnSync } from 'node:child_process';
import { wholeAsar } from '../../../test/helpers/whole-asar';

// These runtime exports are missing from the pinned builder declarations.
const { copyFiles, getMainFileMatchers } = jest.requireActual<{
  copyFiles(matchers: FileMatcher[], transformer: undefined, useHardLinks: boolean): Promise<unknown>;
  getMainFileMatchers(
    source: string,
    destination: string,
    expand: (pattern: string) => string,
    options: PlatformSpecificBuildOptions,
    packager: { info: {
      config: Configuration;
      projectDir: string;
      buildResourcesDir: string;
      isPrepackedAppAsar: boolean;
      debugLogger: { isEnabled: boolean };
    } },
    output: string,
    isElectronCompile: boolean,
  ): FileMatcher[];
}>('app-builder-lib/out/fileMatcher');

// macOS answers with the real path of its temporary folder (/private/var for /var).
const mockRoot = actualFs.realpathSync(actualFs.mkdtempSync(path.join(actualOs.tmpdir(), 'sas-cli-status-')));
const mockHome = path.join(mockRoot, 'home');
const mockSystem = path.join(mockRoot, 'system', 'sas');
const mockUser = path.join(mockHome, '.local', 'bin', 'sas');
let mockExe: string;
const mockHandlers = new Map<string, () => unknown>();
const originalElectron = Object.getOwnPropertyDescriptor(process.versions, 'electron');

jest.mock('os', () => ({ ...jest.requireActual('os'), homedir: () => mockHome }));
jest.mock('electron', () => ({
  app: { getPath: () => mockExe },
  ipcMain: { handle: (name: string, handler: () => unknown) => mockHandlers.set(name, handler) },
}));
jest.mock('fs', () => {
  const real = jest.requireActual<typeof actualFs>('node:fs');
  const map = (file: string) => file === '/usr/local/bin/sas' ? mockSystem : file;
  return {
    ...real,
    accessSync: (file: string, mode: number) => real.accessSync(map(file), mode),
    promises: {
      ...real.promises,
      readFile: (file: string, encoding: BufferEncoding) => real.promises.readFile(map(file), encoding),
      realpath: (file: string) => real.promises.realpath(map(file)),
      async stat(file: string) {
        const marker = 'app.asar' + path.sep;
        const index = file.indexOf(marker);
        if (index === -1 || !process.versions.electron) return real.promises.stat(map(file));
        // Use the locked archive reader to emulate Electron's virtual fs in plain Node.
        const archive = file.slice(0, index + marker.length - 1);
        const member = file.slice(index + marker.length);
        try {
          const entry = asar.statFile(archive, member);
          return { isFile: () => 'size' in entry };
        } catch {
          throw Object.assign(new Error('Fixture archive member not found'), { code: 'ENOENT' });
        }
      },
    },
  };
});

import { generateWrapperScript, getStatus } from '../cli-installer';
import { registerCliInstallIpc } from '../../ipc-cli-install';
import { notOnWindows } from '../../../test/helpers/not-on-windows';

function write(file: string, bytes: string, mode = 0o644) {
  actualFs.mkdirSync(path.dirname(file), { recursive: true });
  actualFs.writeFileSync(file, bytes, { mode });
}

function wrapper(cliEntry: string, mode = 0o755) {
  write(mockUser, generateWrapperScript({ appExe: mockExe, cliEntry, version: '6.0.0-fixture' }), mode);
}

/** As on a Mac, whose wrapper this is about; Windows is asked in another way (cli-installer-windows.ts). */
const fromSettings = async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
  try { return await mockHandlers.get('cli:getStatus')!(); } finally { Object.defineProperty(process, 'platform', platform); }
};

beforeEach(() => {
  actualFs.rmSync(mockHome, { recursive: true, force: true });
  actualFs.rmSync(path.dirname(mockSystem), { recursive: true, force: true });
  mockExe = path.join(mockRoot, 'Fixture Studio.app', 'Contents', 'MacOS', 'fixture-electron');
  write(mockExe, '#!/bin/sh\n[ -r "$1" ] && [ "$2" = --version ] || exit 127\nprintf "6.0.0-fixture\\n"\n', 0o755);
  registerCliInstallIpc();
});
afterEach(() => {
  if (originalElectron) Object.defineProperty(process.versions, 'electron', originalElectron);
  else Reflect.deleteProperty(process.versions, 'electron');
});
afterAll(() => actualFs.rmSync(mockRoot, { recursive: true, force: true }));

const onUnix = notOnWindows('the wrapper is a shell script with an execute bit');

onUnix('distinguishes a runnable version-unchecked wrapper from a missing development CLI entry', async () => {
  const entry = path.join(mockRoot, 'dev', 'dist', 'cli', 'sas.js');
  write(entry, '// fixture');
  wrapper(entry);
  expect(await getStatus(mockExe)).toMatchObject({ state: 'installed', location: 'user', version: null, requiresPathManualAdd: true });
  expect(await fromSettings()).toMatchObject({ state: 'installed', version: null });
  expect(spawnSync(mockUser, ['--version'], { encoding: 'utf8' })).toMatchObject({ status: 0, stdout: '6.0.0-fixture\n' });

  actualFs.unlinkSync(entry);
  expect(await fromSettings()).toMatchObject({ state: 'stale', location: 'user', reason: 'cli-entry-unavailable' });
  expect(spawnSync(mockUser, ['--version']).status).toBe(127);
});

onUnix('reports an ordinary non-executable wrapper and preserves the existing move and system precedence rules', async () => {
  const entry = path.join(mockRoot, 'ordinary.js');
  write(entry, '// fixture');
  wrapper(entry, 0o644);
  expect(await fromSettings()).toMatchObject({ state: 'stale', reason: 'wrapper-not-executable' });
  const earlier = mockExe;
  mockExe = path.join(mockRoot, 'app moved', 'fixture-electron');
  write(mockExe, '#!/bin/sh\nexit 0\n', 0o755);
  expect(await fromSettings()).toMatchObject({ state: 'stale', reason: 'app-moved', wrapperAppPath: earlier });

  write(mockSystem, '#!/bin/sh\nexit 8\n', 0o755);
  expect(await fromSettings()).toMatchObject({ state: 'foreign', target: mockSystem });
});

it('checks real ASAR members in Electron mode and leaves a plain Node lookup unchecked', async () => {
  const packageRoot = path.join(mockRoot, 'archive-input');
  const bundle = path.join(mockRoot, 'Fixture Studio.app', 'Contents', 'Resources', 'app.asar');
  const member = path.join('dist', 'cli', 'sas.js');
  write(path.join(packageRoot, member), '// packaged fixture member');
  const copyRoot = path.join(mockRoot, 'effective-app-files');
  const packager = {
    info: {
      config: build as Configuration, projectDir: packageRoot, buildResourcesDir: 'build',
      isPrepackedAppAsar: false, debugLogger: { isEnabled: false },
    },
  };
  const mac = build.mac as PlatformSpecificBuildOptions;
  const matchers = getMainFileMatchers(packageRoot, copyRoot, value => value,
    mac, packager, path.join(packageRoot, '..', 'out'), false);
  const entrySource = path.join(packageRoot, member);
  expect(matchers.some(matcher => matcher.createFilter()(entrySource, actualFs.lstatSync(entrySource)))).toBe(true);
  await copyFiles(matchers, undefined, false);
  expect(actualFs.readFileSync(path.join(copyRoot, member), 'utf8')).toBe('// packaged fixture member');
  await asar.createPackage(copyRoot, bundle);
  await wholeAsar(bundle);
  const entry = path.join(bundle, member);
  expect(actualFs.existsSync(entry)).toBe(false);
  expect(asar.statFile(bundle, member)).toMatchObject({ size: expect.any(Number) });

  wrapper(entry);
  Object.defineProperty(process.versions, 'electron', { value: 'fixture', configurable: true });
  expect(await fromSettings()).toMatchObject({ state: 'installed', location: 'user', version: null });
  actualFs.unlinkSync(path.join(packageRoot, member));
  write(path.join(packageRoot, 'other.js'), '// keep the archive present');
  const withoutCli = path.join(path.dirname(bundle), 'missing-member', 'app.asar');
  await asar.createPackage(packageRoot, withoutCli);
  await wholeAsar(withoutCli);
  wrapper(path.join(withoutCli, member));
  expect(await fromSettings()).toMatchObject({ state: 'stale', reason: 'cli-entry-unavailable' });

  Reflect.deleteProperty(process.versions, 'electron');
  expect(await fromSettings()).toMatchObject({ state: 'installed', version: null });
});
