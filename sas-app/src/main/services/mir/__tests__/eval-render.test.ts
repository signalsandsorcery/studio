/**
 * S-389 — the honest eval render recipe: the EXACT scene.renderOnly options eval/mix-honest-v1 sends
 * the (mocked) engine, and how the reply is read (un-trim fields, feature detection of an engine that
 * predates trim reporting, refusals).
 */
import { describe, it, expect, jest } from '@jest/globals';

import type { PerformanceDeckRenderOptions, PerformanceDeckRenderResult } from '../../../../audio-engine/engine-client';
import type { BridgeResult } from '../../../../audio-engine/bridge-interface';
import { ARRANGER_STEM_RECIPE } from '../../arranger/arranger-stem-recipe';
import {
  EVAL_MIX_HONEST_RECIPE,
  EVAL_STEMS_HONEST_RECIPE,
  EVAL_STEMS_HONEST_RECIPE_TAG,
  HONEST_TRIM_CEILING_DB,
  honestMixRenderOptions,
  renderHonestMix,
  type HonestRenderEngine,
} from '../eval-render';

const GEOMETRY = { bpm: 124, bars: 8, timeSignature: '4/4', sampleRate: 48000 };

function engineReplying(reply: BridgeResult<PerformanceDeckRenderResult>): HonestRenderEngine & { calls: Array<[string, PerformanceDeckRenderOptions | undefined]> } {
  const calls: Array<[string, PerformanceDeckRenderOptions | undefined]> = [];
  return {
    calls,
    sceneRenderOnly: jest.fn(async (sceneId: string, options?: PerformanceDeckRenderOptions) => {
      calls.push([sceneId, options]);
      return reply;
    }),
  };
}

function okResult(over: Partial<PerformanceDeckRenderResult> = {}): PerformanceDeckRenderResult {
  return {
    success: true,
    outputPath: '/cache/scene_s1_nonorm_nolimit_trim-0.3.wav',
    durationSeconds: 15.48,
    fileSizeBytes: 100,
    peakDb: 1.7,
    rmsDb: -12,
    clippedSamplesBefore: 0,
    peakLimitApplied: false,
    appliedTrimDb: -2.0,
    missingSourceFiles: [],
    ...over,
  };
}

describe('eval/mix-honest-v1 — the request', () => {
  it('sends faders/pans as authored, NO normalise, NO limiter, trim-to-ceiling at the engine ceiling, the plugin-restore flags', () => {
    expect(honestMixRenderOptions(GEOMETRY)).toEqual({
      sampleRate: 48000,
      bpm: 124,
      loopBars: 8,
      timeSigNumerator: 4,
      timeSigDenominator: 4,
      restorePluginState: true,
      initDelayMs: 500,
      pumpMessageLoop: true,
      messageLoopMs: 300,
      normaliseByRMS: false,
      peakLimitEnabled: false,
      peakLimitCeilingDb: -0.3,
      trimToCeiling: true,
      endAllowanceSeconds: 0,
    });
    const opts = honestMixRenderOptions(GEOMETRY);
    expect(opts).not.toHaveProperty('neutralizeVolume');
    expect(opts).not.toHaveProperty('neutralizePan');
    expect(HONEST_TRIM_CEILING_DB).toBe(-0.3);
  });

  it('carries the meter and a track filter', () => {
    expect(honestMixRenderOptions({ ...GEOMETRY, timeSignature: '7/8' }, ['1042'])).toMatchObject({
      timeSigNumerator: 7,
      timeSigDenominator: 8,
      trackIds: ['1042'],
    });
    expect(honestMixRenderOptions(GEOMETRY, [])).not.toHaveProperty('trackIds');
  });

  it('eval/stems-honest-v1 IS the arranger stem recipe', () => {
    expect(EVAL_STEMS_HONEST_RECIPE).toBe('eval/stems-honest-v1');
    expect(EVAL_STEMS_HONEST_RECIPE_TAG).toBe(ARRANGER_STEM_RECIPE);
    expect(EVAL_MIX_HONEST_RECIPE).toBe('eval/mix-honest-v1');
  });
});

