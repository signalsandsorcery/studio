/**
 * S-389: the honest eval render recipes — what the goal verifier listens to.
 *
 * `eval/mix-honest-v1`: the scene (or one track) as AUTHORED — faders, pans and alt-track picks as the
 * user left them — with NO RMS normalisation and NO limiter. Every preview path today renders with
 * the engine defaults (normalise to -14 dBFS RMS + brick-wall limiter at -0.3 dBFS,
 * sas-audio-engine/src/SceneRenderer.h:160-161,171-172), which makes loudness meaningless and lets
 * clipping NEVER be seen. Here the engine's float intermediate is converted transparently, then
 * trim-to-ceiling applies one pure linear gain if (and only if) the true peak exceeds the ceiling, so
 * the 24-bit write cannot hard-clip. The engine reports the gain (`appliedTrimDb` <= 0) and the TRUE
 * pre-trim float peak (`peakDb`), SceneRenderer.cpp:1313-1366 — so analysis un-trims exactly
 * (a pure gain shifts LUFS / peaks by exactly that many dB) and clipping can finally fire.
 *
 * `eval/stems-honest-v1`: the existing arranger stem recipe (ARRANGER_STEM_RECIPE: fader- and
 * pan-neutral, no normalise, no limiter, trim-to-ceiling, cyclic) — stems are read from the
 * `layer_stems` rows that recipe already caches; no new stem path.
 *
 * Feature detection: an engine that predates trim reporting (no numeric `appliedTrimDb` / `peakDb` in
 * the reply) cannot produce an honest render → `unsupported`; so does `METHOD_NOT_FOUND`.
 */

import type {
  PerformanceDeckRenderOptions,
  PerformanceDeckRenderResult,
} from '../../../audio-engine/engine-client';
import type { BridgeResult } from '../../../audio-engine/bridge-interface';
import {
  EVAL_MIX_HONEST_RECIPE,
  EVAL_STEMS_HONEST_RECIPE,
} from '../../../shared/types/measurement.types';
import { tryParseTimeSignature } from '../../../shared/utils/time-signature';
import { ARRANGER_STEM_RECIPE } from '../arranger/arranger-stem-recipe';
import { PER_LAYER_RENDER_OPTIONS } from '../layer-render-service';

export { EVAL_MIX_HONEST_RECIPE, EVAL_STEMS_HONEST_RECIPE };

/**
 * The trim ceiling of the honest mix (a recipe parameter, not a verdict threshold): the engine's own
 * default ceiling (SceneRenderer.h:172 `peakLimitCeilingDb = -0.3f`, = SimpleLoopPlayer's limiter),
 * the value the arranger stem recipe and track freeze trim to. Changing it is a new recipe version.
 */
export const HONEST_TRIM_CEILING_DB = -0.3;

/** The `layer_stems.render_recipe` tag `eval/stems-honest-v1` reads. */
export const EVAL_STEMS_HONEST_RECIPE_TAG = ARRANGER_STEM_RECIPE;

/** The scene geometry + device rate an honest render runs at. */
export interface HonestRenderGeometry {
  bpm: number;
  bars: number;
  /** "N/D". */
  timeSignature: string;
  sampleRate: number;
}

/**
 * The exact `scene.renderOnly` options of `eval/mix-honest-v1`. `trackIds` narrows it to one track
 * (the C++ filter) or carries the alt-track one-per-group filter for a whole scene.
 */
export function honestMixRenderOptions(geometry: HonestRenderGeometry, trackIds?: readonly string[]): PerformanceDeckRenderOptions {
  const meter = tryParseTimeSignature(geometry.timeSignature);
  return {
    sampleRate: geometry.sampleRate,
    bpm: geometry.bpm,
    loopBars: geometry.bars,
    ...(meter ? { timeSigNumerator: meter.num, timeSigDenominator: meter.den } : {}),
    ...PER_LAYER_RENDER_OPTIONS,
    normaliseByRMS: false,
    peakLimitEnabled: false,
    peakLimitCeilingDb: HONEST_TRIM_CEILING_DB,
    trimToCeiling: true,
    endAllowanceSeconds: 0,
    ...(trackIds && trackIds.length > 0 ? { trackIds: [...trackIds] } : {}),
  };
}

