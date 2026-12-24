/**
 * IPC handlers for the `sas` CLI installer (macOS and Windows).
 *
 * Surfaces the `cli-installer` service to the renderer:
 *   cli:getStatus   — read the current install state
 *   cli:install     — run the admin-elevated install
 *   cli:uninstall   — run the admin-elevated uninstall
 *
 * On Windows `install` and `uninstall` need no admin rights (cli-installer-windows.ts).
 * All handlers are safe to call on Linux — they
 * return `{ state: 'not-installed' }` / `{ ok: false, code:
 * 'unsupported-platform' }` gracefully.
 */

import { app, ipcMain } from 'electron';
import * as path from 'path';
import {
  getStatus,
  install,
  installUserLocal,
  uninstall,
  uninstallUserLocal,
  probeInstalledVersion,
  type CliInstallStatus,
  type InstallResult,
} from './services/cli-installer';
import { IDENTITY } from '../shared/app-identity';
import { windowsChange, windowsStatus } from './services/cli-installer-windows';

/**
 * Resolve the two paths baked into the wrapper at install time.
 *
 * `app.getPath('exe')` — the app's Electron binary. In dev this
 * points at node_modules/electron/.../Electron.app; in production
 * it points at `.../Signals & Sorcery.app/Contents/MacOS/...`.
 *
 * `cliEntry` — the CLI's compiled JS. In a packaged app it lives
 * inside the ASAR; in dev it resolves to the dist/cli path.
 */
function resolveInstallParams(): { appExe: string; cliEntry: string; version: string } {
  const appExe = app.getPath('exe');
  const cliEntry = app.isPackaged
    ? path.join(process.resourcesPath, 'app.asar', 'dist', 'cli', 'sas.js')
    : path.join(app.getAppPath(), 'dist', 'cli', 'sas.js');
  return { appExe, cliEntry, version: app.getVersion() };
}

const NOT_FROM_A_TEST: InstallResult = { ok: false, error: 'This is a test build. The sas command stays with your normal Studio.', code: 'unsupported-platform' };

export function registerCliInstallIpc(): void {
  ipcMain.handle('cli:getStatus', async (): Promise<CliInstallStatus> => {
    try {
      if (process.platform === 'win32') return await windowsStatus(resolveInstallParams());
      const status = await getStatus(app.getPath('exe'));
      // Enrich the `installed` variant with a real `--version` probe
      // so Prefs can show "installed (2.39.0)". Skipped if the probe
      // would be misleading (wrapper not on PATH for user-local).
      if (status.state === 'installed' && status.location === 'system') {
        const version = await probeInstalledVersion(status.installedAt);
        return { ...status, version };
      }
      return status;
    } catch (err) {
      console.error('[cli-installer] getStatus failed:', err);
      return { state: 'not-installed' };
    }
  });

  ipcMain.handle('cli:install', async (): Promise<InstallResult> => {
    if (IDENTITY.test) return NOT_FROM_A_TEST;
    if (process.platform === 'win32') return windowsChange('add', resolveInstallParams());
    if (process.platform !== 'darwin') {
      return { ok: false, error: 'CLI install is only supported on macOS and Windows.', code: 'unsupported-platform' };
    }
    const params = resolveInstallParams();
    return install(params);
  });

  ipcMain.handle('cli:installUserLocal', async (): Promise<InstallResult> => {
    if (IDENTITY.test) return NOT_FROM_A_TEST;
    if (process.platform !== 'darwin') {
      return { ok: false, error: 'User-local install is only supported on macOS today.', code: 'unsupported-platform' };
    }
    const params = resolveInstallParams();
    return installUserLocal(params);
  });

  ipcMain.handle('cli:uninstall', async (): Promise<InstallResult> => {
    if (IDENTITY.test) return NOT_FROM_A_TEST;
    if (process.platform === 'win32') return windowsChange('remove', resolveInstallParams());
    if (process.platform !== 'darwin') {
      return { ok: false, error: 'CLI uninstall is only supported on macOS and Windows.', code: 'unsupported-platform' };
    }
    return uninstall();
  });

  ipcMain.handle('cli:uninstallUserLocal', async (): Promise<InstallResult> => {
    if (IDENTITY.test) return NOT_FROM_A_TEST;
    if (process.platform !== 'darwin') {
      return { ok: false, error: 'User-local uninstall is only supported on macOS today.', code: 'unsupported-platform' };
    }
    return uninstallUserLocal();
  });
}
