/**
 * Unit tests for the pure "File Locations" logic (app-paths-core).
 *
 * Covers the grouped-path assembly (labels, grouping, existence flags, the
 * ~-expansion that feeds the SurgeXT row) and the clear-exports sweep over an
 * injected fs. No Electron, no real filesystem.
 */

import * as path from 'path';

import {
  collectAppPaths,
  clearAbletonExports,
  expandTilde,
  type CollectPathsDeps,
  type ClearExportsFs,
} from '../app-paths-core';

const HOME = '/Users/test';

function makeDeps(overrides?: Partial<CollectPathsDeps>): CollectPathsDeps {
  return {
    userDataDir: `${HOME}/Library/Application Support/signals-and-sorcery`,
    samplePacksDir: `${HOME}/Library/Application Support/signals-and-sorcery/sample-packs`,
    surgePresetDir: `${HOME}/.config/signals-and-sorcery/presets/SAS_Preset_Map/Synths/SurgeXT-v1_3_4`,
    abletonExportRoot: `${HOME}/Library/Application Support/Ableton/Extensions Data/signals--sorcery.sas-ableton-extension`,
    abletonExtensionDir: `${HOME}/Library/Application Support/Ableton/Extensions/signals--sorcery.sas-ableton-extension`,
    logsDir: `${HOME}/Library/Application Support/signals-and-sorcery/logs`,
    layerStemsDir: `${HOME}/Library/Application Support/signals-and-sorcery/layer-stems`,
    exists: () => true,
    ...overrides,
  };
}

describe('expandTilde', () => {
  it('expands a bare ~', () => {
    expect(expandTilde('~', HOME)).toBe(HOME);
  });

  it('expands a leading ~/', () => {
    // Built with path.join because the production helper joins with the
    // platform separator (backslashes on win32).
    expect(expandTilde('~/Library/foo', HOME)).toBe(path.join(HOME, 'Library/foo'));
  });

  it('leaves absolute paths untouched', () => {
    expect(expandTilde('/var/log', HOME)).toBe('/var/log');
  });

  it('does not expand a mid-string tilde', () => {
    expect(expandTilde('/a/~b', HOME)).toBe('/a/~b');
  });
});

describe('collectAppPaths', () => {
  it('returns the four logical groups in order', () => {
    const groups = collectAppPaths(makeDeps());
    expect(groups.map((g) => g.group)).toEqual(['Ableton', 'Samples & Loops', 'Synth', 'App Data']);
  });

  it('exposes both Ableton paths (export root + extension install dir)', () => {
    const ableton = collectAppPaths(makeDeps()).find((g) => g.group === 'Ableton')!;
    const labels = ableton.entries.map((e) => e.label);
    expect(labels).toEqual(['Export Folder', 'Extension Install Folder']);
    expect(ableton.entries[0].path).toContain('Extensions Data');
    expect(ableton.entries[1].path).toContain('/Extensions/');
  });

  it('derives drum/instrument/loop roots under the sample-packs dir', () => {
    const deps = makeDeps();
    const samples = collectAppPaths(deps).find((g) => g.group === 'Samples & Loops')!;
    const byLabel = Object.fromEntries(samples.entries.map((e) => [e.label, e.path]));
    expect(byLabel['Drum Samples']).toBe(path.join(deps.samplePacksDir, 'drums'));
    expect(byLabel['Instrument Samples']).toBe(path.join(deps.samplePacksDir, 'instruments'));
    expect(byLabel['Loop Library']).toBe(path.join(deps.samplePacksDir, 'loops'));
    // The user's own samples live under userData, NOT the pack root.
    expect(byLabel['Your Samples']).toBe(path.join(deps.userDataDir, 'samples'));
  });

  it('surfaces the SurgeXT preset path under Synth', () => {
    const synth = collectAppPaths(makeDeps()).find((g) => g.group === 'Synth')!;
    expect(synth.entries).toHaveLength(1);
    expect(synth.entries[0].label).toBe('SurgeXT Presets');
    expect(synth.entries[0].path).toContain('SurgeXT-v1_3_4');
  });

  it('reflects per-path existence from the injected probe', () => {
    const present = new Set([`${HOME}/Library/Application Support/signals-and-sorcery/logs`]);
    const groups = collectAppPaths(makeDeps({ exists: (p) => present.has(p) }));
    const allEntries = groups.flatMap((g) => g.entries);
    const logs = allEntries.find((e) => e.label === 'Logs')!;
    const drums = allEntries.find((e) => e.label === 'Drum Samples')!;
    expect(logs.exists).toBe(true);
    expect(drums.exists).toBe(false);
  });

  it('gives every entry a non-empty description', () => {
    const groups = collectAppPaths(makeDeps());
    for (const entry of groups.flatMap((g) => g.entries)) {
      expect(typeof entry.description).toBe('string');
      expect(entry.description!.length).toBeGreaterThan(0);
    }
  });
});

describe('clearAbletonExports', () => {
  function makeFs(children: string[], existing = true): { fs: ClearExportsFs; removed: string[] } {
    const removed: string[] = [];
    const fs: ClearExportsFs = {
      existsSync: () => existing,
      readdirSync: () => children.map((name) => ({ name })),
      rmSync: (p) => {
        removed.push(p);
      },
    };
    return { fs, removed };
  }

  it('removes every child bundle and reports the count', () => {
    const { fs, removed } = makeFs(['Set A (Ableton)', 'Set B (Ableton)']);
    const result = clearAbletonExports('/root', fs);
    expect(result).toEqual({ success: true, removed: 2 });
    expect(removed).toEqual([
      path.join('/root', 'Set A (Ableton)'),
      path.join('/root', 'Set B (Ableton)'),
    ]);
  });

  it('is a no-op when the export root does not exist', () => {
    const { fs, removed } = makeFs([], /* existing */ false);
    const result = clearAbletonExports('/root', fs);
    expect(result).toEqual({ success: true, removed: 0 });
    expect(removed).toEqual([]);
  });

  it('returns removed: 0 for an empty export root', () => {
    const { fs } = makeFs([]);
    expect(clearAbletonExports('/root', fs)).toEqual({ success: true, removed: 0 });
  });

  it('reports failure instead of throwing when fs blows up', () => {
    const fs: ClearExportsFs = {
      existsSync: () => true,
      readdirSync: () => {
        throw new Error('EACCES');
      },
      rmSync: () => {},
    };
    const result = clearAbletonExports('/root', fs);
    expect(result.success).toBe(false);
    expect(result.removed).toBe(0);
    expect(result.error).toContain('EACCES');
  });
});
