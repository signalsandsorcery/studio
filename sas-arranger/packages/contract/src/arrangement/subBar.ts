/**
 * Sub-bar detail (S-373, contract 0.12.0): audio regions at beat resolution.
 * A lane's `play` is its COVERING bar mask; `LayerLane.subBar` refines the
 * bars that change inside them, and adds clip starts and phase changes off
 * the downbeat. These helpers turn a lane into block-local quarter-note
 * intervals and back, so lowering, geometry, the clipboard and the editor
 * read one definition. Bar-aligned content has no `subBar` and comes out
 * exactly as it did before 0.12.0.
 *
 * A BEAT is the meter's notated beat: 4/den quarter notes (eighths in 6/8),
 * the timecode's "bar.beat".
 */
import { qnPerBar } from '../time';
import type { LayerLane, SubBarLane } from './types';

/** Beats per bar in `meter`: its numerator (6 in 6/8). */
export function beatsPerBar(meter: string): number {
  const [num] = meter.split('/').map(Number);
  return Number.isInteger(num) && num > 0 ? num : 4;
}

/** One beat of `meter` in quarter notes: 4/den (½ in 6/8). */
export function beatQn(meter: string): number {
  return qnPerBar(meter) / beatsPerBar(meter);
}

const round6 = (x: number): number => {
  const v = Number(x.toFixed(6));
  return v === 0 ? 0 : v;
};

/**
 * The quarter-note intervals [start, end) a variant lane sounds over,
 * block-local and merged: its covering bars (`bars`, one per bar), with each
 * bar in `subPlay` split into its steps (a step is qpb / its string length).
 */
export function onIntervals(bars: readonly boolean[], subPlay: Readonly<Record<string, string>> | undefined, qpb: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const add = (start: number, end: number): void => {
    const last = out[out.length - 1];
    if (last && Math.abs(last[1] - start) <= 1e-9) last[1] = end;
    else out.push([start, end]);
  };
  bars.forEach((on, i) => {
    if (!on) return;
    const steps = subPlay?.[String(i + 1)];
    if (!steps) {
      add(i * qpb, (i + 1) * qpb);
      return;
    }
    const step = qpb / steps.length;
    for (let k = 0; k < steps.length; k++) {
      if (steps[k] === '1') add(round6(i * qpb + k * step), round6(i * qpb + (k + 1) * step));
    }
  });
  return out;
}

/** A phase change at a block-local quarter note. */
export interface PhaseAnchor {
  at: number;
  offsetBeats: number;
}

/** Every phase change of a lane (downbeat `phaseSegments` and sub-bar ones) at block-local quarter notes, sorted. */
export function phaseAnchors(lane: LayerLane | undefined, qpb: number): PhaseAnchor[] {
  const out: PhaseAnchor[] = (lane?.phaseSegments ?? []).map((seg) => ({ at: (seg.fromBar - 1) * qpb, offsetBeats: seg.offsetBeats }));
  for (const seg of lane?.subBar?.phaseSegments ?? []) {
    if (seg.atBeats < qpb - 1e-9) out.push({ at: round6((seg.fromBar - 1) * qpb + seg.atBeats), offsetBeats: seg.offsetBeats });
  }
  return out.sort((a, b) => a.at - b.at);
}

/** Every clip start a lane records (`splits` and sub-bar ones) at block-local quarter notes, sorted. */
export function clipStartsQn(lane: LayerLane | undefined, qpb: number): number[] {
  const out = (lane?.splits ?? []).map((bar) => (bar - 1) * qpb);
  for (const p of lane?.subBar?.splits ?? []) if (p.atBeats < qpb - 1e-9) out.push(round6((p.bar - 1) * qpb + p.atBeats));
  return out.sort((a, b) => a - b);
}

/**
 * Per-beat on/off of a variant (one entry per beat, `beatsPerBar` per bar)
 * → its canonical form: the covering bar mask (as booleans) plus the bars
 * that change inside them. A bar whose beats agree has no entry.
 */
export function playFromBeats(beats: readonly boolean[], lengthBars: number, perBar: number): { bars: boolean[]; subPlay?: Record<string, string> } {
  const bars: boolean[] = [];
  const subPlay: Record<string, string> = {};
  for (let b = 0; b < lengthBars; b++) {
    const cells = beats.slice(b * perBar, (b + 1) * perBar);
    const any = cells.some(Boolean);
    bars.push(any);
    if (any && !cells.every(Boolean)) subPlay[String(b + 1)] = cells.map((c) => (c ? '1' : '0')).join('');
  }
  return Object.keys(subPlay).length > 0 ? { bars, subPlay } : { bars };
}

/** A variant lane's per-beat on/off (`perBar` beats a bar) from its covering bars and sub-bar play (other step counts resampled at beat centres). */
export function beatsOf(bars: readonly boolean[], subPlay: Readonly<Record<string, string>> | undefined, perBar: number): boolean[] {
  const out: boolean[] = [];
  bars.forEach((on, i) => {
    const steps = on ? subPlay?.[String(i + 1)] : undefined;
    for (let k = 0; k < perBar; k++) {
      out.push(!on ? false : !steps ? true : steps[Math.min(steps.length - 1, Math.floor(((k + 0.5) * steps.length) / perBar))] === '1');
    }
  });
  return out;
}

/** True when the lane has no sub-bar detail (every lane before 0.12.0). */
export function isWholeBars(subBar: SubBarLane | undefined): boolean {
  return !subBar || (!subBar.play && !subBar.splits?.length && !subBar.phaseSegments?.length);
}
