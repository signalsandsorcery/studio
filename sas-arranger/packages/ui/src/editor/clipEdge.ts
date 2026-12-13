/**
 * Dragging a clip's edge (S-286): where the edges are on a lane, which bar a
 * dragged edge snaps to, and what the readout says. Pure; the ops come from
 * the contract's `clipEdgeOps` (reveal, not stretch — see there).
 */
import type { ClipEdgeLimits, TrackId } from '@signalsandsorcery/arranger-contract';

import { beatAtLine, beatEnd, beatsInBar, beatStart, formatBarBeat, formatGridLength, snapToGrid, type BarBeat } from './beatGrid';
import { absoluteBarAt, barBeats, beatToX, locateBeat, type TimelineModel } from './model';

/** A clip's edge on a lane: which edge, the clip's bar at it (absolute), and its beat (timeline; S-373: any beat line). */
export interface ClipEdgeHit {
  edge: 'start' | 'end';
  bar: number;
  beat: number;
}

/**
 * The clip edge within `slackPx` of `x` on a lane: a run's start or end, or a
 * clip boundary inside a run (a split; where two clips abut, the side of the
 * line the pointer is on picks the clip). Null when none is that close.
 */
export function clipEdgeNear(model: TimelineModel, trackId: TrackId, x: number, pxPerBeat: number, slackPx: number): ClipEdgeHit | null {
  const runs = model.runs.get(trackId) ?? [];
  const candidates: Array<{ edge: 'start' | 'end'; beat: number }> = [];
  for (const run of runs) candidates.push({ edge: 'start', beat: run.startBeat }, { edge: 'end', beat: run.endBeat });
  for (const beat of model.clipStarts.get(trackId) ?? []) {
    if (runs.some((r) => r.startBeat < beat && beat < r.endBeat)) candidates.push({ edge: 'start', beat }, { edge: 'end', beat });
  }
  let best: ClipEdgeHit | null = null;
  let bestScore = Infinity;
  for (const c of candidates) {
    const at = beatToX(c.beat, pxPerBeat);
    const distance = Math.abs(at - x);
    if (distance > slackPx) continue;
    // S-382: an edge grabs only from INSIDE its clip, which covers [start, end): an end from its left, a start from it on.
    if (c.edge === 'end' ? !(x < at) : !(x >= at)) continue;
    const score = distance + ((x >= at ? 'start' : 'end') === c.edge ? 0 : 0.5);
    if (score >= bestScore) continue;
    bestScore = score;
    best = { edge: c.edge, beat: c.beat, bar: absoluteBarAt(model, c.edge === 'start' ? c.beat : c.beat - 1e-6) };
  }
  return best;
}

/** The grid lines an edge may move between (S-373), in timeline beats: where it is, how far out, how far in. */
export function clipEdgeLines(model: Pick<TimelineModel, 'instances'>, limits: ClipEdgeLimits): { at: number; extendTo: number; trimTo: number } | null {
  const start = limits.edge === 'start';
  if (limits.beats) {
    const line = (pos: BarBeat, side: 'start' | 'end'): number | null => (side === 'start' ? beatStart(model, pos) : beatEnd(model, pos));
    // The start edge sits at its beat's start, the end edge at its beat's end; a trim keeps the beat it stops at.
    const at = line(limits.beats.at, start ? 'start' : 'end');
    const extendTo = line(limits.beats.extendTo, start ? 'start' : 'end');
    const trimTo = line(limits.beats.trimTo, start ? 'start' : 'end');
    return at === null || extendTo === null || trimTo === null ? null : { at, extendTo, trimTo };
  }
  const bar = (n: number): { startBeat: number; endBeat: number } | null => barBeats(model, n);
  const a = bar(limits.at);
  const e = bar(limits.extendTo);
  const t = bar(limits.trimTo);
  if (!a || !e || !t) return null;
  return start ? { at: a.startBeat, extendTo: e.startBeat, trimTo: t.startBeat } : { at: a.endBeat, extendTo: e.endBeat, trimTo: t.endBeat };
}

