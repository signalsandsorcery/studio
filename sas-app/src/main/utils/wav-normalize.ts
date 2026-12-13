/**
 * WAV post-mix normalize + brick-wall limit.
 *
 * Brings a mixed transition WAV to loudness parity with scene renders.
 * Scene renders (C++ SceneRenderer) normalize their intermediate to
 * -14 dBFS RMS during the legacy engine's render pass, then clamp anything above
 * -0.3 dBFS in a post-pass (see `sas-audio-engine/src/SceneRenderer.cpp`
 * `applyPeakLimitingToFile`). The v1 transition pipeline arithmetic-
 * averages N lane WAVs which divides amplitude; without this step a
 * transition mixed from N normalized stems ends up ~6-12 dB below any
 * single scene, producing an audible dB drop on loop-b.
 *
 * This utility applies the same treatment in one in-place pass:
 *   1. Measure peak + RMS of the input; also bucket abs samples into a
 *      4096-bin histogram so we can compute a high-percentile peak.
 *   2. Compute a scalar gain that EITHER pushes RMS to the target OR
 *      brings the P99.5 peak to the ceiling, whichever is more
 *      restrictive. Using the P99.5 peak (instead of the absolute max)
 *      prevents one or two drum transients from locking the gain stage
 *      below the RMS target — a common failure mode when a sparse
 *      transition has far fewer concurrent layers than its neighbouring
 *      scenes. The true max still reports in `peakBeforeDbfs` for
 *      diagnostics.
 *   3. Cap the gain at `MAX_AUTO_GAIN_DB` (+18 dB) so a near-silent mix
 *      doesn't get pushed into obvious distortion.
 *   4. Apply an optional user `postGainDb` trim (from the plan's
 *      `master_gain_db`) on top of the automatic gain. The brick-wall
 *      clamp still catches overs from an aggressive user boost.
 *   5. Apply gain and a tanh soft-knee limiter: samples below the knee
 *      (default 90% of ceiling, ~0.9 dB) pass through unchanged; samples
 *      above the knee smoothly asymptote toward the ceiling so an
 *      aggressive user trim rounds off transients instead of flat-
 *      topping them. Output is strictly bounded by ceiling (tanh never
 *      reaches its asymptote). This is louder-sounding and less
 *      distorted than the C++ scene renderer's `std::clamp()` post-pass,
 *      but the RMS target + ceiling pair remain identical so scene /
 *      transition loudness parity is preserved.
 *   6. Re-encode at the input's bit depth and preserve its fmt chunk
 *      verbatim (so vanilla PCM vs WAVE_FORMAT_EXTENSIBLE survives
 *      round-trip unchanged).
 */

import * as fs from 'fs/promises';

import { decodePcm, encodePcm, linearToDb, readWavInfo, writeWav } from './wav-internals';

/**
 * Target RMS in dBFS. Matches `SceneRenderer.h:92` `normaliseToLevelDb`.
 * Changing this drifts transition loudness relative to scenes — keep in
 * sync with the C++ default.
 */
export const DEFAULT_TARGET_RMS_DBFS = -14.0;

/**
 * Peak ceiling in dBFS. Matches `SceneRenderer.h:103` `peakLimitCeilingDb`.
 * Linear value = 10^(-0.3/20) ≈ 0.966051.
 */
export const DEFAULT_CEILING_DBFS = -0.3;

/**
 * Percentile (0..1) used to compute the peak used for the gain-toward-
 * ceiling calculation. Values below 1 let the top N% of samples
 * (transients) clamp into the ceiling in exchange for the rest of the
 * mix reaching the RMS target. 0.995 empirically puts 0.5% of samples at
 * risk of clipping — enough to tame an isolated drum transient, too few
 * to be audible on a percussive source.
 */
export const PEAK_PERCENTILE_FOR_GAIN = 0.995;

/**
 * Bucket count for the abs-sample histogram. 4096 bins over [0, 1] gives
 * ~0.0244% resolution on peak — finer than the 16-bit quantization step.
 */
const HISTOGRAM_BINS = 4096;

/**
 * Safety cap on the automatically computed gain. A nearly-silent mix
 * should not be boosted into obvious quantization noise just to chase
 * the RMS target; 18 dB is a generous envelope around the typical 6–12
 * dB boost a transition needs to match scene loudness.
 */
export const MAX_AUTO_GAIN_DB = 18;

/**
 * Fraction of the ceiling below which samples pass through unchanged.
 * A value of 0.9 places the knee ~0.9 dB below the ceiling on linear
 * amplitude (knee = -1.2 dBFS when ceiling = -0.3 dBFS). Inside this
 * band the limiter is transparent; above it, the tanh soft-knee takes
 * over. Tuned by ear on percussive transitions: lower values catch
 * more transients but dull the tone; higher values are more
 * transparent but allow softer peaks closer to the ceiling.
 */
