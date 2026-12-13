/**
 * S-027 S5: the agent bus tools address the loops panel's bus by name.
 * `panel=loops` (aliases loop / samples / sample) resolves to the loops
 * plugin, and every dsl_bus_* tool drives the SAME host methods the loops
 * strip calls (parity by construction through invokePluginHostMethod).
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
    ]),
  },
}));

import { busTools } from '../bus-tools';

const LOOPS = '@signalsandsorcery/loops';
const byName = (name: string): (typeof busTools)[number] => {
  const tool = busTools.find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool;
};

function busState(over: Partial<PanelBusState> = {}): PanelBusState {
  return { engaged: true, volume: 0, muted: false, soloed: false, fx: [], ...over };
}

beforeEach(() => {
  mockInvoke.mockReset();
});

describe('dsl_bus_* accept the loops panel', () => {
  it('resolves loops and its aliases to the loops plugin', async () => {
    mockInvoke.mockResolvedValue(busState());
    for (const selector of ['loops', 'loop', 'samples', 'sample', 'LOOPS']) {
      mockInvoke.mockClear();
      const result = await byName('dsl_bus_inspect').handler({ panel: selector });
      expect(result.success).toBe(true);
      expect(result.changes).toMatchObject({ panel: 'loops' });
      expect(mockInvoke).toHaveBeenCalledWith(LOOPS, 'getPanelBusState', ['scene-1'], 'scene-1');
    }
  });

  it('dsl_bus_volume drives the loops host mixer', async () => {
    mockInvoke.mockResolvedValueOnce(undefined); // setPanelBusVolume
    mockInvoke.mockResolvedValueOnce(busState({ volume: -6 }));

    const result = await byName('dsl_bus_volume').handler({ panel: 'loops', volumeDb: -6 });

    expect(result.success).toBe(true);
    expect(mockInvoke).toHaveBeenCalledWith(LOOPS, 'setPanelBusVolume', ['scene-1', -6], 'scene-1');
    expect(result.events?.[0]).toMatchObject({ type: 'bus:updated', payload: { panel: 'loops', op: 'mixer' } });
  });

  it('dsl_bus_set_fx adds a compressor to the loops bus', async () => {
    mockInvoke.mockResolvedValueOnce({ index: 0, pluginId: 'comp-id', name: 'GlueComp', enabled: true });
    mockInvoke.mockResolvedValueOnce(busState({ fx: [{ index: 0, pluginId: 'comp-id', name: 'GlueComp', enabled: true }] }));

    const result = await byName('dsl_bus_set_fx').handler({ panel: 'loop', action: 'add', fx: 'glue' });

    expect(result.success).toBe(true);
    expect(mockInvoke).toHaveBeenCalledWith(LOOPS, 'loadPanelBusFx', ['scene-1', 'comp-id'], 'scene-1');
  });

  it('dsl_bus_set_fx clear disengages the loops bus', async () => {
    mockInvoke.mockResolvedValueOnce(undefined);

    const result = await byName('dsl_bus_set_fx').handler({ panel: 'samples', action: 'clear' });

    expect(result.success).toBe(true);
    expect(mockInvoke).toHaveBeenCalledWith(LOOPS, 'disengagePanelBus', ['scene-1'], 'scene-1');
  });

  it('the unknown-panel message lists loops among the valid panels', async () => {
    const result = await byName('dsl_bus_inspect').handler({ panel: 'kazoo' });
    expect(result.success).toBe(false);
    expect(result.message).toContain('loops');
  });

  it('every bus tool tells the agent that loops is a valid panel', () => {
    for (const tool of busTools) {
      const panelProp = (tool.inputSchema as { properties: Record<string, { description?: string }> }).properties.panel;
      expect(panelProp.description).toContain('loops');
    }
  });
});
