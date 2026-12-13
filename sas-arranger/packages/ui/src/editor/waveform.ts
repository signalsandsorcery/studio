/**
 * Lane waveforms and fade envelopes (S-100): the pure maths the lane painter
 * draws and the tests pin.
 *
 * - A run's ENVELOPE is what the export and the cloud apply: its fades on the
 *   compiler's equal-power breakpoints (the contract's `equalPowerFade`),
 *   times its gain. A fade is drawn — and applies — only at a run's true
 *   edges, never where it carries on across an instance boundary.
 * - A run's WAVEFORM is its stem's steady-state loop pass (the host's
 *   `peaks`), tiled from each lowered piece's loop position — so source
 *   offsets, guests and phase segments (S-098) show exactly — and scaled by
 *   the envelope, so a fade visibly shapes the audio.
 */
import { fadeCurve as contractFadeCurve, gainEnvelopeDb, type TrackId } from '@signalsandsorcery/arranger-contract';

import type { LaneRun } from './model';

/** One resolution of a stem's peaks: min/max per bucket of `samplesPerPeak` frames. */
export interface PeakLevel {
  /** Frames per bucket (≥ 1). */
  samplesPerPeak: number;
  /** One loop pass, channels merged, in [-1, 1]; length = ceil(loopFrames / samplesPerPeak). */
  min: Float32Array;
  max: Float32Array;
}

/** A stem's waveform: its steady-state (cyclic) loop pass at one or more resolutions. */
export interface StemPeaks {
  /** Frames in ONE pass of the stem's loop (J15's N). */
  loopFrames: number;
  sampleRate: number;
  /** Any order; the editor picks by zoom (e.g. 64 / 256 / 1024 / 4096 frames per peak). */
  levels: PeakLevel[];
}

/** The `peaks` prop: per track (a missing entry draws the flat run). */
export type LanePeaks = Readonly<Partial<Record<TrackId, StemPeaks>>>;

const sorted = new WeakMap<StemPeaks, PeakLevel[]>();

/**
 * The host's levels, finest first, plus coarser ones derived from the
 * coarsest (×4 each, down to 64 buckets a pass) so a zoomed-out column scans
 * one or two buckets, not dozens. Computed once per peaks object.
 */
function levelsOf(peaks: StemPeaks): PeakLevel[] {
  let levels = sorted.get(peaks);
  if (levels) return levels;
  levels = peaks.levels
    .filter((l) => Number.isFinite(l.samplesPerPeak) && l.samplesPerPeak >= 1 && l.min.length > 0 && l.min.length === l.max.length)
    .sort((a, b) => a.samplesPerPeak - b.samplesPerPeak);
  for (let last = levels[levels.length - 1]; last && last.min.length > 256; last = levels[levels.length - 1]) {
    const n = Math.ceil(last.min.length / 4);
    const min = new Float32Array(n);
    const max = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let lo = Infinity;
      let hi = -Infinity;
      for (let j = i * 4; j < Math.min(last.min.length, i * 4 + 4); j++) {
        if (last.min[j] < lo) lo = last.min[j];
        if (last.max[j] > hi) hi = last.max[j];
      }
      min[i] = lo;
      max[i] = hi;
    }
    levels.push({ samplesPerPeak: last.samplesPerPeak * 4, min, max });
  }
  sorted.set(peaks, levels);
  return levels;
}

/** The display scale (S-116): at most this much visual gain, so near-silence never fills a lane with noise. */
export const MAX_DISPLAY_GAIN_DB = 24;
/** Where a normalised stem's loudest peak lands: just inside the row. */
export const DISPLAY_PEAK = 0.95;
/** How a lane draws its stem: normalised to the stem's own peak (default), or at its true level. */
export type WaveScale = 'normalized' | 'linear';

const displayGains = new WeakMap<StemPeaks, number>();

/**
 * The visual gain that normalises a stem's DRAWN waveform (S-116): its loudest
 * peak to DISPLAY_PEAK, capped at +MAX_DISPLAY_GAIN_DB (a stem peaking at
 * −16 dBFS draws at full height; one at −60 dBFS stays near-flat). 1 for
 * silence or unusable peaks. Purely visual — fades, gain and the envelope
 * still scale the drawn shape exactly.
 */