export const SOFT_KNEE_FACTOR = 0.9;

export interface NormalizeAndLimitOptions {
  targetRmsDbfs: number;
  ceilingDbfs: number;
  /**
   * User-provided dB trim applied on top of the automatic gain, before
   * the brick-wall clamp. Sourced from `plan.ab.master_gain_db`. Positive
   * values push toward the ceiling (more may clamp); negative values pull
   * away from it. Omit or pass 0 for no trim.
   */
  postGainDb: number;
}

export interface NormalizeAndLimitResult {
  /** True (absolute-max) peak level of the input in dBFS (pre-gain). */
  peakBeforeDbfs: number;
  /** Peak level of the output in dBFS (post-gain, post-clamp). */
  peakAfterDbfs: number;
  /** RMS level of the input in dBFS. */
  rmsBeforeDbfs: number;
  /** RMS level of the output in dBFS. */
  rmsAfterDbfs: number;
  /**
   * Total scalar gain applied, in dB (negative = attenuation). Includes
   * both the automatic gain toward the RMS/ceiling target AND the user
   * `postGainDb` trim.
   */
  appliedGainDb: number;
  /**
   * Count of samples whose absolute value crossed into the soft-knee
   * region (i.e. were shaped by the tanh limiter, not a hard clamp).
   * A non-zero value is expected and benign when the trim is aggressive
   * or the mix is transient-heavy; it does NOT indicate digital
   * clipping of the output. Useful for diagnostics ("how much of the
   * signal went through the limiter").
   */
  clampedSampleCount: number;
  /** True iff the input contained no non-zero samples (copy-unchanged path). */
  wasSilent: boolean;
}

/**
 * Normalize an integer-PCM WAV to a target RMS level with a tanh
 * soft-knee limiter at the ceiling. Output is strictly bounded by
 * `ceilingDbfs` — no sample reaches it (asymptotic). In-place safe
 * (inputPath === outputPath is fine).
 */
