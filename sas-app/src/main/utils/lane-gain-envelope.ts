/**
 * Lane gain envelope — applies time-varying gain `LaneProcessor`s to a
 * fully-assembled transition lane WAV, in place.
 *
 * This is the keystone of the "convincing transitions" work: it turns the
 * lane-level `processors` (equal-power crossfades, full-band level ramps)
 * declared on a `TransitionLane` into a sample-accurate gain envelope applied
 * to the lane's WAV before mixing. Paired with the equal-power summing mixer
 * (`mixWavs` `mode: 'sum'`), two complementary fades (A: 1→0, B: 0→1) preserve
 * perceived loudness across an overlap — the DJ crossfade — instead of the
 * amplitude-diluting average mix.
 *
 * Scope (Phase 1):
 *  - `equal_power_fade` — fully rendered (linear / equal_power / exp curves).
 *  - `band_gain` with `band: 'full'` — fully rendered (level ramp in dB).
 *  - `band_gain` with a band-limited band, and `filter_sweep` — SKIPPED with a
 *    logged warning. Those need the C++ biquad/filter pass and land in a later
 *    phase; skipping (rather than failing) means a plan carrying them still
 *    renders, just without that processor.
 *
 * Slot → sample math mirrors the render service's silence generator:
 * `samplesPerBeat = round((60 / bpm) * sampleRate)`, slots are quarter-beats
 * in 4/4 (the v1 transition meter). A processor's span is clamped to the
 * lane's actual frame count, so a ±1-sample drift between a chop's true length
 * and `slot * samplesPerBeat` only nudges a fade boundary by a sample
 * (inaudible).
 *
 * Reuses the shared integer-PCM helpers in `wav-internals.ts` (the same ones
 * `wav-normalize.ts` uses) — 16/24/32-bit, mono or stereo, fmt chunk preserved.
 */

import { decodePcm, encodePcm, readWavInfo, writeWav } from './wav-internals';
import { PROCESSOR_CURVES } from '../../shared/types/transition-plan.types';
import type { LaneProcessor, ProcessorCurve } from '../../shared/types/transition-plan.types';

export interface ApplyLaneProcessorsArgs {
  /** Absolute path to the assembled lane WAV. Rewritten in place. */
  wavPath: string;
  /** Lane processors (from `TransitionLane.processors`). */
  processors: LaneProcessor[];
  /** BPM for slot→sample conversion (the plan's `ab.bpm`). */
  bpm: number;
}

export interface ApplyLaneProcessorsResult {
  /** Count of processors actually applied to the gain envelope. */
  applied: number;
  /** Count skipped (band-limited / filter_sweep — not yet renderable). */
  skipped: number;
}

/** dB anchor for a gain of 0 in exp/dB interpolation (≈ silence). */
const DB_FLOOR = -60;

function dbToLinear(db: number): number {
  return Math.pow(10, db / 20);
}

function linToDbFloored(linear: number): number {
  if (linear <= 0) return DB_FLOOR;
  return Math.max(DB_FLOOR, 20 * Math.log10(linear));
}

/**
 * Interpolated gain at fractional position `t` ∈ [0,1] between two linear
 * gains, per the curve. For `equal_power`, `from·cos + to·sin` yields the
 * cosine taper for a (1→0) fade and the sine taper for a (0→1) fade, so a
 * complementary pair sums to constant power.
 */
function curveGain(from: number, to: number, t: number, curve: ProcessorCurve): number {
  if (curve === 'equal_power') {
    return from * Math.cos((t * Math.PI) / 2) + to * Math.sin((t * Math.PI) / 2);
  }
  if (curve === 'exp') {
    const fromDb = linToDbFloored(from);
    const toDb = linToDbFloored(to);
    return dbToLinear(fromDb + (toDb - fromDb) * t);
  }
  // linear (default)
  return from + (to - from) * t;
}

/**
 * Multiply a per-frame gain buffer by one ramp segment. Holds `fromLin`
 * before the span and `toLin` after it (so a fade-out to 0 stays silent, a
 * fade-in to 1 stays full, and sequential processors compose into one
 * envelope).
 */
function multiplyGainRamp(
  gain: Float64Array,
  frames: number,
  samplesPerBeat: number,
  startSlot: number,
  endSlot: number,
  fromLin: number,
  toLin: number,
  curve: ProcessorCurve,
): void {
  const startFrame = Math.max(0, Math.min(frames, Math.round(startSlot * samplesPerBeat)));
  const endFrame = Math.max(0, Math.min(frames, Math.round(endSlot * samplesPerBeat)));

  // Hold fromLin before the span.
  for (let f = 0; f < startFrame; f++) gain[f] *= fromLin;

  // Ramp across the span.
  const span = endFrame - startFrame;
  if (span > 0) {
    for (let f = startFrame; f < endFrame; f++) {
      const t = (f - startFrame) / span;
      gain[f] *= curveGain(fromLin, toLin, t, curve);
    }
  }

  // Hold toLin after the span.
  for (let f = endFrame; f < frames; f++) gain[f] *= toLin;
}

/**
 * Apply gain-shaping lane processors to `wavPath` in place. No-op (returns
 * `{ applied: 0, skipped: 0 }`) when `processors` is empty. Throws only on
 * I/O / decode errors (malformed WAV); unsupported processor kinds are
 * skipped, not thrown.
 */
export async function applyLaneProcessors(
  args: ApplyLaneProcessorsArgs,
): Promise<ApplyLaneProcessorsResult> {
  const { wavPath, processors, bpm } = args;
  if (!processors || processors.length === 0) return { applied: 0, skipped: 0 };

  const { buffer, info } = await readWavInfo(wavPath);
  const samples = decodePcm(buffer, info); // interleaved Float64 in [-1, 1)
  const channels = info.channels;
  const frames = channels > 0 ? Math.floor(samples.length / channels) : 0;
  const samplesPerBeat = Math.max(1, Math.round((60 / bpm) * info.sampleRate));

  // Combined per-frame gain; each supported processor multiplies into it.
  const gain = new Float64Array(frames).fill(1);
  let applied = 0;
  let skipped = 0;

  for (const p of processors) {
    if (p.kind === 'equal_power_fade') {
      multiplyGainRamp(gain, frames, samplesPerBeat, p.start_slot, p.end_slot, p.from_gain, p.to_gain, p.curve);
      applied++;
    } else if (p.kind === 'band_gain' && p.band === 'full') {
      multiplyGainRamp(
        gain,
        frames,
        samplesPerBeat,
        p.start_slot,
        p.end_slot,
        dbToLinear(p.from_gain_db),
        dbToLinear(p.to_gain_db),
        p.curve,
      );
      applied++;
    } else if (p.kind === 'filter_sweep') {
      // Filter sweeps were rendered by a separate stage in the legacy
      // transition pipeline (since removed). This function only does
      // in-process gain math, so they're neither applied nor "skipped" here.
    } else {
      // Band-limited band_gain (low/mid/high) needs the C++ filter pass.
      skipped++;
    }
  }

  if (applied === 0) return { applied, skipped };

  // Apply the combined gain to every channel.
  for (let f = 0; f < frames; f++) {
    const g = gain[f];
    if (g === 1) continue;
    const base = f * channels;
    for (let c = 0; c < channels; c++) samples[base + c] *= g;
  }

  const pcm = encodePcm(samples, info.bitDepth);
  await writeWav(wavPath, info.formatChunk, pcm);
  return { applied, skipped };
}

// Re-export for test ergonomics / future callers.
export { PROCESSOR_CURVES };
