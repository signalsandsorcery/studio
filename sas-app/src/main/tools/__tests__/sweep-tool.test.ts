/**
 * dsl_sweep agent tool tests (phrase automation for builds/drops).
 *
 * The tool is a thin shaper over plugin.setParameterAutomation: these tests
 * mock the engine + selector boundaries and pin (a) bars→seconds math at the
 * scene BPM/meter, (b) lin vs exp point shaping, (c) paramName resolution,
 * (d) clear semantics, and (e) validation envelopes.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

type AnyFn = (...args: never[]) => unknown;
const mockEngine: Record<string, jest.Mock<AnyFn>> = {
  listPluginParameters: jest.fn() as jest.Mock<AnyFn>,
  setPluginParameterAutomation: jest.fn() as jest.Mock<AnyFn>,
  transportGetBPM: jest.fn() as jest.Mock<AnyFn>,
};

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => mockEngine),
}));

jest.mock('../lib/prerequisites', () => ({
  requireProjectAsync: jest.fn(async () => ({ ok: true, project: { id: 'p1', activeSceneId: 'scene-1' } })),
  requireActiveSceneAsync: jest.fn(async () => ({
    ok: true,
    project: { id: 'p1', activeSceneId: 'scene-1' },
    sceneId: 'scene-1',
  })),
  findFxBySelector: jest.fn(async () => ({
    ok: true,
    trackId: 'engine-track-1',
    trackName: 'Pads',
    fxId: 'fx-1',
    fxName: 'Reverb',
    fxIndex: 2,
  })),
}));

jest.mock('../../services/kick-onset-service', () => ({
  deriveSceneBarQn: jest.fn(() => 4),      // 4/4
  deriveSceneLoopQn: jest.fn(() => 32),    // 8-bar scene
}));

import { sweepTools } from '../sweep-tools';

const dslSweep = sweepTools.find((t) => t.name === 'dsl_sweep');
if (!dslSweep) throw new Error('dsl_sweep not registered in sweepTools');

const ok = (data?: unknown): { ok: true; data?: unknown } => ({ ok: true, data });

interface Point { timeSeconds: number; value: number; curve?: number }

function pushedPoints(): Point[] {
  const call = mockEngine.setPluginParameterAutomation.mock.calls.at(-1) as unknown[];
  return call[3] as Point[];
}

beforeEach(() => {
  mockEngine.listPluginParameters.mockReset();
  mockEngine.setPluginParameterAutomation.mockReset();
  mockEngine.transportGetBPM.mockReset();
  mockEngine.transportGetBPM.mockResolvedValue(ok(120) as never);
  mockEngine.setPluginParameterAutomation.mockResolvedValue(ok({ pointCount: 17 }) as never);
  mockEngine.listPluginParameters.mockResolvedValue(
    ok([
      { index: 0, name: 'Room size', currentValue: 0.5 },
      { index: 1, name: 'Wet level', currentValue: 0.2 },
    ]) as never
  );
});

describe('dsl_sweep', () => {
  it('sweeps from→to over explicit bars: correct seconds, endpoints, linear spacing', async () => {
    const result = await dslSweep.handler({
      track: 'pads', fx: 'reverb', paramName: 'wet', from: 0.1, to: 0.6, bars: 8,
    });
    expect(result.success).toBe(true);

    // 8 bars × 4 qn × 60/120 BPM = 16 s
    const points = pushedPoints();
    expect(points[0]).toMatchObject({ timeSeconds: 0, value: 0.1 });
    const last = points[points.length - 1];
    expect(last.timeSeconds).toBeCloseTo(16, 9);
    expect(last.value).toBeCloseTo(0.6, 9);
    // linear: midpoint value halfway
    const mid = points[(points.length - 1) / 2];
    expect(mid.value).toBeCloseTo(0.35, 9);
    expect(result.changes).toMatchObject({ paramIndex: 1, paramName: 'Wet level', bars: 8, seconds: 16 });
    expect(result.message).toContain('re-run after BPM changes');
  });

  it('exp curve starts slow and finishes fast', async () => {
    await dslSweep.handler({
      track: 'pads', fx: 'reverb', paramIndex: 0, from: 0, to: 1, bars: 4, curve: 'exp',
    });
    const points = pushedPoints();
    const mid = points[(points.length - 1) / 2];
    expect(mid.value).toBeCloseTo(0.25, 9); // p² at p=0.5
  });

  it('clear=true pushes an empty curve and says the static value returns', async () => {
    const result = await dslSweep.handler({
      track: 'pads', fx: 'reverb', paramName: 'room', clear: true,
    });
    expect(result.success).toBe(true);
    expect(pushedPoints()).toEqual([]);
    expect(result.message).toContain('static value');
    expect(result.changes).toMatchObject({ cleared: true, paramIndex: 0 });
  });

  it('rejects missing param addressing / non-finite values / unknown curve before touching the engine', async () => {
    let result = await dslSweep.handler({ track: 'pads', fx: 'reverb', from: 0, to: 1 });
    expect(result.success).toBe(false);
    expect(result.message).toContain('paramIndex');

    result = await dslSweep.handler({ track: 'pads', fx: 'reverb', paramIndex: 0, from: NaN, to: 1 });
    expect(result.success).toBe(false);

    result = await dslSweep.handler({ track: 'pads', fx: 'reverb', paramIndex: 0, from: 0, to: 1, curve: 'bounce' });
    expect(result.success).toBe(false);
    expect(mockEngine.setPluginParameterAutomation).not.toHaveBeenCalled();
  });

  it('unmatched paramName returns the available parameter list', async () => {
    const result = await dslSweep.handler({
      track: 'pads', fx: 'reverb', paramName: 'cutoff', from: 0, to: 1, bars: 4,
    });
    expect(result.success).toBe(false);
    expect(result.message).toContain("'cutoff' not found");
    expect(result.changes).toMatchObject({
      availableParameters: [
        { index: 0, name: 'Room size' },
        { index: 1, name: 'Wet level' },
      ],
    });
  });
});