/**
 * Where a dragged edge lands (S-373): the pointer snapped to the beat grid
 * (bar lines sticky), held inside the edge's limits. `line` is the grid line,
 * `to` the clip's new first beat (start) or last beat (end); `held` = the
 * pointer is past a limit.
 */
export function clipEdgeTarget(
  model: Pick<TimelineModel, 'instances'>,
  limits: ClipEdgeLimits,
  at: number,
  pxPerBeat: number,
  stickyPx?: number
): { line: number; to: BarBeat; held: boolean } | null {
  const lines = clipEdgeLines(model, limits);
  if (!lines) return null;
  const raw = snapToGrid(model, at, pxPerBeat, stickyPx);
  const lo = limits.edge === 'start' ? lines.extendTo : lines.trimTo;
  const hi = limits.edge === 'start' ? lines.trimTo : lines.extendTo;
  const line = Math.min(hi, Math.max(lo, raw));
  const to = beatAtLine(model, line, limits.edge);
  return to ? { line, to, held: Math.abs(line - raw) > 1e-9 } : null;
}

/** The readout while dragging at beat resolution: "kick: starts at 1.3 (+2 beats)"; `held` = the pointer is past a limit. */
export function clipEdgeBeatReadout(name: string, model: Pick<TimelineModel, 'instances'>, limits: ClipEdgeLimits, line: number, held: boolean): string {
  const lines = clipEdgeLines(model, limits);
  const to = beatAtLine(model, line, limits.edge);
  if (!lines || !to) return name;
  const gained = limits.edge === 'start' ? lines.at - line : line - lines.at;
  const inst = model.instances.find((i) => to.bar >= i.startBar && to.bar < i.startBar + i.lengthBars);
  const delta = Math.abs(gained) < 1e-9 || !inst ? '' : ` (${gained > 0 ? '+' : '−'}${formatGridLength(inst, Math.abs(gained))})`;
  // Whole bars read as they always did ("starts at bar 7", "ends at bar 9"); a beat inside a bar as "7.3".
  const whole = !inst ? true : limits.edge === 'start' ? to.beat === 1 : to.beat === beatsInBar(inst);
  const where = whole ? `bar ${to.bar}` : formatBarBeat(to);
  return `${name}: ${limits.edge === 'start' ? 'starts' : 'ends'} at ${where}${delta}${held ? ' · the edge stops here' : ''}`;
}

/** The bar a dragged edge lands on under `beat`, snapped to the nearest bar line: the bar starting (start) or ending (end) there. */
export function clipEdgeBarAt(model: Pick<TimelineModel, 'instances'>, edge: 'start' | 'end', beat: number): number {
  const hit = locateBeat(model, beat);
  if (!hit) return 0;
  const bar = model.instances[hit.instanceIndex].startBar + hit.bar - 1;
  const nearEnd = beat - hit.barStartBeat >= hit.barEndBeat - beat;
  if (edge === 'start') return nearEnd ? bar + 1 : bar;
  return nearEnd ? bar : bar - 1;
}

/** `bar` held inside the edge's limits: out to the section / the neighbouring clip, in to 1 bar. */
export function clampClipEdge(limits: ClipEdgeLimits, bar: number): number {
  return limits.edge === 'start'
    ? Math.min(limits.trimTo, Math.max(limits.extendTo, bar))
    : Math.max(limits.trimTo, Math.min(limits.extendTo, bar));
}

/** The readout while dragging: "kick: starts at bar 1 (+4 bars)"; `held` = the pointer is past a limit. */
export function clipEdgeReadout(name: string, limits: ClipEdgeLimits, to: number, held: boolean): string {
  const gained = limits.edge === 'start' ? limits.at - to : to - limits.at;
  const n = Math.abs(gained);
  const delta = gained === 0 ? '' : ` (${gained > 0 ? '+' : '−'}${n} bar${n === 1 ? '' : 's'})`;
  return `${name}: ${limits.edge === 'start' ? 'starts' : 'ends'} at bar ${to}${delta}${held ? ' · the edge stops here' : ''}`;
}
