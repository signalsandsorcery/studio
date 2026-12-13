/**
 * WAV mastering chain — applied as a destructive post-render pass on top of
 * a legacy-engine-rendered scene WAV. The C++ scene renderer has already
 * normalized the source to roughly -14 dBFS RMS and brick-limited it at
 * -0.3 dBFS, so this stage does NOT do automatic loudness normalization
 * (that would double-normalize). It applies user-specified gain plus the
 * mastering chain in fixed order:
 *
 *   1. user gain (linear multiply)
 *   2. (future) compressor / EQ / saturation slot here
 *   3. brick-wall limiter (soft-knee tanh, capped strictly below ceiling)
 *
 * The limiter shape mirrors `wav-normalize.ts:SOFT_KNEE_FACTOR` so the
 * audible character matches the transition pipeline's master limiter.
 *
 * Why a separate primitive (vs reusing `normalizeAndLimitWav`):
 *   - That function bakes in auto-gain toward an RMS target, which would
 *     fight the C++ pre-pass. Disabling auto-gain via target-tuning is
 *     fragile; better to ship a primitive that does exactly what scene
 *     mastering needs.
 *   - Keeps the future processor chain (compressor, etc.) in one place
 *     without polluting the transition pipeline's normalization.
 *
 * In-place safe: `inputPath === outputPath` is fine.
 */

import * as fs from 'fs/promises';

import { decodePcm, encodePcm, linearToDb, readWavInfo, writeWav } from './wav-internals';

export interface MasteringLimiterOptions {
  enabled: boolean;
  /** Brick-wall ceiling in dBFS. Typical: -0.3. */
  ceilingDbfs: number;
  /**
   * Knee location as a fraction of the ceiling (linear amplitude). 0.9
   * matches `wav-normalize.SOFT_KNEE_FACTOR` so transition + scene
   * limiters share character. Must be in (0, 1].
   */
  softKneeFactor: number;
}

export interface ApplyMasteringChainOptions {
  /**
   * User trim applied before the limiter. Range checked by the caller —
   * the primitive accepts any finite number and lets the limiter catch
   * overs. Negative values attenuate; positive values boost.
   */
  gainDb: number;
  limiter: MasteringLimiterOptions;
}

export interface ApplyMasteringChainResult {
  /** True (absolute-max) peak of the input in dBFS. */
  peakBeforeDbfs: number;
  /** True peak of the output in dBFS — strictly below `ceilingDbfs`. */
  peakAfterDbfs: number;
  /** RMS of the input in dBFS. */
  rmsBeforeDbfs: number;
  /** RMS of the output in dBFS. */
  rmsAfterDbfs: number;
  /** Total scalar gain actually applied (== `gainDb` when limiter doesn't engage). */
  appliedGainDb: number;
  /**
   * Count of samples whose absolute value crossed the soft-knee threshold
   * (i.e. were shaped by the tanh limiter). Non-zero is normal on
   * percussive sources or aggressive boosts; the output is bounded
   * regardless. Useful diagnostics for the UI.
   */
  clampedSampleCount: number;
  /** True iff the input contained no non-zero samples (copy-unchanged path). */
  wasSilent: boolean;
}

/**
 * Apply a mastering chain (gain + brick-wall limiter) to an integer-PCM
 * WAV file. See module header for the chain order and design rationale.
 *
 * The limiter math (when enabled) — for samples above the knee threshold
 * `t` with above-threshold range `r = ceiling - t`:
 *   out = sign(x) * (t + r * tanh((|x| - t) / r))
 * Properties: continuous + smooth at |x|=t, |out| < ceiling for all
 * finite x (tanh asymptotes), peak strictly bounded.
 */
export async function applyMasteringChain(
  inputPath: string,
  outputPath: string,
  opts: ApplyMasteringChainOptions,
): Promise<ApplyMasteringChainResult> {
  if (!Number.isFinite(opts.gainDb)) {
    throw new Error(`applyMasteringChain: gainDb must be finite, got ${opts.gainDb}`);
  }
  if (
    opts.limiter.enabled &&
    (!Number.isFinite(opts.limiter.ceilingDbfs) ||
      !Number.isFinite(opts.limiter.softKneeFactor) ||
      opts.limiter.softKneeFactor <= 0 ||
      opts.limiter.softKneeFactor > 1)
  ) {
    throw new Error(
      `applyMasteringChain: invalid limiter options ${JSON.stringify(opts.limiter)}`,
    );
  }

  const { buffer, info } = await readWavInfo(inputPath);

  if (info.audioFormat !== 0x0001 && info.audioFormat !== 0xfffe) {
    throw new Error(
      `applyMasteringChain: unsupported audio format 0x${info.audioFormat.toString(16)} (only PCM / WAVE_FORMAT_EXTENSIBLE)`,
    );
  }

  const samples = decodePcm(buffer, info);

  // Pass 1 — measure pre-process peak + RMS.
  let peakBefore = 0;
  let sumSquaresBefore = 0;
  for (let i = 0; i < samples.length; i++) {
    const abs = Math.abs(samples[i]);
    if (abs > peakBefore) peakBefore = abs;
    sumSquaresBefore += samples[i] * samples[i];
  }
  const rmsBefore = samples.length > 0 ? Math.sqrt(sumSquaresBefore / samples.length) : 0;

  // Pure silence — copy unchanged. Avoids a /0 in the diagnostics math
  // and matches `normalizeAndLimitWav`'s semantics.
  if (peakBefore === 0 || samples.length === 0) {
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

  const gain = opts.gainDb === 0 ? 1 : Math.pow(10, opts.gainDb / 20);
  const limiterEnabled = opts.limiter.enabled;
  const ceilingLinear = limiterEnabled ? Math.pow(10, opts.limiter.ceilingDbfs / 20) : 1;
  const softKneeThreshold = limiterEnabled ? ceilingLinear * opts.limiter.softKneeFactor : 1;
  const kneeRange = limiterEnabled ? ceilingLinear - softKneeThreshold : 0;

  // Pass 2 — apply gain and (optional) soft-knee brick limiter.
  let clampedSampleCount = 0;
  let peakAfter = 0;
  let sumSquaresAfter = 0;
  for (let i = 0; i < samples.length; i++) {
    const raw = samples[i] * gain;
    const absRaw = Math.abs(raw);
    let s: number;
    if (!limiterEnabled || absRaw <= softKneeThreshold) {
      // Below the knee (or limiter disabled) — pass through. The
      // encoder's int-clamp at write time still catches an out-of-range
      // value, but with limiter disabled that is a hard clip rather
      // than a tanh-shaped overflow.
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
    peakBeforeDbfs: linearToDb(peakBefore),
    peakAfterDbfs: linearToDb(peakAfter),
    rmsBeforeDbfs: linearToDb(rmsBefore),
    rmsAfterDbfs: linearToDb(rmsAfter),
    appliedGainDb: opts.gainDb,
    clampedSampleCount,
    wasSilent: false,
  };
}