export function displayGain(peaks: StemPeaks): number {
  const cached = displayGains.get(peaks);
  if (cached !== undefined) return cached;
  let peak = 0;
  const level = levelsOf(peaks)[0];
  if (level) {
    for (let i = 0; i < level.min.length; i++) {
      const a = Math.max(Math.abs(level.min[i]), Math.abs(level.max[i]));
      if (a > peak) peak = a;
    }
  }
  const gain = peak > 0 && Number.isFinite(peak) ? Math.min(10 ** (MAX_DISPLAY_GAIN_DB / 20), DISPLAY_PEAK / peak) : 1;
  displayGains.set(peaks, gain);
  return gain;
}

/**
 * The level for a zoom: the coarsest whose buckets still fit inside one pixel
 * (samplesPerPeak ≤ framesPerPx), else the finest. Null when none is usable.
 */
export function pickLevel(peaks: StemPeaks, framesPerPx: number): PeakLevel | null {
  const levels = levelsOf(peaks);
  if (levels.length === 0) return null;
  let pick = levels[0];
  for (const level of levels) if (level.samplesPerPeak <= framesPerPx) pick = level;
  return pick;
}

/** Min / max over loop frames [f0, f1), wrapping at the loop's end. */
export function peakRange(level: PeakLevel, loopFrames: number, f0: number, f1: number): { min: number; max: number } {
  scanRange(level, loopFrames, f0, f1);
  return { min: scratch.min, max: scratch.max };
}

/** The painter's per-column result (no allocation per column). */
const scratch = { min: 0, max: 0 };

function scanBuckets(level: PeakLevel, a: number, b: number): void {
  const n = level.min.length;
  const spp = level.samplesPerPeak;
  const first = Math.min(n - 1, Math.floor(a / spp));
  const last = Math.min(n - 1, Math.max(first, Math.ceil(b / spp) - 1));
  for (let i = first; i <= last; i++) {
    if (level.min[i] < scratch.min) scratch.min = level.min[i];
    if (level.max[i] > scratch.max) scratch.max = level.max[i];
  }
}

function scanRange(level: PeakLevel, loopFrames: number, f0: number, f1: number): void {
  scratch.min = Infinity;
  scratch.max = -Infinity;
  const length = f1 - f0;
  if (length >= loopFrames) scanBuckets(level, 0, loopFrames);
  else {
    const start = ((f0 % loopFrames) + loopFrames) % loopFrames;
    if (start + length <= loopFrames) scanBuckets(level, start, start + length);
    else {
      scanBuckets(level, start, loopFrames);
      scanBuckets(level, 0, start + length - loopFrames);
    }
  }
  if (scratch.min === Infinity) {
    scratch.min = 0;
    scratch.max = 0;
  }
}

/** A run's gain over time: fades (clamped to the run; 0 where it carries on), their shapes, its level and gain envelope. */
export interface RunEnvelope {
  startBeat: number;
  endBeat: number;
  fadeInBeats: number;
  fadeOutBeats: number;
  /** Linear (10^(dB/20)). */
  gain: number;
  /** The fades' shapes (absent: equal-power). */
  fadeInCurve?: string;
  fadeOutCurve?: string;
  /** The gain envelope, absolute beats and dB, on top of `gain` (absent / []: none). */
  gainPoints?: ReadonlyArray<{ beat: number; db: number }>;
}

