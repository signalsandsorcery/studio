/**
 * IPC handlers for the read-only "File Locations" surface in Settings.
 *
 * Surfaces — and lets the user open in Finder — every on-disk location the app
 * uses: the Ableton export handoff + extension install dir, downloaded sample
 * packs (drums / instruments / loops), the user's own samples, the SurgeXT
 * preset map, and app data / logs / render cache. Nothing here is editable; it's
 * purely "where does my stuff live, and open that folder".
 *
 *   app:getPaths         → grouped list of { label, path, exists }
 *   app:revealPath(p)    → open p (or its nearest existing ancestor) in Finder
 *   ableton:clearExports → delete the staged Ableton export bundles
 *
 * The path-assembly + clear logic live in `app-paths-core.ts` (pure, unit-tested).
 */

import { ipcMain, shell } from 'electron';
import * as path from 'path';
import * as fs from 'fs';

import {
  getConsistentUserDataPath,
  getLogsPath,
  getSamplePacksDir,
  getUserDataSubpath,
} from '../../shared/paths';
import { presetBaseDir } from '../../music-engine/constants/preset-categories';
import { ABLETON_EXPORT_ROOT } from './ableton-export';
import { getAbletonExtensionInstallDir } from '../services/ableton-extension-installer';
import {
  collectAppPaths,
  clearAbletonExports,
  type CollectPathsDeps,
} from './app-paths-core';
import type {
  AppPathGroup,
  ClearExportsResult,
  RevealPathResult,
} from '../../shared/types/app-paths.types';
import { userIntentHandler } from '../services/user-intent';

/** Build the dependency bundle from the real environment. */
function realCollectDeps(): CollectPathsDeps {
  return {
    userDataDir: getConsistentUserDataPath(),
    samplePacksDir: getSamplePacksDir(),
    surgePresetDir: presetBaseDir(),
    abletonExportRoot: ABLETON_EXPORT_ROOT,
    abletonExtensionDir: getAbletonExtensionInstallDir(),
    // Same dir as logger.getLogsDirectory() (shared/paths `getLogsPath`), computed directly
    // rather than imported — `../logger` instantiates electron-store at module
    // load, which throws under Jest (no Electron `app`) and would break every
    // suite that transitively imports ipc.ts.
    logsDir: getLogsPath(),
    layerStemsDir: getUserDataSubpath('layer-stems'),
    exists: (p: string) => {
      try {
        return fs.existsSync(p);
      } catch {
        return false;
      }
    },
  };
}

/** The longest path that Explorer shows. */
const WINDOWS_LONGEST_SHOWN = 259;

/**
 * Reveal a path in the OS file manager. If the exact path doesn't exist yet
 * (many of ours are created lazily), open the nearest existing ancestor so the
 * "Open" button never dead-ends.
 */
export async function revealPath(targetPath: string, platform: string = process.platform): Promise<RevealPathResult> {
  try {
    let p = targetPath;
    while (p && p !== path.dirname(p) && !fs.existsSync(p)) {
      p = path.dirname(p);
    }
    if (!p || !fs.existsSync(p)) {
      return { success: false, error: 'That location does not exist yet.' };
    }
    // Explorer opens nothing past Windows' old limit, and the call still says that it did.
    if (platform === 'win32' && p.length > WINDOWS_LONGEST_SHOWN) {
      return { success: false, error: `Windows cannot show this folder, because its path is longer than ${WINDOWS_LONGEST_SHOWN} characters.` };
    }
    const stat = fs.statSync(p);
    if (stat.isDirectory()) {
      const err = await shell.openPath(p);
      return err ? { success: false, error: err } : { success: true };
    }
    shell.showItemInFolder(p);
    return { success: true };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function registerAppPathsHandlers(): void {
  ipcMain.handle('app:getPaths', async (): Promise<AppPathGroup[]> => {
    return collectAppPaths(realCollectDeps());
  });

  ipcMain.handle('app:revealPath', async (_evt, targetPath: string): Promise<RevealPathResult> => {
    if (typeof targetPath !== 'string' || !targetPath) {
      return { success: false, error: 'No path provided.' };
    }
    return revealPath(targetPath);
  });

  ipcMain.handle('ableton:clearExports', userIntentHandler('ableton:clearExports', async (): Promise<ClearExportsResult> => {
    return clearAbletonExports(ABLETON_EXPORT_ROOT, fs);
  }));
}
