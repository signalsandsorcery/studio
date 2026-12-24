/**
 * E12 (Steve, 2026-12-04: "Refuse, point to .deb"): an AppImage copy never runs with Chromium's sandbox off.
 *
 * Where unprivileged user namespaces are restricted (Ubuntu 24.04 and later, by default), an AppImage cannot use the
 * sandbox: unlike the .deb it cannot install the AppArmor profile that allows them, and its files cannot carry the
 * setuid helper. electron-builder's AppImage launcher then adds `--no-sandbox` on its own. This guard runs first in
 * the main process, before any window, network or storage, and refuses to start such a copy: it says why and points
 * to the .deb, which keeps the sandbox on every supported system.
 */
import { app, dialog } from 'electron';
import { serverModeRequested } from './server-mode';

export const APPIMAGE_SANDBOX_REFUSAL =
  'Signals & Sorcery cannot start from this AppImage on this system: the system blocks the sandbox that keeps the ' +
  "app's web content isolated (unprivileged user namespaces are restricted, as on Ubuntu 24.04 and later). " +
  'Install the .deb package from https://signalsandsorcery.com/getting-started/ instead: it sets the sandbox up for you.';

/**
 * The refusal message when this is an AppImage copy running with the sandbox off; otherwise null. `noSandbox` is
 * asked only for an AppImage copy on Linux, so nothing else reads Chromium's switches here.
 */
export function appImageSandboxRefusal(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, noSandbox: () => boolean): string | null {
  if (platform !== 'linux') return null;
  if (typeof env.APPIMAGE !== 'string' || env.APPIMAGE.length === 0) return null;
  return noSandbox() ? APPIMAGE_SANDBOX_REFUSAL : null;
}

/** Whether Chromium's sandbox was switched off for this process (the switch, in either spelling Chromium accepts). */
export function sandboxSwitchedOff(argv: readonly string[], hasSwitch: (name: string) => boolean): boolean {
  return hasSwitch('no-sandbox') || argv.some(a => a === '--no-sandbox' || a.startsWith('--no-sandbox='));
}

/** Say why on stderr and, with a display (macOS and Windows always have one) and a window asked for, in a dialog; then exit non-zero. */
export async function refuseStart(message: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Promise<void> {
  console.error(message);
  if (!serverModeRequested(process.argv, env) && (platform !== 'linux' || env.DISPLAY || env.WAYLAND_DISPLAY)) {
    await app.whenReady();
    dialog.showErrorBox('Signals & Sorcery', message);
  }
  app.exit(1);
}
