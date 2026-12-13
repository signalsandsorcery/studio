/**
 * The beat grid (S-373): audio regions are trimmed, selected, cut, copied,
 * pasted and split by the BEAT — the meter's notated beat (eighths in 6/8),
 * the timecode's "bar.beat". Every edge snaps to the nearest beat line; a bar
 * line within a few pixels wins (Steve, D-163: "beats, bar lines sticky"), so
 * whole-bar edits stay as easy as before. Pure: positions are timeline beats
 * (quarter notes) and absolute bar + 1-based beat.
 */
import type { RegionSpan, TrackId } from '@signalsandsorcery/arranger-contract';

import type { TimelineInstance, TimelineModel } from './model';

/** A beat on the song grid: an absolute bar and a 1-based beat in it. */
export interface BarBeat {
  bar: number;
  beat: number;
}

/** How close (px) a bar line pulls an edge onto itself. */
export const STICKY_BAR_PX = 6;

type Instances = Pick<TimelineModel, 'instances'>;

/** Beats per bar in an instance's meter (its numerator). */
export function beatsInBar(inst: Pick<TimelineInstance, 'meter'>): number {
  const [num] = inst.meter.split('/').map(Number);
  return Number.isInteger(num) && num > 0 ? num : 4;
}

/** One beat of an instance, in quarter notes. */
export function beatLength(inst: Pick<TimelineInstance, 'meter' | 'qpb'>): number {
  return inst.qpb / beatsInBar(inst);
}

function instanceOfBar(model: Instances, bar: number): TimelineInstance | null {
  return model.instances.find((i) => bar >= i.startBar && bar < i.startBar + i.lengthBars) ?? null;
}

function instanceAt(model: Instances, at: number): TimelineInstance | null {
  const list = model.instances;
  if (list.length === 0) return null;
  for (let k = list.length - 1; k >= 0; k--) if (at >= list[k].startBeat - 1e-9) return list[k];
  return list[0];
}

/** The timeline beat where `pos` starts (null outside the song). */
export function beatStart(model: Instances, pos: BarBeat): number | null {
  const inst = instanceOfBar(model, pos.bar);
  if (!inst) return null;
  const n = beatsInBar(inst);
  const beat = Math.min(n, Math.max(1, pos.beat));
  return inst.startBeat + (pos.bar - inst.startBar) * inst.qpb + (beat - 1) * beatLength(inst);
}

/** The timeline beat where `pos` ends. */
export function beatEnd(model: Instances, pos: BarBeat): number | null {
  const start = beatStart(model, pos);
  const inst = instanceOfBar(model, pos.bar);
  return start === null || !inst ? null : start + beatLength(inst);
}

/** The beat containing timeline beat `at` (held inside the song), with its extent. Null on an empty timeline. */
export function beatAt(model: Instances, at: number): (BarBeat & { startBeat: number; endBeat: number }) | null {
  const inst = instanceAt(model, at);
  if (!inst) return null;
  const len = beatLength(inst);
  const n = beatsInBar(inst);
  const local = Math.min(Math.max(0, at - inst.startBeat), inst.lengthBeats - 1e-9);
  const barIndex = Math.min(inst.lengthBars - 1, Math.floor(local / inst.qpb + 1e-9));
  const beat = Math.min(n, Math.floor((local - barIndex * inst.qpb) / len + 1e-9) + 1);
  const startBeat = inst.startBeat + barIndex * inst.qpb + (beat - 1) * len;
  return { bar: inst.startBar + barIndex, beat, startBeat, endBeat: startBeat + len };
}

/**
 * `at` snapped to the beat grid: the nearest beat line, or a bar line when
 * one is within `stickyPx` (bar lines are sticky). Held inside the song.
 */
