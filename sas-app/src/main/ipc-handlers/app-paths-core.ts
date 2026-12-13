/**
 * Pure logic for the read-only "File Locations" surface in Settings.
 *
 * Kept free of Electron / logger / filesystem-at-load imports so it's unit
 * testable in isolation (mirrors the `loop-bars-sync` split). `app-paths.ts`
 * wires these to the real environment and registers the IPC handlers.
 */

import * as path from 'path';

import type { AppPathGroup, ClearExportsResult } from '../../shared/types/app-paths.types';

/** Expand a leading `~` (either separator) to the home directory. */
export function expandTilde(p: string, homeDir: string): string {
  if (p === '~') return homeDir;
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(homeDir, p.slice(2));
  return p;
}

export interface CollectPathsDeps {
  userDataDir: string;
  samplePacksDir: string;
  surgePresetDir: string;
  abletonExportRoot: string;
  abletonExtensionDir: string;
  logsDir: string;
  layerStemsDir: string;
  exists: (p: string) => boolean;
}

/**
 * Pure assembly of the grouped path list. Every value is passed in so this can
 * be tested without touching the real filesystem or Electron.
 */
export function collectAppPaths(deps: CollectPathsDeps): AppPathGroup[] {
  const e = (label: string, p: string, description?: string) => ({
    label,
    path: p,
    exists: deps.exists(p),
    description,
  });

  return [
    {
      group: 'Ableton',
      entries: [
        e(
          'Export Folder',
          deps.abletonExportRoot,
          'Scene bundles are staged here for Ableton Live to import.',
        ),
        e(
          'Extension Install Folder',
          deps.abletonExtensionDir,
          "Live's “Import S&S scene” extension is installed here.",
        ),
      ],
    },
    {
      group: 'Samples & Loops',
      entries: [
        e('Drum Samples', path.join(deps.samplePacksDir, 'drums'), 'Downloaded drum sample library.'),
        e(
          'Instrument Samples',
          path.join(deps.samplePacksDir, 'instruments'),
          'Downloaded instrument sample library.',
        ),
        e('Loop Library', path.join(deps.samplePacksDir, 'loops'), 'Downloaded loop & sample library.'),
        e(
          'Your Samples',
          path.join(deps.userDataDir, 'samples'),
          'Samples you import or generate are stored here.',
        ),
      ],
    },
    {
      group: 'Synth',
      entries: [
        e(
          'SurgeXT Presets',
          deps.surgePresetDir,
          'Preset map used by the SurgeXT synth engine.',
        ),
      ],
    },
    {
      group: 'App Data',
      entries: [
        e('App Data Folder', deps.userDataDir, 'Projects database, settings, and caches.'),
        e('Logs', deps.logsDir, 'Application log files for troubleshooting.'),
        e(
          'Render Cache',
          deps.layerStemsDir,
          'Cached rendered stems for transitions and exports.',
        ),
      ],
    },
  ];
}

/** Minimal fs surface needed to clear exports (injectable for tests). */
export interface ClearExportsFs {
  existsSync: (p: string) => boolean;
  readdirSync: (p: string, opts: { withFileTypes: true }) => Array<{ name: string }>;
  rmSync: (p: string, opts: { recursive: boolean; force: boolean }) => void;
}

/**
 * Delete the staged Ableton export bundles (the per-scene/project folders under
 * the export root). Keeps the root dir itself. Pure over an injected fs so it's
 * testable. Never throws — returns a summary.
 */
export function clearAbletonExports(root: string, fsImpl: ClearExportsFs): ClearExportsResult {
  try {
    if (!fsImpl.existsSync(root)) return { success: true, removed: 0 };
    const children = fsImpl.readdirSync(root, { withFileTypes: true });
    let removed = 0;
    for (const child of children) {
      fsImpl.rmSync(path.join(root, child.name), { recursive: true, force: true });
      removed += 1;
    }
    return { success: true, removed };
  } catch (err) {
    return { success: false, removed: 0, error: err instanceof Error ? err.message : String(err) };
  }
}