describe('eval/mix-honest-v1 — the reply', () => {
  it('renders the scene by its DB id and reports the TRUE pre-trim peak and the applied trim', async () => {
    const engine = engineReplying({ ok: true, data: okResult() });
    const outcome = await renderHonestMix(engine, { sceneId: 'scene-uuid', geometry: GEOMETRY });
    expect(engine.calls).toEqual([['scene-uuid', honestMixRenderOptions(GEOMETRY)]]);
    expect(outcome).toEqual({
      ok: true,
      recipe: 'eval/mix-honest-v1',
      outputPath: '/cache/scene_s1_nonorm_nolimit_trim-0.3.wav',
      preTrimPeakDb: 1.7,
      appliedTrimDb: -2,
      durationSeconds: 15.48,
      warnings: [],
      options: honestMixRenderOptions(GEOMETRY),
    });
  });

  it('an engine that predates trim reporting (no appliedTrimDb) cannot render honestly → unsupported', async () => {
    const data = okResult();
    delete (data as Partial<PerformanceDeckRenderResult>).appliedTrimDb;
    const outcome = await renderHonestMix(engineReplying({ ok: true, data }), { sceneId: 's', geometry: GEOMETRY });
    expect(outcome).toMatchObject({ ok: false, status: 'unsupported', reason: expect.stringContaining('appliedTrimDb') });
  });

  it('no peak in the reply → unsupported; METHOD_NOT_FOUND → unsupported', async () => {
    const noPeak = okResult();
    delete (noPeak as Partial<PerformanceDeckRenderResult>).peakDb;
    expect(await renderHonestMix(engineReplying({ ok: true, data: noPeak }), { sceneId: 's', geometry: GEOMETRY })).toMatchObject({
      ok: false,
      status: 'unsupported',
    });
    expect(
      await renderHonestMix(engineReplying({ ok: false, error: 'Method not found', errorCode: 'METHOD_NOT_FOUND' }), { sceneId: 's', geometry: GEOMETRY })
    ).toMatchObject({ ok: false, status: 'unsupported', errorCode: 'METHOD_NOT_FOUND' });
  });

  it('a refused or failed render is an error (retryable carried); a throw never escapes', async () => {
    const refused = await renderHonestMix(
      engineReplying({
        ok: true,
        data: okResult({ success: false, outputPath: '', errorMessage: 'silenced', errorCode: 'RENDER_SANDBOX_SILENCED', retryable: true }),
      }),
      { sceneId: 's', geometry: GEOMETRY }
    );
    expect(refused).toEqual({ ok: false, status: 'error', reason: 'render failed: silenced', errorCode: 'RENDER_SANDBOX_SILENCED', retryable: true });
    expect(await renderHonestMix(engineReplying({ ok: false, error: 'timeout', errorCode: 'RPC_TIMEOUT' }), { sceneId: 's', geometry: GEOMETRY })).toEqual({
      ok: false,
      status: 'error',
      reason: 'render failed: timeout',
      errorCode: 'RPC_TIMEOUT',
    });
    const throwing: HonestRenderEngine = {
      sceneRenderOnly: jest.fn(async () => {
        throw new Error('socket closed');
      }),
    };
    expect(await renderHonestMix(throwing, { sceneId: 's', geometry: GEOMETRY })).toMatchObject({ ok: false, status: 'error', reason: expect.stringContaining('socket closed') });
  });

  it('clips left out for a missing file are a warning', async () => {
    const outcome = await renderHonestMix(engineReplying({ ok: true, data: okResult({ missingSourceFiles: ['/a.wav'] }) }), {
      sceneId: 's',
      geometry: GEOMETRY,
    });
    expect(outcome).toMatchObject({ ok: true, warnings: [expect.stringContaining('/a.wav')] });
  });
});