/** The envelope a run plays with — or would, with `edit` (a fade handle being dragged). */
export function runEnvelope(run: LaneRun, edit?: { edge: 'in' | 'out'; beats: number } | null): RunEnvelope {
  const length = run.endBeat - run.startBeat;
  const fadeIn = edit?.edge === 'in' ? edit.beats : run.fadeInBeats;
  const fadeOut = edit?.edge === 'out' ? edit.beats : run.fadeOutBeats;
  const env: RunEnvelope = {
    startBeat: run.startBeat,
    endBeat: run.endBeat,
    fadeInBeats: run.continuesIn ? 0 : Math.max(0, Math.min(length, fadeIn)),
    fadeOutBeats: run.continuesOut ? 0 : Math.max(0, Math.min(length, fadeOut)),
    gain: Math.pow(10, run.gainDb / 20),
  };
  if (run.fadeInCurve && run.fadeInCurve !== 'equalPower') env.fadeInCurve = run.fadeInCurve;
  if (run.fadeOutCurve && run.fadeOutCurve !== 'equalPower') env.fadeOutCurve = run.fadeOutCurve;
  if (run.gainPoints && run.gainPoints.length > 0) env.gainPoints = run.gainPoints;
  return env;
}

/** Each shape's unit curve (the 17 breakpoints the export uses), made once. */
const UNITS = new Map<string, { in: Array<{ beat: number; gain: number }>; out: Array<{ beat: number; gain: number }> }>();
function unit(kind = 'equalPower'): { in: Array<{ beat: number; gain: number }>; out: Array<{ beat: number; gain: number }> } {
  let u = UNITS.get(kind);
  if (!u) UNITS.set(kind, (u = { in: contractFadeCurve(kind, 0, 1, 'in'), out: contractFadeCurve(kind, 0, 1, 'out') }));
  return u;
}

/** A fade's gain at t ∈ [0, 1] of its length: the compiler's breakpoints for its shape, linear between them. */
export function fadeGain(t: number, shape: 'in' | 'out', kind = 'equalPower'): number {
  const points = unit(kind)[shape];
  if (t <= 0) return points[0].gain;
  if (t >= 1) return points[points.length - 1].gain;
  const k = Math.min(points.length - 2, Math.floor(t * (points.length - 1)));
  const a = points[k];
  const b = points[k + 1];
  return a.gain + ((t - a.beat) / (b.beat - a.beat)) * (b.gain - a.gain);
}

/** The envelope's gain at `beat` (0 outside the run). */
export function envelopeAt(env: RunEnvelope, beat: number): number {
  if (beat < env.startBeat || beat > env.endBeat) return 0;
  let g = env.gain;
  if (env.fadeInBeats > 0 && beat < env.startBeat + env.fadeInBeats) g *= fadeGain((beat - env.startBeat) / env.fadeInBeats, 'in', env.fadeInCurve);
  const outFrom = env.endBeat - env.fadeOutBeats;
  if (env.fadeOutBeats > 0 && beat > outFrom) g *= fadeGain((beat - outFrom) / env.fadeOutBeats, 'out', env.fadeOutCurve);
  // The gain envelope: linear in dB (what the export's k/16 breakpoints play).
  if (env.gainPoints && env.gainPoints.length > 0) g *= Math.pow(10, gainEnvelopeDb(env.gainPoints, beat) / 20);
  return g;
}

/**
 * One fade's curve in beats (the breakpoints the export uses), or null when
 * there is none: the unit curve scaled — start + t × (end − start), exactly
 * `equalPowerFade`'s arithmetic, without re-rounding every frame.
 */
export function fadeCurve(env: RunEnvelope, edge: 'in' | 'out'): Array<{ beat: number; gain: number }> | null {
  const length = edge === 'in' ? env.fadeInBeats : env.fadeOutBeats;
  if (length <= 0) return null;
  const start = edge === 'in' ? env.startBeat : env.endBeat - env.fadeOutBeats;
  const end = edge === 'in' ? env.startBeat + env.fadeInBeats : env.endBeat;
  return unit(edge === 'in' ? env.fadeInCurve : env.fadeOutCurve)[edge].map((p) => ({ beat: start + p.beat * (end - start), gain: p.gain }));
}

/** One pixel column of a run's waveform: the peaks under it, scaled by the envelope, in [-1, 1] (±gain). */
export interface WaveColumn {
  /** Content px of the column's left edge. */
  x: number;
  min: number;
  max: number;
}

/**
 * The waveform columns of `run` over content px [x0, x1): each column's loop
 * frames come from the lowered piece under it (frame = loop position /
 * loopBeats × loopFrames, so a pass is exactly N frames), their peaks from
 * the level that suits the zoom.
 */
