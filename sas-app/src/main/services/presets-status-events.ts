/**
 * S-702: tell the renderer when the legacy-engine preset install has finished.
 *
 * The startup install runs AFTER createWindow (the pilot saw it finish 1.6-2.0 s after the window), while
 * ConnectionContext read `setup:check-presets` once on mount. On a fresh install that read saw "not installed",
 * nothing read it again, `isAllSystemsConnected` stayed false and every scene switch was refused until restart.
 * The renderer now re-reads the status when this event arrives.
 *
 * Fired whether the install succeeded, was a no-op or failed: the event carries no status, it only says "read
 * `setup:check-presets` again".
 */
import { BrowserWindow } from 'electron';
import { EnginePresetInstallerService, type PresetInstallationOutcome } from './engine-preset-installer';

/** Main -> renderer: the preset install attempt finished; re-read `setup:check-presets`. No payload. */
export const PRESETS_STATUS_CHANGED_CHANNEL = 'setup:presets-status-changed';

/** Send PRESETS_STATUS_CHANGED_CHANNEL to every live window. Never throws. */
export function notifyPresetsStatusChanged(): void {
  try {
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed() || win.webContents.isDestroyed()) continue;
      win.webContents.send(PRESETS_STATUS_CHANGED_CHANNEL);
    }
  } catch (error) {
    console.warn('[PresetsStatusEvents] notify failed (non-fatal):', error);
  }
}

/**
 * Run the preset install, then notify the renderer whatever the outcome.
 * Errors are rethrown unchanged so callers keep their own logging and analytics.
 */
export async function installPresetsAndNotify(): Promise<PresetInstallationOutcome> {
  try {
    return await EnginePresetInstallerService.installPresets();
  } finally {
    notifyPresetsStatusChanged();
  }
}
