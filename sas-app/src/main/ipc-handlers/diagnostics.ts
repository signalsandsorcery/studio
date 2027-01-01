/**
 * S-484 (ADR 0011, the app half): the IPC of Settings → Diagnostics (Off / Normal / Verbose) and "Save diagnostics
 * bundle…". r2 (legacy check SHOULD 2): {@link installDiagnosticsIpc} never throws and never awaits, so no
 * diagnostics failure can stop or delay the legacy engine's start; on a failure the engine runs without the
 * diagnostic log and the reason is logged.
 */

import { ipcMain } from 'electron';
import type { DiagnosticsService } from '../services/diagnostics/diagnostics-service';
import { isDiagMode } from '../services/diagnostics/diag-common';
import { SYSTEM_WORDS } from '../../shared/system-words';

export const DIAGNOSTICS_CHANNELS = ['diagnostics:get-state', 'diagnostics:set-mode', 'diagnostics:save-bundle'] as const;

export interface DiagnosticsIpcDeps {
  createService: () => DiagnosticsService;
  /** hands the service to the engine manager (core launches only use it) */
  setEngineDiagnostics: (s: DiagnosticsService | null) => void;
  /** the save dialog: the chosen path, or null when cancelled */
  pickSavePath: (defaultPath: string) => Promise<string | null>;
  reveal: (file: string) => void;
  /** what the logs scramble → the name to read there, for an "Include names and paths" bundle */
  names: () => Promise<Record<string, string>>;
  manifest: () => Record<string, unknown>;
}

/** Register the handlers; returns false (and logs) when anything failed. Never throws. */
export function installDiagnosticsIpc(deps: DiagnosticsIpcDeps): boolean {
  try {
    for (const channel of DIAGNOSTICS_CHANNELS) {
      try {
        ipcMain.removeHandler(channel);
      } catch {
        // not registered yet
      }
    }
    const service = deps.createService();
    ipcMain.handle('diagnostics:get-state', () => service.getState());
    ipcMain.handle('diagnostics:set-mode', async (_event, mode: unknown) => {
      if (!isDiagMode(mode)) return { ok: false, state: service.getState(), error: `unknown mode ${String(mode)}` };
      return service.setMode(mode);
    });
    ipcMain.handle('diagnostics:save-bundle', async (_event, opts: unknown) => {
      const includeNames = typeof opts === 'object' && opts !== null && (opts as { includeNames?: unknown }).includeNames === true;
      if (!service.hasLogs()) return { ok: false, error: `There are no sound engine logs on ${SYSTEM_WORDS.thisComputer} yet.` };
      const file = await deps.pickSavePath(service.defaultBundlePath());
      if (!file) return { ok: false, cancelled: true };
      try {
        const names = includeNames ? await deps.names().catch(() => ({})) : {};
        const r = await service.saveBundle(file, includeNames, { manifest: deps.manifest(), names });
        deps.reveal(r.path);
        return { ok: true, path: r.path, fileCount: r.files.length, omitted: r.omitted.length };
      } catch (err: unknown) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    });
    deps.setEngineDiagnostics(service);
    return true;
  } catch (err: unknown) {
    console.warn(`[Diagnostics] Settings → Diagnostics is unavailable this session: ${err instanceof Error ? err.message : String(err)}`);
    try {
      deps.setEngineDiagnostics(null);
    } catch {
      // nothing more to undo
    }
    return false;
  }
}
