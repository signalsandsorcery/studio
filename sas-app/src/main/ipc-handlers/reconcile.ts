/**
 * IPC handlers for track reconciliation (engine ↔ DB sync recovery).
 *
 * Backs the Settings → Troubleshooting panel:
 *   - reconcile:scan          — read-only diagnostic snapshot.
 *   - reconcile:surface       — manually surface one ghost into the UI.
 *   - reconcile:get-auto-heal — current auto-recover toggle state.
 *   - reconcile:set-auto-heal — persist + apply the toggle.
 *
 * Also owns the AUTO-HEAL lifecycle: the driver starts on project bind, ages
 * accrue across the existing scan cadence, and a stably-orphaned ghost is
 * surfaced automatically (past the grace window) — see
 * track-reconciliation-service.ts. When a tick heals ≥1 ghost it pushes a
 * `reconcile:auto-healed` toast event AND the standard `mutations:tool-executed`
 * broadcast so LoopWorkstation reloads its track list.
 */

import { ipcMain, type BrowserWindow } from 'electron';
import { store } from '../config-store';
import { showToast } from '../toast-helper';
import { projectBindingService } from '../../music-engine/services/project-binding-service';
import {
  scanTrackSync,
  surfaceGhostTrack,
  startAutoHeal,
  stopAutoHeal,
  resetOrphanAges,
  setAutoHealEnabled,
  isAutoHealEnabled,
  setAutoHealedListener,
  setRowsOrphanedListener,
  runAutoHealTick,
} from '../services/track-reconciliation-service';
import { userIntentHandler } from '../services/user-intent';
import { isCoreProjectOpen } from '../services/core-project-state';

/**
 * P4a (S-871): on a project made with the new engine the binding is released, so a scan would find nothing and the
 * Troubleshooting panel would read "all healthy". A ghost is drift between the music DB and the engine; the new
 * engine's document is the only truth, so the check does not apply there and says so.
 */
export const RECONCILE_NOT_APPLICABLE =
  'Not applicable on the new engine: projects made with the new engine keep one copy of the truth, so tracks cannot get out of sync.';

const AUTO_HEAL_SETTING_KEY = 'autoRecoverTracks';

export function registerReconcileHandlers(mainWindow: BrowserWindow): void {
  // Initialise the toggle from the persisted setting (default ON).
  const persisted = store.get(AUTO_HEAL_SETTING_KEY);
  setAutoHealEnabled(persisted !== false);

  // When a tick heals ghosts: toast the user + trigger the standard UI reload.
  setAutoHealedListener((healed) => {
    if (mainWindow.isDestroyed()) return;
    const names = healed.map((g) => g.name).join(', ');
    showToast({
      type: 'success',
      title: `Recovered ${healed.length} out-of-sync track${healed.length === 1 ? '' : 's'}`,
      message:
        `${names} ${healed.length === 1 ? 'was' : 'were'} playing but not shown — ` +
        `now muted and visible in their scene. Unmute to keep, or delete.`,
      duration: 8000,
    });
    mainWindow.webContents.send('reconcile:auto-healed', {
      count: healed.length,
      tracks: healed.map((g) => ({
        engineId: g.engineId,
        name: g.name,
        sceneName: g.sceneName,
      })),
    });
    // Reuse the AI-mutation reactivity path so the renderer reloads tracks.
    mainWindow.webContents.send('mutations:tool-executed', {
      action: 'reconcile_auto_heal',
      result: { healed: healed.length },
      timestamp: Date.now(),
    });
  });

  // When a tick reclassifies zombie rows ('bound' but no engine track, stable
  // past the grace gate): tell the user what disappeared and why, then the
  // same reload path so the workstation drops them. Never a deletion — the
  // rows stay in the DB and in the Troubleshooting scan.
  setRowsOrphanedListener((rows) => {
    if (mainWindow.isDestroyed()) return;
    const names = rows.map((r) => r.displayName).join(', ');
    showToast({
      type: 'info',
      title: `Hid ${rows.length} track${rows.length === 1 ? '' : 's'} with no sound source`,
      message:
        `${names} had no audio-engine track, so ${rows.length === 1 ? 'it' : 'they'} could not play, ` +
        `freeze or sync. Settings → Troubleshooting → Scan still lists ${rows.length === 1 ? 'it' : 'them'}.`,
      duration: 8000,
    });
    mainWindow.webContents.send('mutations:tool-executed', {
      action: 'reconcile_orphan_engineless',
      result: { orphaned: rows.length },
    });
  });

  // Lifecycle: (re)start the driver on bind, reset accrued ages on switch so a
  // ghost's age never carries across projects. Guarded on `.on` because some
  // IPC tests mock projectBindingService without the EventEmitter surface —
  // in production it's always a real EventEmitter.
  if (typeof projectBindingService.on === 'function') {
    projectBindingService.on('bound', () => {
      resetOrphanAges();
      if (isAutoHealEnabled()) {
        startAutoHeal();
        // Kick a tick NOW rather than waiting for the first interval: project
        // load is the ghost-resurrection moment (an unsaved engine repair
        // reverts on reload), so start aging ghosts immediately — the
        // stability gate still applies, this just starts its clock at t=0.
        void runAutoHealTick();
      }
    });
    projectBindingService.on('project-switched', () => {
      resetOrphanAges();
    });
    // If a project is already bound when handlers register, start now.
    if (isAutoHealEnabled() && projectBindingService.getCurrentProject()) {
      startAutoHeal();
    }
  }

  ipcMain.handle('reconcile:scan', async () => {
    if (isCoreProjectOpen()) return { success: false, notApplicable: true, error: RECONCILE_NOT_APPLICABLE };
    try {
      const report = await scanTrackSync();
      return { success: true, report };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('reconcile:surface', userIntentHandler('reconcile:surface', async (_evt, args: { engineId: string }) => {
    if (isCoreProjectOpen()) return { success: false, notApplicable: true, error: RECONCILE_NOT_APPLICABLE };
    const project = projectBindingService.getCurrentProject();
    if (!project?.id) return { success: false, error: 'no_project' };
    try {
      const result = await surfaceGhostTrack(project.id, args.engineId);
      if (result.surfaced && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('mutations:tool-executed', {
          action: 'reconcile_surface',
          result: { trackId: result.trackId },
          timestamp: Date.now(),
        });
      }
      return { success: result.surfaced, ...result };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }));

  ipcMain.handle('reconcile:get-auto-heal', async () => {
    return { enabled: isAutoHealEnabled() };
  });

  ipcMain.handle('reconcile:set-auto-heal', async (_evt, enabled: boolean) => {
    store.set(AUTO_HEAL_SETTING_KEY, enabled);
    setAutoHealEnabled(enabled);
    if (enabled) {
      startAutoHeal();
    } else {
      stopAutoHeal();
    }
    return { success: true, enabled };
  });
}
