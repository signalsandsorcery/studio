/**
 * What an installed plugin may read through its host (readTextFile, listAudioFiles, scanInstrumentLibrary): the sample
 * packs, its own data folder, and what the user picked for it in an open dialog since the app started. The built-in panels
 * are the app's own code and read any path. This keeps a plugin to what the SDK says; it does not hold a hostile one, whose
 * main file runs with the app's rights.
 */
import * as fs from 'fs/promises';
import * as path from 'path';
import { PluginError } from '../../shared/types/plugin-sdk.types';

/** The largest text file a plugin gets. A pack's largest manifest is far below it. */
export const TEXT_FILE_LIMIT = 16 * 1024 * 1024;

const inside = (folder: string, file: string): boolean => {
  const rest = path.relative(folder, file);
  return rest === '' || (rest !== '..' && !rest.startsWith(`..${path.sep}`) && !path.isAbsolute(rest));
};

async function packFolders(): Promise<string[]> {
  const { PackDownloadService } = await import('./pack-download-service');
  const { UserSampleLibraryService } = await import('./user-sample-library-service');
  const own = await Promise.all((['drums', 'instruments'] as const).map((kind) => UserSampleLibraryService.getPackRoots(kind)));
  return [...PackDownloadService.getAvailablePacks().map(({ packId }) => PackDownloadService.getSampleRoot(packId) ?? ''), ...own.flat()].filter(Boolean);
}

/** Refuses a path that this plugin may not read. Links are followed first, on both sides. A path that is not there passes: the read finds nothing. */
export async function assertPluginMayRead(pluginId: string, asked: string, own: readonly string[]): Promise<void> {
  const { PluginRegistry } = await import('./plugin-registry');
  if (PluginRegistry.getInstance().get(pluginId)?.manifest.builtIn === true) return;
  const real = await fs.realpath(asked).catch(() => null);
  if (real === null) return;
  for (const folder of [...own, ...(await packFolders())]) {
    const at = await fs.realpath(folder).catch(() => null);
    if (at !== null && inside(at, real)) return;
  }
  throw new PluginError('VALIDATION_ERROR', `Path not allowed: ${asked}. A plugin reads the sample packs, its own data folder, and what the user picked in its open dialog.`);
}

/** The text of a file; null where there is none, or it can't be read. */
export async function readTextUpTo(file: string, limit = TEXT_FILE_LIMIT): Promise<string | null> {
  const found = await fs.stat(file).catch(() => null);
  if (!found?.isFile()) return null;
  if (found.size > limit) throw new PluginError('VALIDATION_ERROR', `The file is too large to read as text: ${Math.ceil(found.size / 1024 / 1024)} MB, and ${limit / 1024 / 1024} MB is the most.`);
  return fs.readFile(file, 'utf8').catch(() => null);
}
