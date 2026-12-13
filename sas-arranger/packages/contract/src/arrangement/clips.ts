/**
 * Per-clip fades (S-381, contract 0.13.0). `LayerLane.clips` holds an entry
 * per clip EDGE POINT that has fades of its own (variant-local bar + quarter
 * notes after its downbeat): the fade-out of the clip ending there and the
 * fade-in of the clip starting there. A clip edge is a run's start or end, a
 * recorded split (`splits` / `subBar.splits`) inside playing content, or a
 * section start the lane plays through. What an entry doesn't set falls back
 * to the lane: its `fadeInBeats` / `fadeOutBeats` (and shapes) at a run's own
 * start and end, no fade at a clip edge inside continuous audio. So a lane
 * without entries plays exactly as before 0.13.0, and a split never changes
 * what plays. Lowering, the clipboard and the editor read these helpers, so
 * they agree on what each clip plays.
 */
import type { ClipSettings, FadeCurve, LayerLane } from './types';
import { clipStartsQn } from './subBar';

const EPS = 1e-6;

const round6 = (x: number): number => {
  const v = Number(x.toFixed(6));
  return v === 0 ? 0 : v;
};

/** A variant-local quarter note as a clip key: its 1-based bar and the quarter notes after that bar's downbeat. */
export function clipKey(at: number, qpb: number): { bar: number; atBeats: number } {
  const bar = Math.floor(at / qpb + 1e-9) + 1;
  return { bar, atBeats: round6(Math.max(0, at - (bar - 1) * qpb)) };
}

/** A clip key's variant-local quarter note. */
export function clipKeyQn(key: Pick<ClipSettings, 'bar' | 'atBeats'>, qpb: number): number {
  return round6((key.bar - 1) * qpb + key.atBeats);
}

/** The lane's entry at the clip edge point at variant-local quarter note `at`, if it has one. */
export function clipEntryAt(lane: LayerLane | undefined, at: number, qpb: number): ClipSettings | undefined {
  if (!lane?.clips) return undefined;
  return lane.clips.find((c) => Math.abs(clipKeyQn(c, qpb) - at) <= EPS);
}

/** One edge's fade as a clip plays it: its length in quarter notes (0 = none) and its shape (absent = equal-power). */
export interface ClipEdgeFade {
  beats: number;
  curve?: FadeCurve;
}

/**
 * The fade-in of the clip starting at `start`: its entry's, else — when the
 * clip starts a run (`runStart`) — the lane's, else none. Its shape: the
 * entry's, else the lane's.
 */
export function clipFadeIn(lane: LayerLane | undefined, start: number, qpb: number, runStart: boolean): ClipEdgeFade {
  const entry = clipEntryAt(lane, start, qpb);
  const beats = entry?.fadeInBeats ?? (runStart ? (lane?.fadeInBeats ?? 0) : 0);
  const curve = entry?.fadeInCurve ?? lane?.fadeInCurve;
  return curve ? { beats, curve } : { beats };
}

/** The fade-out of the clip ending at `end` (a run's end when `runEnd`, else a clip edge inside the audio). */
export function clipFadeOut(lane: LayerLane | undefined, end: number, qpb: number, runEnd: boolean): ClipEdgeFade {
  const entry = clipEntryAt(lane, end, qpb);
  const beats = entry?.fadeOutBeats ?? (runEnd ? (lane?.fadeOutBeats ?? 0) : 0);
  const curve = entry?.fadeOutCurve ?? lane?.fadeOutCurve;
  return curve ? { beats, curve } : { beats };
}

/**
 * The gain of the clip starting at `start` among one on-interval's clip
 * starts (`starts`, sorted), dB (undefined = none): the last gain an entry
 * sets at a clip start at or before it in that continuous audio, else the
 * lane's. So a split hands both halves the gain it had (a split never
 * changes what plays), and a run's own start begins at the lane's gain.
 */
export function clipGain(lane: LayerLane | undefined, starts: readonly number[], start: number, qpb: number): number | undefined {
  let gain = lane?.gainDb;
  if (!lane?.clips) return gain;
  for (const s of starts) {
    if (s > start + EPS) break;
    const set = clipEntryAt(lane, s, qpb)?.gainDb;
    if (set !== undefined) gain = set;
  }
  return gain;
}

/** The start of the clip sounding at `at` among `starts` (sorted; the last one at or before it, the first when none is). */
export function clipStartAt(starts: readonly number[], at: number): number {
  let found = starts[0];
  for (const s of starts) if (s <= at + EPS) found = s;
  return found;
}

/**
 * The clip starts inside one on-interval [from, to) of a variant lane,
 * sorted: the interval's own start, then every recorded clip start strictly
 * inside it.
 */
export function clipStartsIn(lane: LayerLane | undefined, qpb: number, from: number, to: number): number[] {
  const out = [from];
  for (const at of clipStartsQn(lane, qpb)) if (at > from + EPS && at < to - EPS) out.push(at);
  return out;
}

/** True when the lane names no clip settings (every lane before 0.13.0). */
export function hasClipSettings(lane: LayerLane | undefined): boolean {
  return !!lane?.clips && lane.clips.length > 0;
}
