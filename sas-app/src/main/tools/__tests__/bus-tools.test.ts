/**
 * Panel mix-bus agent tools (docs/panel-bus.md §13).
 *
 * The tools are thin envelopes over `invokePluginHostMethod` (the plugin
 * host's serialized invoke chain — the same path the panel UI takes), so
 * these tests mock THAT boundary plus the prerequisite gates and assert:
 * panel-selector resolution, the add-FX name resolution (not-found /
 * ambiguous / unique), remove/bypass targeting by name and engine index,
 * mixer-field validation, and the failure envelopes.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import type { PanelBusState } from '../../../shared/types/plugin-sdk.types';

const mockInvoke = jest.fn<(...args: unknown[]) => Promise<unknown>>();
jest.mock('../../ipc-plugin-host', () => ({
  invokePluginHostMethod: (...args: unknown[]) => mockInvoke(...args),
}));

jest.mock('../lib/prerequisites', () => ({
  requireProjectAsync: jest.fn(async () => ({ ok: true, project: { id: 'p1', activeSceneId: 'scene-1' } })),
  requireActiveSceneAsync: jest.fn(async () => ({
    ok: true,
    project: { id: 'p1', activeSceneId: 'scene-1' },
    sceneId: 'scene-1',
  })),
}));

jest.mock('../../services/plugin-scan-cache', () => ({
  pluginScanCache: {
    getAvailableFx: jest.fn(async () => [
      { pluginId: 'comp-id', name: 'GlueComp', manufacturer: 'T', type: 'vst3', category: 'Effect' },
      { pluginId: 'verb-a', name: 'RoomVerb', manufacturer: 'T', type: 'vst3', category: 'Effect' },
      { pluginId: 'verb-b', name: 'HallVerb', manufacturer: 'T', type: 'vst3', category: 'Effect' },
    ]),
  },
}));

import { busTools } from '../bus-tools';
import { PanelNotActiveError } from '../../services/panel-not-active';

const [dslBusInspect, dslBusVolume, dslBusSetFx] = busTools;

function busState(over: Partial<PanelBusState> = {}): PanelBusState {
  return { engaged: true, volume: -3, muted: false, soloed: false, fx: [], ...over };
}

beforeEach(() => {
  mockInvoke.mockReset();
});

describe('panel selector resolution', () => {
  it('resolves canonical names, singles/aliases, and raw plugin ids', async () => {
    mockInvoke.mockResolvedValue(busState());
    for (const [selector, expectedPlugin] of [
      ['drums', '@signalsandsorcery/drum-generator'],
      ['drum', '@signalsandsorcery/drum-generator'],
      ['synth', '@signalsandsorcery/synth-generator'],
      ['bass', '@signalsandsorcery/bass-generator'],
      ['@custom/panel', '@custom/panel'],
    ] as const) {
      mockInvoke.mockClear();
      const result = await dslBusInspect.handler({ panel: selector });
      expect(result.success).toBe(true);
      expect(mockInvoke).toHaveBeenCalledWith(expectedPlugin, 'getPanelBusState', ['scene-1'], 'scene-1');
    }
  });

  it('rejects unknown panels with unsupported_value listing valid names', async () => {
    const result = await dslBusInspect.handler({ panel: 'kazoo' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('unknown_panel');
    expect(result.message).toContain('drums');
    expect(result.remediation?.category).toBe('unsupported_value');
    expect(mockInvoke).not.toHaveBeenCalled();
  });
});

describe('dsl_bus_inspect', () => {
  it('reports a flat panel without inventing a bus', async () => {
    mockInvoke.mockResolvedValue(busState({ engaged: false, volume: 0 }));
    const result = await dslBusInspect.handler({ panel: 'drums' });
    expect(result.success).toBe(true);
    expect(result.message).toContain('no bus');
    expect(result.changes).toMatchObject({ engaged: false, panel: 'drums', sceneId: 'scene-1' });
  });

  it('maps an inactive plugin host to an engine_unreachable envelope', async () => {
    mockInvoke.mockRejectedValue(new PanelNotActiveError('@signalsandsorcery/drum-generator'));
    const result = await dslBusInspect.handler({ panel: 'drums' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('panel_not_active');
    expect(result.remediation?.category).toBe('engine_unreachable');
  });
});

describe('dsl_bus_volume', () => {
  it('requires at least one mixer field', async () => {
    const result = await dslBusVolume.handler({ panel: 'drums' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('missing_fields');
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('applies only the provided fields, then re-reads state', async () => {
    mockInvoke.mockResolvedValue(undefined);
    mockInvoke.mockResolvedValueOnce(undefined); // setPanelBusVolume
    mockInvoke.mockResolvedValueOnce(undefined); // setPanelBusSolo
    mockInvoke.mockResolvedValueOnce(busState({ volume: -6, soloed: true }));

    const result = await dslBusVolume.handler({ panel: 'drums', volumeDb: -6, soloed: true });
    expect(result.success).toBe(true);

    const methods = mockInvoke.mock.calls.map((c) => c[1]);
    expect(methods).toEqual(['setPanelBusVolume', 'setPanelBusSolo', 'getPanelBusState']);
    expect(methods).not.toContain('setPanelBusMute');
    expect(result.changes).toMatchObject({ volumeDb: -6, soloed: true });
    expect(result.events?.[0]).toMatchObject({ type: 'bus:updated', payload: { panel: 'drums', op: 'mixer' } });
  });
});

describe('dsl_bus_set_fx', () => {
  it('add: unique partial name match loads the FX', async () => {
    mockInvoke.mockResolvedValueOnce({ index: 0, pluginId: 'comp-id', name: 'GlueComp', enabled: true });
    mockInvoke.mockResolvedValueOnce(busState({
      fx: [{ index: 0, pluginId: 'comp-id', name: 'GlueComp', enabled: true }],
    }));

    const result = await dslBusSetFx.handler({ panel: 'drums', action: 'add', fx: 'glue' });
    expect(result.success).toBe(true);
    expect(mockInvoke).toHaveBeenCalledWith(
      '@signalsandsorcery/drum-generator', 'loadPanelBusFx', ['scene-1', 'comp-id'], 'scene-1'
    );
  });

  it('add: zero matches → unsupported_value listing available FX', async () => {
    const result = await dslBusSetFx.handler({ panel: 'drums', action: 'add', fx: 'nonexistent' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('fx_not_found');
    expect(result.message).toContain('GlueComp');
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('add: multiple matches → clarification_needed naming the candidates', async () => {
    const result = await dslBusSetFx.handler({ panel: 'drums', action: 'add', fx: 'verb' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('fx_ambiguous');
    expect(result.message).toContain('RoomVerb');
    expect(result.message).toContain('HallVerb');
    expect(result.remediation?.category).toBe('clarification_needed');
  });

  it('bypass: targets an existing chain entry by name; respects engine indexes', async () => {
    mockInvoke.mockResolvedValueOnce(busState({
      fx: [
        { index: 0, pluginId: 'comp-id', name: 'GlueComp', enabled: true },
        { index: 3, pluginId: 'verb-a', name: 'RoomVerb', enabled: true },
      ],
    }));
    mockInvoke.mockResolvedValueOnce(undefined); // setPanelBusFxEnabled
    mockInvoke.mockResolvedValueOnce(busState()); // final read

    const result = await dslBusSetFx.handler({ panel: 'drums', action: 'bypass', fx: 'roomverb' });
    expect(result.success).toBe(true);
    expect(mockInvoke).toHaveBeenCalledWith(
      '@signalsandsorcery/drum-generator', 'setPanelBusFxEnabled', ['scene-1', 3, false], 'scene-1'
    );
  });

  it('remove by engine index passes the index through verbatim', async () => {
    mockInvoke.mockResolvedValueOnce(busState({
      fx: [{ index: 5, pluginId: 'comp-id', name: 'GlueComp', enabled: true }],
    }));
    mockInvoke.mockResolvedValueOnce(undefined); // removePanelBusFx
    mockInvoke.mockResolvedValueOnce(busState());

    const result = await dslBusSetFx.handler({ panel: 'drums', action: 'remove', index: 5 });
    expect(result.success).toBe(true);
    expect(mockInvoke).toHaveBeenCalledWith(
      '@signalsandsorcery/drum-generator', 'removePanelBusFx', ['scene-1', 5], 'scene-1'
    );
  });

  it('remove: missing target reports the current chain', async () => {
    mockInvoke.mockResolvedValueOnce(busState({
      fx: [{ index: 0, pluginId: 'comp-id', name: 'GlueComp', enabled: true }],
    }));
    const result = await dslBusSetFx.handler({ panel: 'drums', action: 'remove', fx: 'delay' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('fx_not_found');
    expect(result.message).toContain('GlueComp (index 0)');
  });

  it('clear disengages the bus', async () => {
    mockInvoke.mockResolvedValueOnce(undefined); // disengagePanelBus
    const result = await dslBusSetFx.handler({ panel: 'synths', action: 'clear' });
    expect(result.success).toBe(true);
    expect(mockInvoke).toHaveBeenCalledWith(
      '@signalsandsorcery/synth-generator', 'disengagePanelBus', ['scene-1'], 'scene-1'
    );
    expect(result.changes).toMatchObject({ engaged: false });
  });
});