export function snapToGrid(model: Instances, at: number, pxPerBeat: number, stickyPx = STICKY_BAR_PX): number {
  const inst = instanceAt(model, at);
  if (!inst) return at;
  const end = inst.startBeat + inst.lengthBeats;
  const clamped = Math.min(Math.max(at, inst.startBeat), end);
  const local = clamped - inst.startBeat;
  const barLine = inst.startBeat + Math.round(local / inst.qpb) * inst.qpb;
  if (Math.abs(barLine - clamped) * pxPerBeat <= stickyPx) return barLine;
  const len = beatLength(inst);
  return Math.min(end, inst.startBeat + Math.round(local / len) * len);
}

/**
 * Where a click puts the paste caret (S-382): the bar line when one is
 * within `stickyPx` (either side), else the start of the beat clicked — a
 * click anywhere inside a beat is that beat, never the next one (the nearest
 * line, `snapToGrid`, put a click past a beat's middle on the beat after it).
 */
export function caretLineAt(model: Instances, at: number, pxPerBeat: number, stickyPx = STICKY_BAR_PX): number {
  const inst = instanceAt(model, at);
  if (!inst) return at;
  const end = inst.startBeat + inst.lengthBeats;
  const clamped = Math.min(Math.max(at, inst.startBeat), end);
  const local = clamped - inst.startBeat;
  const barLine = inst.startBeat + Math.round(local / inst.qpb) * inst.qpb;
  if (Math.abs(barLine - clamped) * pxPerBeat <= stickyPx) return barLine;
  const len = beatLength(inst);
  return Math.min(end, inst.startBeat + Math.floor(local / len + 1e-9) * len);
}

/** The beat that STARTS at grid line `line` (side 'start') or ENDS there ('end'). */
export function beatAtLine(model: Instances, line: number, side: 'start' | 'end'): BarBeat | null {
  const hit = beatAt(model, side === 'start' ? line + 1e-6 : line - 1e-6);
  return hit ? { bar: hit.bar, beat: hit.beat } : null;
}

/** A region span's extent in timeline beats [start, end). */
export function spanBeats(model: Instances, span: Pick<RegionSpan, 'fromBar' | 'toBar' | 'fromBeat' | 'toBeat'>): [number, number] | null {
  const a = beatStart(model, { bar: span.fromBar, beat: span.fromBeat ?? 1 });
  const toInst = instanceOfBar(model, span.toBar);
  const b = toInst ? beatEnd(model, { bar: span.toBar, beat: span.toBeat ?? beatsInBar(toInst) }) : null;
  return a === null || b === null ? null : [a, b];
}

/** The span over timeline beats [start, end) on a track: beats only where it doesn't cover whole bars. Null when empty. */
export function spanFromBeats(model: Instances, trackId: TrackId, start: number, end: number): RegionSpan | null {
  if (end - start <= 1e-9) return null;
  const a = beatAtLine(model, start, 'start');
  const b = beatAtLine(model, end, 'end');
  if (!a || !b) return null;
  const span: RegionSpan = { trackId, fromBar: a.bar, toBar: b.bar };
  if (a.beat !== 1) span.fromBeat = a.beat;
  const toInst = instanceOfBar(model, b.bar);
  if (toInst && b.beat !== beatsInBar(toInst)) span.toBeat = b.beat;
  return span;
}

/** "5.3" (bar 5, its 3rd beat); "5" for a downbeat when `bareDownbeat`. */
export function formatBarBeat(pos: BarBeat, bareDownbeat = false): string {
  return bareDownbeat && pos.beat === 1 ? `${pos.bar}` : `${pos.bar}.${pos.beat}`;
}

/** A length in timeline beats inside one instance, for people: "2 bars", "3 beats". */
export function formatGridLength(inst: Pick<TimelineInstance, 'meter' | 'qpb'>, beats: number): string {
  const bars = beats / inst.qpb;
  if (Math.abs(bars - Math.round(bars)) < 1e-6) {
    const n = Math.round(bars);
    return `${n} bar${n === 1 ? '' : 's'}`;
  }
  const n = Math.round(beats / beatLength(inst));
  return `${n} beat${n === 1 ? '' : 's'}`;
}
