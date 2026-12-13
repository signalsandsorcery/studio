/**
 * dsl_bus_set_fx action=move — the agent twin of PluginHost.movePanelBusFx
 * (@since SDK 2.53.0). Split from bus-tools.test.ts (new-file convention);
 * same harness: the invokePluginHostMethod boundary + prereq gates mocked.
 *
 * Verifies:
 *   - happy path (by index and by name) forwards [sceneId, fromIndex,
 *     toIndex] to movePanelBusFx and reports the move,
 *   - toIndex must be one of the chain's current indices (splice landing
 *     slot) — missing/foreign values fail without invoking the host,
 *   - ambiguous fx names keep the family's clarification envelope,
 *   - the unknown-action message now lists move.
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
    getAvailableFx: jest.fn(async () => []),
  },
}));

import { busTools } from '../bus-tools';

const dslBusSetFx = busTools.find((t) => t.name === 'dsl_bus_set_fx')!;

const CHAIN_FX = [
  { index: 0, pluginId: 'comp-id', name: 'GlueComp', enabled: true },
  { index: 1, pluginId: 'verb-a', name: 'RoomVerb', enabled: true },
  { index: 2, pluginId: 'verb-b', name: 'HallVerb', enabled: true },
];

function busState(over: Partial<PanelBusState> = {}): PanelBusState {
  return { engaged: true, volume: -3, muted: false, soloed: false, fx: CHAIN_FX, ...over };
}

beforeEach(() => {
  mockInvoke.mockReset();
  mockInvoke.mockImplementation(async (_pluginId: unknown, method: unknown) => {
    if (method === 'getPanelBusState') return busState();
    return undefined;
  });
});

describe('dsl_bus_set_fx action=move', () => {
  it('moves by engine index and reports the landing slot', async () => {
    const result = await dslBusSetFx.handler({ panel: 'drums', action: 'move', index: 1, toIndex: 0 });

    expect(result.success).toBe(true);
    expect(result.message).toContain('Moved RoomVerb to slot 0');
    expect(mockInvoke).toHaveBeenCalledWith(
      '@signalsandsorcery/drum-generator', 'movePanelBusFx', ['scene-1', 1, 0], 'scene-1'
    );
  });

  it('moves by unique FX name', async () => {
    const result = await dslBusSetFx.handler({ panel: 'drums', action: 'move', fx: 'gluecomp', toIndex: 2 });

    expect(result.success).toBe(true);
    expect(mockInvoke).toHaveBeenCalledWith(
      '@signalsandsorcery/drum-generator', 'movePanelBusFx', ['scene-1', 0, 2], 'scene-1'
    );
  });

  it('refuses a missing toIndex, listing the valid slots, without invoking the host', async () => {
    const result = await dslBusSetFx.handler({ panel: 'drums', action: 'move', index: 1 });

    expect(result.success).toBe(false);
    expect(result.error).toBe('invalid_to_index');
    expect(result.message).toContain('0, 1, 2');
    expect(mockInvoke).not.toHaveBeenCalledWith(
      expect.anything(), 'movePanelBusFx', expect.anything(), expect.anything()
    );
  });

  it('refuses a toIndex that is not a current chain slot', async () => {
    const result = await dslBusSetFx.handler({ panel: 'drums', action: 'move', index: 1, toIndex: 7 });

    expect(result.success).toBe(false);
    expect(result.error).toBe('invalid_to_index');
    expect(result.remediation?.category).toBe('unsupported_value');
  });

  it('keeps the family clarification envelope on ambiguous names', async () => {
    const result = await dslBusSetFx.handler({ panel: 'drums', action: 'move', fx: 'verb', toIndex: 0 });

    expect(result.success).toBe(false);
    expect(result.error).toBe('fx_ambiguous');
    expect(result.remediation?.category).toBe('clarification_needed');
  });

  it('unknown-action message lists move', async () => {
    const result = await dslBusSetFx.handler({ panel: 'drums', action: 'shuffle' });

    expect(result.success).toBe(false);
    expect(result.message).toContain('add | remove | enable | bypass | move | clear');
  });
});
