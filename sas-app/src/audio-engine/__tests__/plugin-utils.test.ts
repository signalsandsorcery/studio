/**
 * Tests for plugin-utils — and specifically the instrument-resolution helpers
 * that fix the "preset history does nothing for third-party plugins" bug
 * (2026-06-13). Before this, the synth panel + apply paths hardcoded
 * 'Surge XT'; a u-he Diva track has no Surge plugin, so capture AND apply
 * silently no-op'd (and the IPC path loaded a SECOND Surge XT onto the track).
 */

import {
  isUtilityPlugin,
  findInstrumentPlugin,
  findPluginByName,
  getInstrumentPluginIndexSafe,
} from '../plugin-utils';
import type { PluginInfo, BridgeResult } from '../bridge-interface';

const p = (name: string): PluginInfo =>
  ({ index: 0, name, type: 'VST3', enabled: true } as unknown as PluginInfo);

describe('isUtilityPlugin', () => {
  it('flags volume/pan/level utilities', () => {
    expect(isUtilityPlugin('Volume & Pan')).toBe(true);
    expect(isUtilityPlugin('Volume')).toBe(true);
    expect(isUtilityPlugin('Pan')).toBe(true);
    expect(isUtilityPlugin('Level Meter')).toBe(true);
  });

  it('does not flag instruments', () => {
    expect(isUtilityPlugin('Surge XT')).toBe(false);
    expect(isUtilityPlugin('Diva')).toBe(false);
    expect(isUtilityPlugin('Hive 2')).toBe(false);
  });
});

describe('findInstrumentPlugin', () => {
  it('finds Surge XT on a default synth track', () => {
    const res = findInstrumentPlugin([p('Surge XT'), p('Volume & Pan')]);
    expect(res.found).toBe(true);
    expect(res.pluginIndex).toBe(0);
    expect(res.pluginInfo?.name).toBe('Surge XT');
  });

  it('finds a third-party instrument (Diva) — the regression case', () => {
    // The exact shape that used to no-op: no plugin named "Surge".
    const res = findInstrumentPlugin([p('Diva'), p('Volume & Pan')]);
    expect(res.found).toBe(true);
    expect(res.pluginIndex).toBe(0);
    expect(res.pluginInfo?.name).toBe('Diva');
  });

  it('skips leading utility plugins to reach the instrument', () => {
    const res = findInstrumentPlugin([p('Volume & Pan'), p('Diva')]);
    expect(res.found).toBe(true);
    expect(res.pluginIndex).toBe(1);
    expect(res.pluginInfo?.name).toBe('Diva');
  });

  it('returns not-found when only utilities are present', () => {
    const res = findInstrumentPlugin([p('Volume & Pan'), p('Level Meter')]);
    expect(res.found).toBe(false);
    expect(res.pluginIndex).toBe(-1);
    expect(res.error).toContain('No instrument plugin');
  });

  it('returns not-found for an empty chain', () => {
    const res = findInstrumentPlugin([]);
    expect(res.found).toBe(false);
    expect(res.pluginIndex).toBe(-1);
  });
});

describe('getInstrumentPluginIndexSafe', () => {
  const engineWith = (plugins: PluginInfo[] | null): {
    getPluginList: () => Promise<BridgeResult<PluginInfo[]>>;
  } => ({
    getPluginList: async () =>
      plugins
        ? ({ ok: true, data: plugins } as BridgeResult<PluginInfo[]>)
        : ({ ok: false, error: 'boom' } as BridgeResult<PluginInfo[]>),
  });

  it('resolves the Diva index without any Surge XT present', async () => {
    const res = await getInstrumentPluginIndexSafe(engineWith([p('Diva'), p('Volume & Pan')]), 't1');
    expect(res.found).toBe(true);
    expect(res.pluginIndex).toBe(0);
  });

  it('propagates a plugin-list failure as not-found', async () => {
    const res = await getInstrumentPluginIndexSafe(engineWith(null), 't1');
    expect(res.found).toBe(false);
    expect(res.error).toContain('Failed to get plugin list');
  });

  it('does not regress the name-based lookup used elsewhere', () => {
    // Sanity: the legacy helper still resolves Surge by name.
    const res = findPluginByName([p('Surge XT'), p('Volume & Pan')], 'Surge XT');
    expect(res.found).toBe(true);
    expect(res.pluginIndex).toBe(0);
  });
});
