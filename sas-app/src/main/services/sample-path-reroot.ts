import * as fsSync from 'fs';
import * as path from 'path';
import { getConsistentUserDataPath } from '../../shared/paths';

/**
 * Cross-machine re-root fallback for sample paths. A `.sasproj` restored on a
 * different machine — or a `user-samples/` backup restored to a new userData
 * dir — carries absolute paths under the ORIGINAL machine's data dir. If
 * `samplePath` is missing but lives under a `user-samples/` or `sample-packs/`
 * marker, re-anchor the suffix onto THIS machine's data root and use that when
 * it exists. The single choke point for the drum-kit and sampler paths and for
 * the project converter; on no match it returns the original (the engine then degrades to silence).
 * `dataRoot`: the data folder to look in when it is not the running app's.
 */
export function reRootSamplePath(samplePath: string, dataRoot?: string): string {
  try {
    if (fsSync.existsSync(samplePath)) return samplePath;
  } catch {
    return samplePath;
  }
  // Stored paths are cross-machine data: a project written on Windows carries
  // backslash paths that must still re-root when restored on macOS (and vice
  // versa). Search a forward-slash copy unconditionally — not platform-gated —
  // and let path.join re-normalize the suffix for THIS machine.
  const searchPath = samplePath.replace(/\\/gu, '/');
  for (const marker of ['/user-samples/', '/sample-packs/']) {
    const idx = searchPath.indexOf(marker);
    if (idx === -1) continue;
    const candidate = path.join(
      dataRoot ?? getConsistentUserDataPath(),
      marker.replace(/\//gu, ''),
      searchPath.slice(idx + marker.length),
    );
    try {
      if (fsSync.existsSync(candidate)) return candidate;
    } catch {
      /* keep trying the next marker */
    }
  }
  return samplePath;
}
