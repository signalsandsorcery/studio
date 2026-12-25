/**
 * list_effects (#527 follow-up, D-499): the installed effect plugins, from the scan cache's pickable FX (the list the FX
 * pickers show), read-only and machine-level, so it answers as it is on projects made with the new engine.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

const mockGetAvailableFxStatus = jest.fn<() => Promise<{ list: unknown[]; notReady: boolean; why: string }>>();
jest.mock('../../services/plugin-scan-cache', () => ({
  pluginScanCache: {
    getAvailableFxStatus: () => mockGetAvailableFxStatus(),
  },
}));

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async () => {
    throw new Error('Engine unreachable in unit test');
  },
}));

import { list_effects, rackTools } from '../rack-operations';
import { classifyToolForCore } from '../tool-core-classification';

const DESCRIPTORS = [
  { pluginId: 'vst3:valhalla-room', name: 'ValhallaRoom', manufacturer: 'Valhalla DSP', type: 'vst3', category: 'Fx|Reverb' },
  { pluginId: 'vst3:lab-gain', name: 'Summoner Lab Gain', manufacturer: 'Summoner Lab', type: 'vst3', category: 'Fx' },
];

describe('list_effects', () => {
  beforeEach(() => {
    mockGetAvailableFxStatus.mockReset();
  });

  it('lists the installed effects with trimmed descriptor fields, and points at fx_add_plugin by pluginId', async () => {
    mockGetAvailableFxStatus.mockResolvedValue({ list: DESCRIPTORS, notReady: false, why: '' });
    const result = await list_effects.handler({});
    expect(result.success).toBe(true);
    expect(result.changes).toEqual({
      effects: [
        { pluginId: 'vst3:valhalla-room', name: 'ValhallaRoom', manufacturer: 'Valhalla DSP', type: 'vst3' },
        { pluginId: 'vst3:lab-gain', name: 'Summoner Lab Gain', manufacturer: 'Summoner Lab', type: 'vst3' },
      ],
      count: 2,
      total: 2,
      notReady: false,
    });
    expect(result.nextSteps?.[0].mcp).toEqual({
      tool: 'fx_add_plugin',
      args: { track: '<track selector>', pluginId: 'vst3:valhalla-room' },
    });
  });

  it('filters by query across name and manufacturer, case-insensitive', async () => {
    mockGetAvailableFxStatus.mockResolvedValue({ list: DESCRIPTORS, notReady: false, why: '' });
    const byName = await list_effects.handler({ query: 'GAIN' });
    expect(byName.changes).toMatchObject({ count: 1, total: 2 });
    const byMaker = await list_effects.handler({ query: 'valhalla dsp' });
    expect((byMaker.changes as { effects: Array<{ name: string }> }).effects.map((e) => e.name)).toEqual(['ValhallaRoom']);
    const none = await list_effects.handler({ query: 'chorus' });
    expect(none.success).toBe(true);
    expect(none.message).toBe('No installed effects match "chorus" (2 installed total)');
    expect(none.nextSteps).toBeUndefined();
  });

  it('an empty scan is a success with count 0; notReady says "not scanned yet", not "none installed"', async () => {
    mockGetAvailableFxStatus.mockResolvedValue({ list: [], notReady: false, why: '' });
    const empty = await list_effects.handler({});
    expect(empty.success).toBe(true);
    expect(empty.changes).toMatchObject({ count: 0, total: 0, notReady: false });
    expect(empty.message).toBe('No effect plugins found in the scan cache');

    mockGetAvailableFxStatus.mockResolvedValue({ list: [], notReady: true, why: 'first scan pending' });
    const pending = await list_effects.handler({});
    expect(pending.success).toBe(true);
    expect(pending.changes).toMatchObject({ count: 0, notReady: true });
    expect(pending.message).toBe('Studio is still looking for plug-ins. No effects are listed so far.');
  });

  it('is a read-only, deferred rack tool, machine-level on projects made with the new engine', () => {
    expect(list_effects.readOnly).toBe(true);
    expect(list_effects.deferLoading).toBe(true);
    expect(list_effects.emits).toBeUndefined();
    expect(rackTools).toContain(list_effects);
    expect(classifyToolForCore('list_effects')).toEqual({ core: 'native', route: 'as-is', why: 'machine' });
  });
});
