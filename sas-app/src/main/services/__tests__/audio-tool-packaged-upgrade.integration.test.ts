/** @jest-environment node */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import type { Configuration } from 'app-builder-lib';
import type { FileMatcher } from 'app-builder-lib/out/fileMatcher';
import { getFileMatchers } from 'app-builder-lib/out/fileMatcher';
import { build } from '../../../../package.json';

// The pinned matcher ships this runtime export without a declaration.
const { copyFiles } = jest.requireActual<{
  copyFiles(matchers: FileMatcher[], transformer: undefined, useHardLinks: boolean): Promise<unknown>;
}>('app-builder-lib/out/fileMatcher');

let mockHome: string;
const mockState = new Map<string, unknown>();
jest.mock('electron', () => ({
  app: { isPackaged: true, getVersion: () => '6.0.0-fixture', getPath: () => mockHome },
}));
jest.mock('electron-store', () => class {
  get(key: string) { return mockState.get(key); }
  set(key: string, value: unknown) { mockState.set(key, value); }
});

import { getNativeBinaryArchDir } from '../../../shared/paths';
import { AudioToolInstallerService as audioTool } from '../audio-tool-installer';
import { onlyOn } from '../../../test/helpers/not-on-windows';

const onDarwin = onlyOn('darwin', 'the resource it installs is the Mac package\'s');
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const executable = (payload: object) => Buffer.from(
  `#!/bin/sh\n[ "$1" = "ping" ] || exit 2\nprintf '%s\\n' '${JSON.stringify(payload)}'\n`
);
const nativeReply = (version: string) => executable({ type: 'ping', status: 'ok', success: true, version });

onDarwin('installs the effective Mac resource, retains it on refusal and replaces it on a valid retry', async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-packaged-audio-tool-'));
  const resourceProperty = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
  try {
    mockState.clear();
    mockHome = path.join(fixture, 'home');
    fs.mkdirSync(mockHome);
    const appProject = path.join(fixture, 'builder-app');
    const resourcesPath = path.join(fixture, 'Fixture.app', 'Contents', 'Resources');
    Object.defineProperty(process, 'resourcesPath', { value: resourcesPath, configurable: true });
    const arch = getNativeBinaryArchDir();
    const sourceRoot = path.join(appProject, 'resources', 'audio-tool');
    const source = path.join(sourceRoot, arch, 'sas-audio-tool');
    fs.mkdirSync(path.dirname(source), { recursive: true });
    const installed = path.join(mockHome, 'Library/Application Support/signals-and-sorcery/bin/audio-tool/sas-audio-tool');
    expect(audioTool.getBinaryPath()).toBe(installed);
    const bundled = path.join(resourcesPath, 'audio-tool', arch, 'sas-audio-tool');
    const matcherOptions = {
      defaultSrc: appProject,
      customBuildOptions: build.mac as Parameters<typeof getFileMatchers>[3]['customBuildOptions'],
      globalOutDir: path.join(fixture, 'build-out'),
      macroExpander: (value: string) => value.replaceAll('${arch}', arch),
    };
    const packageHelper = async (bytes: Buffer): Promise<void> => {
      fs.writeFileSync(source, bytes, { mode: 0o755 });
      const matcher = getFileMatchers(build as Configuration, 'extraResources', resourcesPath, matcherOptions)
        ?.find(entry => entry.from === sourceRoot);
      expect(matcher?.to).toBe(path.join(resourcesPath, 'audio-tool'));
      await copyFiles([matcher!], undefined, false);
      expect(fs.readFileSync(bundled)).toEqual(bytes);
    };

    const original = nativeReply('old');
    await packageHelper(original);
    await audioTool.install();
    expect(await audioTool.ping()).toEqual({ ok: true, version: 'old' });
    expect(fs.readFileSync(installed)).toEqual(original);
    const record = mockState.get('audioToolInstallation');
    expect(record).toMatchObject({ sourceBinaryHash: hash(original), architecture: arch, installedVersion: '6.0.0-fixture' });
    const inode = fs.statSync(installed).ino;
    const sibling = path.join(path.dirname(installed), 'neighbor.txt');
    fs.writeFileSync(sibling, 'preserve this fixture');
    await audioTool.install();
    expect(fs.statSync(installed).ino).toBe(inode);
    expect(mockState.get('audioToolInstallation')).toBe(record);

    for (const envelope of [
      { success: false, version: 'wrong' },
      { version: 'wrong' },
      { success: true, version: ' ' },
    ]) {
      await packageHelper(executable({ type: 'ping', status: 'ok', ...envelope }));
      await expect(audioTool.forceReinstall()).rejects.toThrow('Staged audio tool failed its ping');
      expect(await audioTool.ping()).toEqual({ ok: true, version: 'old' });
      expect(fs.readFileSync(installed)).toEqual(original);
      expect(fs.statSync(installed).ino).toBe(inode);
      expect(mockState.get('audioToolInstallation')).toBe(record);
      expect(fs.readFileSync(sibling, 'utf8')).toBe('preserve this fixture');
    }

    const replacement = nativeReply('new');
    await packageHelper(replacement);
    await audioTool.forceReinstall();
    expect(await audioTool.ping()).toEqual({ ok: true, version: 'new' });
    expect(fs.readFileSync(installed)).toEqual(fs.readFileSync(bundled));
    expect(fs.readFileSync(installed)).toEqual(replacement);
    expect(mockState.get('audioToolInstallation')).toMatchObject({ sourceBinaryHash: hash(replacement), architecture: arch });
    expect(fs.readFileSync(sibling, 'utf8')).toBe('preserve this fixture');

    // A legacy status-only helper still answers the public ping API.
    fs.writeFileSync(installed, executable({ type: 'ping', status: 'ok', version: 'legacy' }));
    expect(await audioTool.ping()).toEqual({ ok: true, version: 'legacy' });
  } finally {
    if (resourceProperty) Object.defineProperty(process, 'resourcesPath', resourceProperty);
    else Reflect.deleteProperty(process, 'resourcesPath');
    mockState.clear();
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