export function waveColumns(run: LaneRun, env: RunEnvelope, peaks: StemPeaks, pxPerBeat: number, x0: number, x1: number): WaveColumn[] {
  const out: WaveColumn[] = [];
  forEachWaveColumn(run, env, peaks, pxPerBeat, x0, x1, (x, min, max) => out.push({ x, min, max }));
  return out;
}

/** `waveColumns` without the allocation: one call per column (the painter's path). */
export function forEachWaveColumn(
  run: LaneRun,
  env: RunEnvelope,
  peaks: StemPeaks,
  pxPerBeat: number,
  x0: number,
  x1: number,
  column: (x: number, min: number, max: number) => void
): void {
  if (run.loopBeats <= 0 || !(peaks.loopFrames > 0) || pxPerBeat <= 0) return;
  const framesPerBeat = peaks.loopFrames / run.loopBeats;
  const level = pickLevel(peaks, framesPerBeat / pxPerBeat);
  if (!level) return;
  const flat = env.fadeInBeats <= 0 && env.fadeOutBeats <= 0 && !(env.gainPoints && env.gainPoints.length > 0);
  for (const piece of run.pieces) {
    const a = Math.max(Math.floor(x0), Math.floor(piece.startBeat * pxPerBeat));
    const b = Math.min(Math.ceil(x1), Math.ceil(piece.endBeat * pxPerBeat));
    for (let x = a; x < b; x++) {
      const beat0 = Math.max(piece.startBeat, x / pxPerBeat);
      const beat1 = Math.min(piece.endBeat, (x + 1) / pxPerBeat);
      if (beat1 <= beat0) continue;
      const f0 = (piece.sourceOffsetBeats + beat0 - piece.startBeat) * framesPerBeat;
      const f1 = (piece.sourceOffsetBeats + beat1 - piece.startBeat) * framesPerBeat;
      scanRange(level, peaks.loopFrames, f0, f1);
      const g = flat ? env.gain : envelopeAt(env, (beat0 + beat1) / 2);
      column(x, scratch.min * g, scratch.max * g);
    }
  }
}

/** The gain envelope's dB scale in a lane or the wave editor: +12 dB at the top, −24 dB at the bottom. */
export const ENVELOPE_DB_TOP = 12;
export const ENVELOPE_DB_BOTTOM = -24;
/** Where `db` sits in a box [top, top + height] on that scale (clamped). */
export function dbToY(db: number, top: number, height: number): number {
  const t = (ENVELOPE_DB_TOP - db) / (ENVELOPE_DB_TOP - ENVELOPE_DB_BOTTOM);
  return top + height * Math.max(0, Math.min(1, t));
}
export function yToDb(y: number, top: number, height: number): number {
  const t = Math.max(0, Math.min(1, (y - top) / height));
  return ENVELOPE_DB_TOP - t * (ENVELOPE_DB_TOP - ENVELOPE_DB_BOTTOM);
}

/**
 * A gain envelope as a line across [startBeat, endBeat]: the points inside,
 * and the held value at both ends (absolute beats, dB).
 */
export function envelopeLine(points: ReadonlyArray<{ beat: number; db: number }>, startBeat: number, endBeat: number): Array<{ beat: number; db: number }> {
  if (points.length === 0) return [];
  const out = [{ beat: startBeat, db: gainEnvelopeDb(points, startBeat) }];
  for (const p of points) if (p.beat > startBeat && p.beat < endBeat) out.push({ beat: p.beat, db: p.db });
  out.push({ beat: endBeat, db: gainEnvelopeDb(points, endBeat) });
  return out;
}

/** The fade handles' size (px): fixed, so they stay visible at any zoom. */
export const FADE_HANDLE_PX = 7;

/**
 * Where a run's fade handle is drawn (content px, top-left): at the fade's end
 * on the run's top edge — at the corner when there is no fade — kept inside
 * the run. Null where the run carries on across that edge, or it's too narrow
 * for both handles.
 */
