/**
 * S-639 B3: the .fxp read of `applySurgeFxpPreset`, shared by the legacy-engine host (plugin-host-mixins/instrument.ts)
 * and a core project's host (core-plugin-hosting.ts), so both find, parse and wrap a preset byte-identically.
 */

import { PluginError } from '../../shared/types/plugin-sdk.types';

/**
 * The .fxp found (absolute, or under this machine's Surge library roots) and its chunk wrapped as the legacy engine
 * <PLUGIN> state `setPluginState` takes (the bundled presets' shape, which the core's plugin.setState reads too).
 */
export async function readSurgeFxpState(fxpPath: string): Promise<{ stateB64: string; resolvedPath: string }> {
  const fs = await import('fs');
  const path = await import('path');
  const { parseFxp, encodePluginStateB64 } = await import('./surge-state-wrapper');

  // A RELATIVE path is resolved against this machine's Surge content roots
  // (factory + third-party, per platform). That is what lets a plugin ship
  // a bundled artifact referencing library patches — an absolute path baked
  // on the authoring machine would not exist on anyone else's.
  const candidates: string[] = [];
  if (path.isAbsolute(fxpPath)) {
    candidates.push(fxpPath);
  } else {
    const { defaultSurgeLibraryDirs } = await import('./patch-index-service');
    for (const dir of defaultSurgeLibraryDirs()) {
      candidates.push(path.join(dir, fxpPath));
    }
  }

  let raw: Buffer | null = null;
  let resolvedPath = fxpPath;
  for (const candidate of candidates) {
    try {
      raw = fs.readFileSync(candidate);
      resolvedPath = candidate;
      break;
    } catch {
      /* try the next root */
    }
  }
  if (!raw) {
    throw new PluginError(
      'FILE_NOT_FOUND',
      `Preset not found: ${fxpPath}` +
        (path.isAbsolute(fxpPath)
          ? ''
          : ` (searched ${candidates.length} Surge library root(s))`)
    );
  }
  let chunk: Buffer;
  try {
    chunk = parseFxp(raw).chunk;
  } catch (err) {
    throw new PluginError(
      'INVALID_FORMAT',
      `Not a Surge .fxp file: ${resolvedPath} (${err instanceof Error ? err.message : 'parse failed'})`
    );
  }
  const stateB64 = encodePluginStateB64(chunk);
  return { stateB64, resolvedPath };
}
