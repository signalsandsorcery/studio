/**
 * E12: an AppImage copy running with Chromium's sandbox off (electron-builder's launcher adds --no-sandbox where
 * unprivileged user namespaces are restricted) refuses to start and points to the .deb.
 */
import * as fs from 'fs';
import * as path from 'path';

const whenReady = jest.fn((): Promise<void> => Promise.resolve());
const exit = jest.fn();
const showErrorBox = jest.fn();
jest.mock('electron', () => ({ app: { whenReady, exit, commandLine: { hasSwitch: (): boolean => false } }, dialog: { showErrorBox } }));

import { APPIMAGE_SANDBOX_REFUSAL, appImageSandboxRefusal, refuseStart, sandboxSwitchedOff } from '../appimage-sandbox-guard';

describe('the AppImage sandbox guard (E12)', () => {
  const image = { APPIMAGE: '/home/u/Signals.AppImage' };

  it('refuses only an AppImage copy on Linux with the sandbox off, asking for the switch only then', () => {
    const on = (): boolean => true;
    const off = (): boolean => false;
    const never = (): boolean => { throw new Error('asked'); };
    expect(appImageSandboxRefusal('linux', image, on)).toBe(APPIMAGE_SANDBOX_REFUSAL);
    expect(appImageSandboxRefusal('linux', image, off)).toBeNull();
    expect(appImageSandboxRefusal('linux', {}, never)).toBeNull(); // the .deb (its sandbox: the setuid helper / AppArmor profile)
    expect(appImageSandboxRefusal('linux', { APPIMAGE: '' }, never)).toBeNull();
    expect(appImageSandboxRefusal('darwin', image, never)).toBeNull();
    expect(appImageSandboxRefusal('win32', image, never)).toBeNull();
    expect(APPIMAGE_SANDBOX_REFUSAL).toContain('Install the .deb package');
  });

  it('sees the switch from Chromium or from argv', () => {
    const none = (): boolean => false;
    expect(sandboxSwitchedOff(['/tmp/.mount/signals-and-sorcery', '--no-sandbox'], none)).toBe(true);
    expect(sandboxSwitchedOff(['x', '--no-sandbox=1'], none)).toBe(true);
    expect(sandboxSwitchedOff(['x'], name => name === 'no-sandbox')).toBe(true);
    expect(sandboxSwitchedOff(['x', '--no-sandboxed-thing', '--enable-sandbox'], none)).toBe(false);
  });

  it('says why on stderr, shows a dialog when there is a display, and exits 1', async () => {
    const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await refuseStart('why', { DISPLAY: ':0' }, 'linux');
    expect(err).toHaveBeenCalledWith('why');
    expect(showErrorBox).toHaveBeenCalledWith('Signals & Sorcery', 'why');
    expect(exit).toHaveBeenCalledWith(1);
    showErrorBox.mockClear();
    exit.mockClear();
    await refuseStart('headless', {}, 'linux');
    expect(showErrorBox).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(1);
    await refuseStart('on a Mac', {}, 'darwin');
    expect(showErrorBox).toHaveBeenCalledWith('Signals & Sorcery', 'on a Mac');
    err.mockRestore();
  });

  it('main-entry runs the guard before the smoke path and before ./index loads', () => {
    const source = fs.readFileSync(path.join(__dirname, '../main-entry.ts'), 'utf8');
    const guard = source.indexOf('appImageSandboxRefusal(process.platform');
    const refuse = source.indexOf('if (refusal) { await refuseStart(refusal); return; }');
    const smoke = source.indexOf('smokeRequested(process.env)', source.indexOf('async function enter'));
    const index = source.indexOf("import('./index')");
    expect(guard).toBeGreaterThan(0);
    expect(refuse).toBeGreaterThan(guard);
    expect(smoke).toBeGreaterThan(refuse);
    expect(index).toBeGreaterThan(refuse);
  });
});