export function fadeHandleRect(
  run: LaneRun,
  env: RunEnvelope,
  edge: 'in' | 'out',
  pxPerBeat: number,
  top: number
): { x: number; y: number; size: number } | null {
  if (edge === 'in' ? run.continuesIn : run.continuesOut) return null;
  const a = run.startBeat * pxPerBeat;
  const b = run.endBeat * pxPerBeat;
  const s = FADE_HANDLE_PX;
  if (b - a < 2 * s + 2) return null;
  const at = edge === 'in' ? a + env.fadeInBeats * pxPerBeat : b - env.fadeOutBeats * pxPerBeat;
  const x = Math.max(a + 1, Math.min(b - s - 1, at - s / 2));
  return { x, y: top, size: s };
}

/** How far (px) around a fade handle a press still grabs it — inside its clip only. */
export const FADE_GRAB_SLACK_PX = 3;
/** A clip too narrow to draw its handles: how close (px) to a fade's end a press grabs it — inside its clip only. */
export const FADE_GRAB_PX = 7;

/**
 * The fade a press at content x (and `yInRow`, px below the row's top)
 * grabs on `clip`, or null (S-382, Steve: "if the mouse is slightly to the
 * right of a track region the grid is the priority and if slightly left of
 * the end of a track region the fade is picked up"). A fade-out grabs only
 * INSIDE the clip, left of its end; a fade-in only inside, from its start
 * on (a clip covers [start, end)) — never past an edge, at any zoom, so the
 * grid (the paste caret, a marquee) always wins outside, at an end's pixel
 * too. On a clip too narrow for both, its
 * left half grabs the fade-in, its right half the fade-out. The editor's
 * cursor asks the same question, so it shows the fade cursor exactly where a
 * drag would fade.
 */
export function fadeHandleHit(clip: LaneRun, x: number, yInRow: number, pxPerBeat: number): 'in' | 'out' | null {
  const a = clip.startBeat * pxPerBeat;
  const b = clip.endBeat * pxPerBeat;
  if (!(x >= a && x < b)) return null; // a clip covers [start, end): outside it (its end's pixel included), the grid's
  const env = runEnvelope(clip);
  const mid = (a + b) / 2;
  const fits = (edge: 'in' | 'out'): boolean => (edge === 'in' ? x < mid || b - a >= 2 * (FADE_HANDLE_PX + FADE_GRAB_SLACK_PX) + 2 : x >= mid || b - a >= 2 * (FADE_HANDLE_PX + FADE_GRAB_SLACK_PX) + 2);
  for (const edge of ['in', 'out'] as const) {
    if (edge === 'in' ? clip.continuesIn : clip.continuesOut) continue;
    const box = fadeHandleRect(clip, env, edge, pxPerBeat, 0);
    if (box) {
      if (x >= box.x - FADE_GRAB_SLACK_PX && x <= box.x + box.size + FADE_GRAB_SLACK_PX && yInRow <= box.size + 3 && fits(edge)) return edge;
      continue;
    }
    // Too narrow to draw: near the fade's end.
    const at = edge === 'in' ? a + env.fadeInBeats * pxPerBeat : b - env.fadeOutBeats * pxPerBeat;
    if (Math.abs(x - at) <= FADE_GRAB_PX && (edge === 'in' ? x < mid : x >= mid)) return edge;
  }
  return null;
}

/** A fade length for people: "2 bars", "1 bar 2 beats", "0.5 beats" (quarter notes, bars of `qpb`). */
export function formatFadeLength(beats: number, qpb: number): string {
  if (!(beats > 0)) return 'none';
  const fmt = (v: number): string => String(Number(v.toFixed(3)));
  const bars = qpb > 0 && Number.isFinite(qpb) ? Math.floor(beats / qpb + 1e-9) : 0;
  const rest = bars > 0 ? beats - bars * qpb : beats;
  const parts: string[] = [];
  if (bars > 0) parts.push(`${bars} bar${bars === 1 ? '' : 's'}`);
  if (rest > 1e-6) parts.push(`${fmt(rest)} beat${Math.abs(rest - 1) < 1e-6 ? '' : 's'}`);
  return parts.join(' ');
}
