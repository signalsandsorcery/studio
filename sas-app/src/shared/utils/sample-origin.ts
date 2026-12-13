/**
 * Where a library sample was ingested FROM decides its origin (S-015 / D-011,
 * SDK 3.18.0 `PluginSampleInfo.origin`): 'pack' when the source lies in a
 * location only the app's pack installers ingest from, else 'import'.
 *
 * One rule for both ends — Migration 085 backfills old rows with it, and
 * `SampleIngestionService` stamps new rows with it — so a pack installed
 * yesterday and a pack installed tomorrow classify the same way. The signal
 * is the app-chosen SOURCE LOCATION, never a file's name:
 *   - `<userData>/sample-packs/` — PackDownloadService stages the
 *     library-consumed loops pack here, then imports it;
 *   - `/Volumes/SAS Sample Library/` — where the legacy factory-library DMG
 *     mounts (SamplePackDownloadService, macOS);
 *   - `<tmp>/sas-sample-pack-*` — the legacy ZIP twin's extraction dir
 *     (SamplePackDownloadService, Windows; our mkdtemp prefix).
 */
import * as os from 'os';
import * as path from 'path';

import { getSamplePacksDir } from '../paths';

export type SampleOriginValue = 'import' | 'pack';

/** Where the legacy factory-library DMG mounts (hdiutil attach, macOS). */
export const LEGACY_PACK_VOLUME = '/Volumes/SAS Sample Library';

/** The mkdtemp prefix the legacy ZIP twin extracts into (Windows). */
export const LEGACY_PACK_TMP_PREFIX = 'sas-sample-pack-';

export interface PackSourceRoots {
  /** Directories whose contents only pack installs ingest. */
  dirs: string[];
  /** Path prefixes (not directories) of pack extraction dirs. */
  tmpPrefixes: string[];
}

/** Separators + case normalised, so one test serves both OSes' stored paths. */
function norm(p: string): string {
  return p.replace(/\\/g, '/').toLowerCase();
}

/** One root, or none when it can't be resolved — classification must never throw. */
function resolvedRoot(resolve: () => string): string[] {
  try {
    const root = resolve();
    return typeof root === 'string' && root.length > 0 ? [root] : [];
  } catch {
    return [];
  }
}

/** The pack-owned ingestion locations on this machine. */
export function packSourceRoots(): PackSourceRoots {
  return {
    dirs: [...resolvedRoot(() => getSamplePacksDir()), LEGACY_PACK_VOLUME],
    tmpPrefixes: resolvedRoot(() => path.join(os.tmpdir(), LEGACY_PACK_TMP_PREFIX)),
  };
}

/** True when `sourcePath` lies in a pack-owned ingestion location. */
export function isPackSourcePath(sourcePath: string, roots: PackSourceRoots = packSourceRoots()): boolean {
  const f = norm(sourcePath);
  return (
    roots.dirs.some((dir: string): boolean => f.startsWith(`${norm(dir).replace(/\/+$/, '')}/`)) ||
    roots.tmpPrefixes.some((prefix: string): boolean => f.startsWith(norm(prefix)))
  );
}

/** The origin a sample ingested from `sourcePath` gets. */
export function sampleOriginForSource(
  sourcePath: string,
  roots: PackSourceRoots = packSourceRoots()
): SampleOriginValue {
  return isPackSourcePath(sourcePath, roots) ? 'pack' : 'import';
}