export async function normalizeAndLimitWav(
  inputPath: string,
  outputPath: string,
  opts?: Partial<NormalizeAndLimitOptions>,
): Promise<NormalizeAndLimitResult> {
  const targetRmsDbfs = opts?.targetRmsDbfs ?? DEFAULT_TARGET_RMS_DBFS;
  const ceilingDbfs = opts?.ceilingDbfs ?? DEFAULT_CEILING_DBFS;
  const postGainDb = opts?.postGainDb ?? 0;

  const { buffer, info } = await readWavInfo(inputPath);

  // Only integer PCM is supported for v1 (matches what the scene
  // renderer emits and what wav-mix produces). Float inputs would need
  // a different decode path; gate explicitly rather than emit nonsense.
  if (info.audioFormat !== 0x0001 && info.audioFormat !== 0xfffe) {
    throw new Error(
      `normalizeAndLimitWav: unsupported audio format 0x${info.audioFormat.toString(16)} (only PCM / WAVE_FORMAT_EXTENSIBLE)`,
    );
  }

  const samples = decodePcm(buffer, info);

  // Pass 1 — measure true max peak, RMS sum-of-squares, and an abs-value
  // histogram for the high-percentile peak.
  let peakBeforeTrue = 0;
  let sumSquares = 0;
  const hist = new Uint32Array(HISTOGRAM_BINS);
  for (let i = 0; i < samples.length; i++) {
    const abs = Math.abs(samples[i]);
    if (abs > peakBeforeTrue) peakBeforeTrue = abs;
    sumSquares += samples[i] * samples[i];
    // Bin index clamped to [0, HISTOGRAM_BINS - 1]. Samples at exactly
    // 1.0 (full-scale) land in the last bin; integer-PCM decode never
    // exceeds 1.0 so the clamp is belt-and-braces.
    let bin = (abs * HISTOGRAM_BINS) | 0;
    if (bin >= HISTOGRAM_BINS) bin = HISTOGRAM_BINS - 1;
    hist[bin]++;
  }
  const rmsBefore = samples.length > 0 ? Math.sqrt(sumSquares / samples.length) : 0;

  // Pure silence — copy input to output unchanged (no division, no gain).
  if (peakBeforeTrue === 0 || rmsBefore === 0) {
    if (inputPath !== outputPath) {
      await fs.copyFile(inputPath, outputPath);
    }
    return {
      peakBeforeDbfs: -140,
      peakAfterDbfs: -140,
      rmsBeforeDbfs: -140,
      rmsAfterDbfs: -140,
      appliedGainDb: 0,
      clampedSampleCount: 0,
      wasSilent: true,
    };
  }

  // P99.5 peak — walk the histogram from the top down until we've
  // counted the samples that sit above the percentile threshold. We use
  // the upper edge of that bin as the peak for gain math so we can't
  // over-count; this slightly prefers the conservative side (smaller
  // gain, fewer clamped samples).
  const samplesAbovePercentile = Math.max(
    1,
    Math.ceil(samples.length * (1 - PEAK_PERCENTILE_FOR_GAIN)),
  );
  let cumulativeAbove = 0;
  let peakBin = 0;
  for (let b = HISTOGRAM_BINS - 1; b >= 0; b--) {
    cumulativeAbove += hist[b];
    if (cumulativeAbove >= samplesAbovePercentile) {
      peakBin = b;
      break;
    }
  }
  // Upper edge of the selected bin. Bounded by the true max so pure
  // sine inputs (where all samples sit in top-few bins) don't report a
  // peakForGain above the true max.
  const peakForGain = Math.min(peakBeforeTrue, (peakBin + 1) / HISTOGRAM_BINS);

  const targetRmsLinear = Math.pow(10, targetRmsDbfs / 20);
  const ceilingLinear = Math.pow(10, ceilingDbfs / 20);

  // Whichever gain is more restrictive wins. For a quiet mix, gainForRms
  // is usually lower (boosts toward target); for a loud mix, gainForPeak
  // dominates (attenuates toward ceiling). The peak used here is P99.5,
  // not the absolute max, so an isolated transient can't lock the gain
  // stage below the RMS target.
  const gainForRms = targetRmsLinear / rmsBefore;
  const gainForPeak = ceilingLinear / peakForGain;
  let autoGain = Math.min(gainForRms, gainForPeak);

  // Cap the automatic gain so a near-silent mix doesn't get pushed into
  // obvious distortion. Users can still reach louder via `postGainDb`
  // if they really want to.
  const maxAutoGainLinear = Math.pow(10, MAX_AUTO_GAIN_DB / 20);
  if (autoGain > maxAutoGainLinear) autoGain = maxAutoGainLinear;

  // User trim from plan.ab.master_gain_db. Applied multiplicatively on
  // top of the automatic gain, before the brick-wall clamp.
  const postGainLinear = postGainDb === 0 ? 1 : Math.pow(10, postGainDb / 20);
  const gain = autoGain * postGainLinear;

  // Pass 2 — apply gain and a tanh soft-knee limiter. Below the knee
  // threshold the sample passes through unchanged; above it, a tanh
  // shapes the excess so the absolute value asymptotes toward (but
  // never reaches) the ceiling. `clampedSampleCount` counts samples
  // that entered the soft-knee region.
  //
  // Math: above threshold `t` with "above-threshold range" `r = ceiling - t`,
  //       out = sign(x) * (t + r * tanh((|x| - t) / r))
  // Properties:
  //   - continuous at |x| = t (both sides equal t).
  //   - first derivative continuous at |x| = t (tanh' (0) = 1).
  //   - |out| < ceiling for all finite x (tanh asymptotes).
  const softKneeThreshold = ceilingLinear * SOFT_KNEE_FACTOR;
  const kneeRange = ceilingLinear - softKneeThreshold;
  let clampedSampleCount = 0;
  let peakAfter = 0;
  let sumSquaresAfter = 0;
  for (let i = 0; i < samples.length; i++) {
    const raw = samples[i] * gain;
    const absRaw = Math.abs(raw);
    let s: number;
    if (absRaw <= softKneeThreshold) {
      s = raw;
    } else {
      const excess = absRaw - softKneeThreshold;
      const softenedAbs = softKneeThreshold + kneeRange * Math.tanh(excess / kneeRange);
      s = raw >= 0 ? softenedAbs : -softenedAbs;
      clampedSampleCount++;
    }
    samples[i] = s;
    const absS = Math.abs(s);
    if (absS > peakAfter) peakAfter = absS;
    sumSquaresAfter += s * s;
  }
  const rmsAfter = Math.sqrt(sumSquaresAfter / samples.length);

  const pcm = encodePcm(samples, info.bitDepth);
  await writeWav(outputPath, info.formatChunk, pcm);

  return {
    peakBeforeDbfs: linearToDb(peakBeforeTrue),
    peakAfterDbfs: linearToDb(peakAfter),
    rmsBeforeDbfs: linearToDb(rmsBefore),
    rmsAfterDbfs: linearToDb(rmsAfter),
    appliedGainDb: linearToDb(gain),
    clampedSampleCount,
    wasSilent: false,
  };
}
