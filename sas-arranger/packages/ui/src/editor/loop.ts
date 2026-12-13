/**
 * The loop range on the ruler (S-177, D-074): markers that snap to bar lines —
 * each section's bars in its own meter — and the range a gesture makes. The
 * host owns the loop (playback state, not the document); these are the pure
 * rules behind the gestures, so they're tested without a pointer.
 */
import { barBeatAt, formatClock, secondsAtBeat } from './timecode';
import type { TimelineInstance, TimelineModel } from './model';

/** The loop the host plays: a beat range on the timeline, on or off. */
export interface ArrangerLoop {
  startBeat: number;
  endBeat: number;
  enabled: boolean;
}

export type LoopRange = Pick<ArrangerLoop, 'startBeat' | 'endBeat'>;

const EPS = 1e-6;

/** Every bar line, ascending: 0, each section's bars in its meter, and the end. */
export function barLines(model: Pick<TimelineModel, 'instances' | 'totalBeats'>): number[] {
  const lines: number[] = [0];
  for (const inst of model.instances) {
    for (let bar = 0; bar <= inst.lengthBars; bar++) {
      const beat = inst.startBeat + bar * inst.qpb;
      if (beat > lines[lines.length - 1] + EPS) lines.push(beat);
    }
  }
  if (model.totalBeats > lines[lines.length - 1] + EPS) lines.push(model.totalBeats);
  return lines;
}

/** The bar line nearest `beat` (ties go earlier). */
export function snapToBar(lines: readonly number[], beat: number): number {
  let best = lines[0];
  for (const line of lines) if (Math.abs(line - beat) < Math.abs(best - beat) - EPS) best = line;
  return best;
}

const nextLine = (lines: readonly number[], beat: number): number | undefined => lines.find((l) => l > beat + EPS);
const prevLine = (lines: readonly number[], beat: number): number | undefined => [...lines].reverse().find((l) => l < beat - EPS);

/**
 * Dragging one marker to `beat`: it snaps to the nearest bar line, keeps at
 * least a bar to the other marker, and stays on the timeline.
 */
export function moveLoopEdge(lines: readonly number[], range: LoopRange, edge: 'start' | 'end', beat: number): LoopRange {
  const snapped = snapToBar(lines, beat);
  if (edge === 'start') {
    const limit = prevLine(lines, range.endBeat) ?? range.startBeat;
    return { startBeat: Math.min(snapped, limit), endBeat: range.endBeat };
  }
  const limit = nextLine(lines, range.startBeat) ?? range.endBeat;
  return { startBeat: range.startBeat, endBeat: Math.max(snapped, limit) };
}

/**
 * A drag across the ruler from `from` to `to`: both ends snap to the nearest
 * bar line; when they meet, the range takes the bar the pointer moved into.
 * Null on an empty timeline.
 */
export function loopFromDrag(lines: readonly number[], from: number, to: number): LoopRange | null {
  if (lines.length < 2) return null;
  const a = snapToBar(lines, from);
  let b = snapToBar(lines, to);
  if (Math.abs(a - b) < EPS) b = (to >= from ? nextLine(lines, a) : prevLine(lines, a)) ?? (to >= from ? prevLine(lines, a) : nextLine(lines, a))!;
  return { startBeat: Math.min(a, b), endBeat: Math.max(a, b) };
}

/**
 * The loop covers the whole arrangement (S-191) — the hosts' default — so it
 * is drawn subtly: the markers and a faint edge, no band or wash.
 */
export function coversWholeArrangement(range: LoopRange, totalBeats: number): boolean {
  return range.startBeat <= EPS && range.endBeat >= totalBeats - EPS;
}

/** A section's span as a loop range. */
export function sectionLoop(inst: Pick<TimelineInstance, 'startBeat' | 'lengthBeats'>): LoopRange {
  return { startBeat: inst.startBeat, endBeat: inst.startBeat + inst.lengthBeats };
}

export function sameRange(a: LoopRange | null | undefined, b: LoopRange | null | undefined): boolean {
  return !!a && !!b && Math.abs(a.startBeat - b.startBeat) < EPS && Math.abs(a.endBeat - b.endBeat) < EPS;
}

/** The section whose span is exactly the loop (its ⟲ reads pressed), if any. */
export function loopedSection(model: Pick<TimelineModel, 'instances'>, loop: ArrangerLoop | null | undefined): TimelineInstance | undefined {
  if (!loop?.enabled) return undefined;
  return model.instances.find((inst) => sameRange(sectionLoop(inst), loop));
}

/**
 * A marker's position as a reader wants it: "5.1" (bar.beat in that section's
 * meter; the arrangement's end reads as the bar after the last), with the
 * clock when the tempo is known: "5.1 · 0:08.0".
 */
export function loopEdgeReadout(model: Pick<TimelineModel, 'instances' | 'totalBeats'>, beat: number, bpm?: number): string {
  const last = model.instances[model.instances.length - 1];
  const at = barBeatAt(model, beat) ?? (last ? `${last.startBar + last.lengthBars}.1` : '1.1');
  return bpm && bpm > 0 ? `${at} · ${formatClock(secondsAtBeat(beat, bpm), { tenths: true })}` : at;
}