/** The slice of the engine an honest render needs. */
export interface HonestRenderEngine {
  sceneRenderOnly(sceneId: string, options?: PerformanceDeckRenderOptions): Promise<BridgeResult<PerformanceDeckRenderResult>>;
}

export interface HonestRenderRequest {
  /** The scene's DB id (the engine folder name). */
  sceneId: string;
  geometry: HonestRenderGeometry;
  trackIds?: readonly string[];
}

export interface HonestRenderSuccess {
  ok: true;
  recipe: typeof EVAL_MIX_HONEST_RECIPE;
  outputPath: string;
  /** The TRUE pre-trim float peak (dBFS; may exceed 0). */
  preTrimPeakDb: number;
  /** The pure gain the engine applied (<= 0; 0 = untouched). Analysis subtracts it to un-trim. */
  appliedTrimDb: number;
  durationSeconds: number;
  /** Non-fatal caveats (clips left out because their file is missing). */
  warnings: string[];
  /** The options sent, for the record. */
  options: PerformanceDeckRenderOptions;
  /** S-643: the engine core's scene basis of the render's snapshot (the measurement's content hash on a core project). */
  basis?: string;
}

export interface HonestRenderFailure {
  ok: false;
  status: 'unsupported' | 'error';
  reason: string;
  errorCode?: string;
  retryable?: boolean;
}

export type HonestRenderOutcome = HonestRenderSuccess | HonestRenderFailure;

/** Render `eval/mix-honest-v1`. Never throws. */
export async function renderHonestMix(engine: HonestRenderEngine, request: HonestRenderRequest): Promise<HonestRenderOutcome> {
  // The device rate, never the engine's 44.1 kHz default (the 2026-09-05 incident; guarded by
  // render-call-sites-sample-rate.test.ts).
  const { sampleRate } = request.geometry;
  const options = honestMixRenderOptions({ ...request.geometry, sampleRate }, request.trackIds);
  let reply: BridgeResult<PerformanceDeckRenderResult>;
  try {
    reply = await engine.sceneRenderOnly(request.sceneId, options);
  } catch (err) {
    return { ok: false, status: 'error', reason: `render failed: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!reply.ok || !reply.data) {
    if (reply.errorCode === 'METHOD_NOT_FOUND') {
      return { ok: false, status: 'unsupported', reason: 'this engine has no scene.renderOnly', errorCode: reply.errorCode };
    }
    return {
      ok: false,
      status: 'error',
      reason: `render failed: ${reply.error ?? 'engine did not answer'}`,
      ...(reply.errorCode ? { errorCode: reply.errorCode } : {}),
    };
  }
  const data = reply.data;
  if (data.success !== true || !data.outputPath) {
    return {
      ok: false,
      status: 'error',
      reason: `render failed: ${data.errorMessage ?? data.error ?? 'engine reported failure'}`,
      ...(data.errorCode ? { errorCode: data.errorCode } : {}),
      ...(data.retryable ? { retryable: true } : {}),
    };
  }
  if (typeof data.appliedTrimDb !== 'number' || !Number.isFinite(data.appliedTrimDb)) {
    return {
      ok: false,
      status: 'unsupported',
      reason:
        'the engine did not report appliedTrimDb: it predates trim-to-ceiling reporting, so the render cannot be un-trimmed and is not honest',
    };
  }
  if (typeof data.peakDb !== 'number' || !Number.isFinite(data.peakDb)) {
    return { ok: false, status: 'unsupported', reason: 'the engine did not report the render peak (peakDb)' };
  }
  const missing = data.missingSourceFiles ?? [];
  return {
    ok: true,
    recipe: EVAL_MIX_HONEST_RECIPE,
    outputPath: data.outputPath,
    preTrimPeakDb: data.peakDb,
    appliedTrimDb: data.appliedTrimDb,
    durationSeconds: data.durationSeconds,
    warnings:
      missing.length > 0
        ? [`${missing.length} clip(s) left out of the render — audio file missing on disk: ${missing.join(', ')}`]
        : [],
    options,
    ...(typeof data.basis === 'string' ? { basis: data.basis } : {}),
  };
}
