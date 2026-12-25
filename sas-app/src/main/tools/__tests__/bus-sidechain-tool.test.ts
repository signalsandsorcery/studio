/**
 * dsl_bus_sidechain agent tool tests (kick→bass ducking parity twin).
 *
 * Same harness as bus-tools.test.ts: the tool is a thin envelope over
 * `invokePluginHostMethod`, so that boundary is mocked and the tests assert
 * read-vs-mutate behavior, partial updates (amount-only / preset-only),
 * validation envelopes, and the no-kicks messaging.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import type { PanelBusSidechainState } from '../../../shared/types/plugin-sdk.types';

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

import { busTools } from '../bus-tools';
import { PanelNotActiveError } from '../../services/panel-not-active';

const dslBusSidechain = busTools.find((t) => t.name === 'dsl_bus_sidechain');
if (!dslBusSidechain) throw new Error('dsl_bus_sidechain not registered in busTools');

function scState(over: Partial<PanelBusSidechainState> = {}): PanelBusSidechainState {
  return { engaged: true, amount: 0.6, presetId: 'classic', source: 'kicks', kickTrackCount: 1, kickOnsetCount: 4, ...over };
}

beforeEach(() => {
  mockInvoke.mockReset();
});

describe('dsl_bus_sidechain', () => {
  it('read-only without amount/preset: reports state, no mutation, no event', async () => {
    mockInvoke.mockResolvedValue(scState());

    const result = await dslBusSidechain.handler({ panel: 'bass' });
    expect(result.success).toBe(true);
    expect(result.message).toContain('60% classic');
    expect(result.message).toContain('4 kick onsets');
    expect(result.changes).toMatchObject({
      panel: 'bass',
      engaged: true,
      amount: 0.6,
      preset: 'classic',
      kickOnsetCount: 4,
    });
    expect(result.events).toBeUndefined();

    const methods = mockInvoke.mock.calls.map((c) => c[1]);
    expect(methods).toEqual(['getPanelBusSidechain']);
  });

  it('mutates with amount + preset, re-reads, and emits bus:updated', async () => {
    mockInvoke.mockResolvedValueOnce(scState({ amount: 0, presetId: 'classic' })); // current
    mockInvoke.mockResolvedValueOnce(undefined); // set
    mockInvoke.mockResolvedValueOnce(scState({ amount: 0.8, presetId: 'hard' })); // re-read

    const result = await dslBusSidechain.handler({ panel: 'bass', amount: 0.8, preset: 'hard' });
    expect(result.success).toBe(true);
    expect(mockInvoke).toHaveBeenCalledWith(
      '@signalsandsorcery/bass-generator',
      'setPanelBusSidechain',
      ['scene-1', 0.8, 'hard', 'kicks', 'preset'],
      'scene-1'
    );
    expect(result.changes).toMatchObject({ amount: 0.8, preset: 'hard' });
    expect(result.events?.[0]).toMatchObject({
      type: 'bus:updated',
      payload: { panel: 'bass', op: 'sidechain' },
    });
  });

  it('amount-only keeps the current preset; preset-only keeps the current amount', async () => {
    mockInvoke.mockResolvedValueOnce(scState({ amount: 0.5, presetId: 'subtle' }));
    mockInvoke.mockResolvedValueOnce(undefined);
    mockInvoke.mockResolvedValueOnce(scState({ amount: 0.9, presetId: 'subtle' }));
    await dslBusSidechain.handler({ panel: 'bass', amount: 0.9 });
    expect(mockInvoke).toHaveBeenCalledWith(
      '@signalsandsorcery/bass-generator', 'setPanelBusSidechain', ['scene-1', 0.9, 'subtle', 'kicks', 'preset'], 'scene-1'
    );

    mockInvoke.mockReset();
    mockInvoke.mockResolvedValueOnce(scState({ amount: 0.5, presetId: 'subtle' }));
    mockInvoke.mockResolvedValueOnce(undefined);
    mockInvoke.mockResolvedValueOnce(scState({ amount: 0.5, presetId: 'hard' }));
    await dslBusSidechain.handler({ panel: 'bass', preset: 'hard' });
    expect(mockInvoke).toHaveBeenCalledWith(
      '@signalsandsorcery/bass-generator', 'setPanelBusSidechain', ['scene-1', 0.5, 'hard', 'kicks', 'preset'], 'scene-1'
    );
  });

  it('rejects an unknown preset before touching the host', async () => {
    const result = await dslBusSidechain.handler({ panel: 'bass', preset: 'mega' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('unsupported_value');
    expect(result.message).toContain('subtle, classic, hard');
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('surfaces the no-kicks condition in the message', async () => {
    mockInvoke.mockResolvedValue(scState({ amount: 0.7, kickOnsetCount: 0, kickTrackCount: 0 }));
    const result = await dslBusSidechain.handler({ panel: 'bass' });
    expect(result.success).toBe(true);
    expect(result.message).toContain('NO kicks');
    expect(result.message).toContain('dsl_generate_drums');
  });

  it('maps an inactive plugin host to the engine_unreachable envelope', async () => {
    mockInvoke.mockRejectedValue(new PanelNotActiveError('@signalsandsorcery/bass-generator'));
    const result = await dslBusSidechain.handler({ panel: 'bass' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('panel_not_active');
    expect(result.remediation?.category).toBe('engine_unreachable');
  });

  it('sets the duck length, keeping the other knobs, and names it in the message', async () => {
    mockInvoke.mockResolvedValueOnce(scState({ amount: 0.6, presetId: 'classic' })); // current
    mockInvoke.mockResolvedValueOnce(undefined); // set
    mockInvoke.mockResolvedValueOnce(scState({ amount: 0.6, presetId: 'classic', length: '1/4' }));

    const result = await dslBusSidechain.handler({ panel: 'bass', length: '1/4' });
    expect(result.success).toBe(true);
    expect(mockInvoke).toHaveBeenCalledWith(
      '@signalsandsorcery/bass-generator',
      'setPanelBusSidechain',
      ['scene-1', 0.6, 'classic', 'kicks', '1/4'],
      'scene-1'
    );
    expect(result.message).toContain('over 1/4');
    expect(result.changes).toMatchObject({ length: '1/4' });
  });

  it('carries the current length through an amount-only change', async () => {
    mockInvoke.mockResolvedValueOnce(scState({ amount: 0.4, length: 'bar' }));
    mockInvoke.mockResolvedValueOnce(undefined);
    mockInvoke.mockResolvedValueOnce(scState({ amount: 0.9, length: 'bar' }));

    await dslBusSidechain.handler({ panel: 'bass', amount: 0.9 });
    expect(mockInvoke).toHaveBeenCalledWith(
      '@signalsandsorcery/bass-generator',
      'setPanelBusSidechain',
      ['scene-1', 0.9, 'classic', 'kicks', 'bar'],
      'scene-1'
    );
  });

  it('rejects an unknown duck length before touching the host', async () => {
    const result = await dslBusSidechain.handler({ panel: 'bass', length: '1/3' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('unsupported_value');
    expect(result.message).toContain('preset, 1/8, 1/4, 1/2, bar');
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('resolves panel aliases like every other bus tool', async () => {
    mockInvoke.mockResolvedValue(scState());
    const result = await dslBusSidechain.handler({ panel: 'drum' });
    expect(result.success).toBe(true);
    expect(mockInvoke).toHaveBeenCalledWith(
      '@signalsandsorcery/drum-generator', 'getPanelBusSidechain', ['scene-1'], 'scene-1'
    );
  });
});
