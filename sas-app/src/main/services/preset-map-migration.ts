/**
 * #591: a one-time copy of an existing preset map from where earlier versions kept it (inside the REAPER DAW's
 * FXChains folder) into userData, where S&S's own data lives. Copy only: the source folder is another app's, and is
 * never modified or deleted. Atomic: the copy is made under a temporary name and renamed into place, so a reader sees
 * either no map or a whole one. Runs only when userData has no map yet; a later run finds it and does nothing.
 */
import * as fs from 'fs';
import { retryOnBusy } from '../../shared/retry-fs';
import * as path from 'path';
import { legacyReaperPresetMapDir, presetMapDir } from '../../shared/paths';

export type PresetMapMigration = 'present' | 'none' | 'copied' | 'failed';

export interface PresetMapMigrationDeps {
  legacyDir?: string;
  targetDir?: string;
}

export async function migrateLegacyPresetMapOnce(deps: PresetMapMigrationDeps = {}): Promise<PresetMapMigration> {
  const legacyDir = deps.legacyDir ?? legacyReaperPresetMapDir();
  const targetDir = deps.targetDir ?? presetMapDir();
  if (fs.existsSync(targetDir)) return 'present';
  if (!fs.existsSync(legacyDir) || !fs.statSync(legacyDir).isDirectory()) return 'none';
  const tmp = `${targetDir}.copying-${process.pid}`;
  try {
    await fs.promises.mkdir(path.dirname(targetDir), { recursive: true });
    await fs.promises.rm(tmp, { recursive: true, force: true });
    await fs.promises.cp(legacyDir, tmp, { recursive: true, errorOnExist: false, force: false });
    await retryOnBusy(() => fs.promises.rename(tmp, targetDir));
    console.log(`[PresetMap] Copied the preset map from ${legacyDir} into ${targetDir} (the source is left as it is)`);
    return 'copied';
  } catch (err: unknown) {
    await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    console.warn(`[PresetMap] Could not copy the preset map from ${legacyDir}: ${err instanceof Error ? err.message : String(err)}`);
    return 'failed';
  }
}
