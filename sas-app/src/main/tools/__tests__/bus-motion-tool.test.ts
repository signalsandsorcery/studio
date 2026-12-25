/**
 * dsl_bus_motion agent tool tests (tempo-locked filter wobble/sweep twin).
 *
 * Same harness as bus-sidechain-tool.test.ts: the tool is a thin envelope
 * over `invokePluginHostMethod`, so that boundary is mocked and the tests
 * assert read-vs-mutate behavior, preset expansion + explicit-field overlay,
 * rate/pattern note-value parsing, the silent-preset amount kick-in, and
 * validation envelopes.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import type { PanelBusMotionState } from '../../../shared/types/plugin-sdk.types';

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

const dslBusMotion = busTools.find((t) => t.name === 'dsl_bus_motion');
if (!dslBusMotion) throw new Error('dsl_bus_motion not registered in busTools');

function motionState(over: Partial<PanelBusMotionState> = {}): PanelBusMotionState {
  return {
    engaged: true,
    amount: 0.8,
    target: 'filter',
    mode: 'lfo',
    filter: 'lp',
    shape: 'sine',
    rateQn: 0.5,
    patternQn: [],
    phase01: 0,
    baseHz: 16000,
    depthOct: 4,
    resonance01: 0.35,
    sweepFromHz: 200,
    sweepToHz: 16000,
    sweepCurve: 'lin',
    ...over,
  };
}

beforeEach(() => {
  mockInvoke.mockReset();
});

describe('dsl_bus_motion', () => {
  it('read-only with only panel: reports state musically, no mutation, no event', async () => {
    mockInvoke.mockResolvedValue(motionState());

    const result = await dslBusMotion.handler({ panel: 'bass' });
    expect(result.success).toBe(true);
    expect(result.message).toContain('sine 1/8 wobble');
    expect(result.message).toContain('80%');
    expect(result.changes).toMatchObject({
      panel: 'bass',
      engaged: true,
      amount: 0.8,
      mode: 'lfo',
      rate: '1/8',
      pattern: [],
    });
    expect(result.events).toBeUndefined();

    const methods = mockInvoke.mock.calls.map((c) => c[1]);
    expect(methods).toEqual(['getPanelBusMotion']);
  });

  it('applies a wobble preset, re-reads, and emits bus:updated op=motion', async () => {
    mockInvoke.mockResolvedValueOnce(motionState({ engaged: false, amount: 0 })); // current
    mockInvoke.mockResolvedValueOnce(undefined); // set
    mockInvoke.mockResolvedValueOnce(motionState({ rateQn: 1 / 3 })); // re-read

    const result = await dslBusMotion.handler({ panel: 'bass', preset: 'wobble-1/8T' });
    expect(result.success).toBe(true);

    const setCall = mockInvoke.mock.calls.find((c) => c[1] === 'setPanelBusMotion');
    expect(setCall).toBeDefined();
    const update = (setCall![2] as unknown[])[1] as Record<string, unknown>;
    expect(update).toMatchObject({ mode: 'lfo', shape: 'sine', filter: 'lp' });
    expect(update.rateQn).toBeCloseTo(1 / 3, 9);
    // Preset applied while motion was silent → amount kicks in at 0.8.
    expect(update.amount).toBe(0.8);

    expect(result.changes).toMatchObject({ rate: '1/8T' });
    expect(result.events?.[0]).toMatchObject({
      type: 'bus:updated',
      payload: { panel: 'bass', op: 'motion' },
    });
  });

  it('does not force amount when the motion is already audible', async () => {
    mockInvoke.mockResolvedValueOnce(motionState({ amount: 0.5 }));
    mockInvoke.mockResolvedValueOnce(undefined);
    mockInvoke.mockResolvedValueOnce(motionState({ amount: 0.5, rateQn: 1 }));

    await dslBusMotion.handler({ panel: 'bass', preset: 'wobble-1/4' });
    const setCall = mockInvoke.mock.calls.find((c) => c[1] === 'setPanelBusMotion');
    const update = (setCall![2] as unknown[])[1] as Record<string, unknown>;
    expect(update.amount).toBeUndefined();
  });

  it('parses a per-bar pattern of note values and clears it via rate', async () => {
    mockInvoke.mockResolvedValueOnce(motionState());
    mockInvoke.mockResolvedValueOnce(undefined);
    mockInvoke.mockResolvedValueOnce(motionState({ patternQn: [1, 1, 0.5, 1 / 3] }));

    const result = await dslBusMotion.handler({
      panel: 'bass',
      pattern: ['1/4', '1/4', '1/8', '1/8T'],
    });
    expect(result.success).toBe(true);
    let setCall = mockInvoke.mock.calls.find((c) => c[1] === 'setPanelBusMotion');
    let update = (setCall![2] as unknown[])[1] as Record<string, unknown>;
    const patternQn = update.patternQn as number[];
    expect(patternQn).toHaveLength(4);
    expect(patternQn[0]).toBeCloseTo(1, 9);
    expect(patternQn[3]).toBeCloseTo(1 / 3, 9);
    expect(result.changes).toMatchObject({ pattern: ['1/4', '1/4', '1/8', '1/8T'] });

    mockInvoke.mockReset();
    mockInvoke.mockResolvedValueOnce(motionState({ patternQn: [1, 0.5] }));
    mockInvoke.mockResolvedValueOnce(undefined);
    mockInvoke.mockResolvedValueOnce(motionState({ rateQn: 0.25, patternQn: [] }));

    await dslBusMotion.handler({ panel: 'bass', rate: '1/16' });
    setCall = mockInvoke.mock.calls.find((c) => c[1] === 'setPanelBusMotion');
    update = (setCall![2] as unknown[])[1] as Record<string, unknown>;
    expect(update.rateQn).toBeCloseTo(0.25, 9);
    expect(update.patternQn).toEqual([]); // explicit rate clears the pattern
  });

  it('describes sweep mode with its frequency travel', async () => {
    mockInvoke.mockResolvedValue(
      motionState({ mode: 'sweep', sweepFromHz: 200, sweepToHz: 16000, sweepCurve: 'exp' })
    );
    const result = await dslBusMotion.handler({ panel: 'synths' });
    expect(result.success).toBe(true);
    expect(result.message).toContain('sweep 200→16000 Hz');
    expect(result.message).toContain('exp');
  });

  it('rejects unknown preset / rate / pattern entries before touching the host', async () => {
    let result = await dslBusMotion.handler({ panel: 'bass', preset: 'mega-wobble' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('unsupported_value');
    expect(mockInvoke).not.toHaveBeenCalled();

    result = await dslBusMotion.handler({ panel: 'bass', rate: '1/7' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('unsupported_value');
    expect(result.message).toContain('1/8T');

    result = await dslBusMotion.handler({ panel: 'bass', pattern: ['1/4', 'nope'] });
    expect(result.success).toBe(false);
    expect(result.error).toBe('unsupported_value');
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('preset off zeroes the amount without inventing other fields', async () => {
    mockInvoke.mockResolvedValueOnce(motionState({ amount: 0.8 }));
    mockInvoke.mockResolvedValueOnce(undefined);
    mockInvoke.mockResolvedValueOnce(motionState({ amount: 0 }));

    const result = await dslBusMotion.handler({ panel: 'bass', preset: 'off' });
    expect(result.success).toBe(true);
    const setCall = mockInvoke.mock.calls.find((c) => c[1] === 'setPanelBusMotion');
    const update = (setCall![2] as unknown[])[1] as Record<string, unknown>;
    expect(update).toEqual({ amount: 0 });
    expect(result.message).toContain('off');
  });

  it('maps an inactive plugin host to the engine_unreachable envelope', async () => {
    mockInvoke.mockRejectedValue(new PanelNotActiveError('@signalsandsorcery/bass-generator'));
    const result = await dslBusMotion.handler({ panel: 'bass' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('panel_not_active');
    expect(result.remediation?.category).toBe('engine_unreachable');
  });

  it('gate presets drive the AMP target (true trance gate)', async () => {
    mockInvoke.mockResolvedValueOnce(motionState({ engaged: false, amount: 0 }));
    mockInvoke.mockResolvedValueOnce(undefined);
    mockInvoke.mockResolvedValueOnce(motionState({ target: 'amp', shape: 'square', rateQn: 0.25 }));

    const result = await dslBusMotion.handler({ panel: 'synths', preset: 'gate-1/16' });
    expect(result.success).toBe(true);
    const setCall = mockInvoke.mock.calls.find((c) => c[1] === 'setPanelBusMotion');
    const update = (setCall![2] as unknown[])[1] as Record<string, unknown>;
    expect(update).toMatchObject({ target: 'amp', shape: 'square', rateQn: 0.25 });
    expect(result.message).toContain('amp gate');
    expect(result.changes).toMatchObject({ target: 'amp' });
  });

  it('explicit target=amp passes through; junk targets reject before the host', async () => {
    mockInvoke.mockResolvedValueOnce(motionState());
    mockInvoke.mockResolvedValueOnce(undefined);
    mockInvoke.mockResolvedValueOnce(motionState({ target: 'amp' }));
    await dslBusMotion.handler({ panel: 'bass', target: 'amp' });
    const setCall = mockInvoke.mock.calls.find((c) => c[1] === 'setPanelBusMotion');
    expect(((setCall![2] as unknown[])[1] as Record<string, unknown>).target).toBe('amp');

    mockInvoke.mockReset();
    const result = await dslBusMotion.handler({ panel: 'bass', target: 'sideways' });
    expect(result.success).toBe(false);
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('resolves panel aliases like every other bus tool', async () => {
    mockInvoke.mockResolvedValue(motionState());
    const result = await dslBusMotion.handler({ panel: 'synth' });
    expect(result.success).toBe(true);
    expect(mockInvoke).toHaveBeenCalledWith(
      '@signalsandsorcery/synth-generator', 'getPanelBusMotion', ['scene-1'], 'scene-1'
    );
  });

  it('pan presets drive the PAN target and summarize as auto-pan', async () => {
    mockInvoke.mockResolvedValueOnce(motionState({ engaged: false, amount: 0 }));
    mockInvoke.mockResolvedValueOnce(undefined);
    mockInvoke.mockResolvedValueOnce(motionState({ target: 'pan', shape: 'sine', rateQn: 2 }));

    const result = await dslBusMotion.handler({ panel: 'pads', preset: 'pan-1/2' });
    expect(result.success).toBe(true);
    const setCall = mockInvoke.mock.calls.find((c) => c[1] === 'setPanelBusMotion');
    const update = (setCall![2] as unknown[])[1] as Record<string, unknown>;
    expect(update).toMatchObject({ target: 'pan', shape: 'sine', rateQn: 2 });
    expect(update.amount).toBe(0.8); // silent-preset kick-in applies to pan too
    expect(result.message).toContain('sine 1/2 auto-pan');
    expect(result.changes).toMatchObject({ target: 'pan', rate: '1/2' });
  });

  it('trem-1/8 is the sine amp preset (tremolo)', async () => {
    mockInvoke.mockResolvedValueOnce(motionState({ engaged: false, amount: 0 }));
    mockInvoke.mockResolvedValueOnce(undefined);
    mockInvoke.mockResolvedValueOnce(motionState({ target: 'amp', shape: 'sine', rateQn: 0.5 }));

    const result = await dslBusMotion.handler({ panel: 'keys', preset: 'trem-1/8' });
    expect(result.success).toBe(true);
    const setCall = mockInvoke.mock.calls.find((c) => c[1] === 'setPanelBusMotion');
    const update = (setCall![2] as unknown[])[1] as Record<string, unknown>;
    expect(update).toMatchObject({ target: 'amp', shape: 'sine', rateQn: 0.5 });
    expect(result.message).toContain('sine 1/8 amp gate');
  });

  it('random-1/16 sets the deterministic S&H shape on the filter', async () => {
    mockInvoke.mockResolvedValueOnce(motionState({ engaged: false, amount: 0 }));
    mockInvoke.mockResolvedValueOnce(undefined);
    mockInvoke.mockResolvedValueOnce(motionState({ shape: 'random', rateQn: 0.25 }));

    const result = await dslBusMotion.handler({ panel: 'bass', preset: 'random-1/16' });
    expect(result.success).toBe(true);
    const setCall = mockInvoke.mock.calls.find((c) => c[1] === 'setPanelBusMotion');
    const update = (setCall![2] as unknown[])[1] as Record<string, unknown>;
    expect(update).toMatchObject({ target: 'filter', shape: 'random', rateQn: 0.25 });
    expect(result.message).toContain('random 1/16 wobble');
  });

  it('explicit target=pan passes through and pan sweep reads as a pan ride', async () => {
    mockInvoke.mockResolvedValueOnce(motionState());
    mockInvoke.mockResolvedValueOnce(undefined);
    mockInvoke.mockResolvedValueOnce(motionState({ target: 'pan' }));
    await dslBusMotion.handler({ panel: 'pads', target: 'pan' });
    const setCall = mockInvoke.mock.calls.find((c) => c[1] === 'setPanelBusMotion');
    expect(((setCall![2] as unknown[])[1] as Record<string, unknown>).target).toBe('pan');

    mockInvoke.mockReset();
    mockInvoke.mockResolvedValue(motionState({ target: 'pan', mode: 'sweep' }));
    const read = await dslBusMotion.handler({ panel: 'pads' });
    expect(read.message).toContain('pan ride left→right');
  });
});
