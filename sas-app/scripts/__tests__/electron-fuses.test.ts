/**
 * @jest-environment node
 *
 * What the packaged app's Electron may do. The builder sets these switches in the program after the pack hook and before it
 * signs. Whether they work is seen on a packaged app only; this holds the choice and the reasons for it.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { FuseV1Options } from '@electron/fuses';

const APP = join(__dirname, '../..');
const { build } = JSON.parse(readFileSync(join(APP, 'package.json'), 'utf8')) as { build: Record<string, unknown> & { electronFuses: Record<string, boolean> } };
const read = (file: string): string => readFileSync(join(APP, file), 'utf8');

it('nobody gives the app code from outside, and it loads only the archive it was built with', () => {
  expect(build.electronFuses).toEqual({
    runAsNode: true,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true, // Enforced by Electron on macOS and Windows only; on Linux app.asar integrity is not checked by Electron (.deb installs /opt root-owned).
    onlyLoadAppFromAsar: true,
  });
  expect(build.asar).not.toBe(false);
});

it('the app may still run as Node: the sas command and the upload helper start that way', () => {
  for (const file of ['build/linux/sas', 'build/windows-command/sas.cmd', 'src/main/services/cli-installer.ts', 'src/main/services/arranger/sync/blob-uploader.ts']) {
    expect(read(file)).toContain('ELECTRON_RUN_AS_NODE');
  }
});

it('for a release the builder signs nothing locally: that would replace the signatures of the engine and its host', () => {
  expect(build.electronFuses).not.toHaveProperty('resetAdHocDarwinSignature');
});

it('the installed switch list knows all of them', () => {
  for (const name of Object.keys(build.electronFuses)) {
    expect(FuseV1Options).toHaveProperty(name[0].toUpperCase() + name.slice(1));
  }
});
