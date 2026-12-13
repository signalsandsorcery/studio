/**
 * Grid glyph geometry for a `loop` treatment (brain-0.19.0): the replaced
 * range on the timeline, where each repeat starts, and whether the lane is
 * following another layer's harmonic hold. Pure — the canvas paint in
 * ArrangementGrid consumes it; geometry comes from the contract's loops.ts so
 * the grid can never disagree with the render or the Ableton export.
 */
import { loopGeometry } from '@signalsandsorcery/arranger-contract';

export interface LoopGlyph {
  /** Timeline quarter notes (absolute) the loop replaces. */
  startQn: number;
  endQn: number;
  /** Absolute qn of every repeat's downbeat, first included. */
  repeatStartsQn: number[];
  /** 1-based source bar each repeat starts from. */
  srcBar: number;
  /** True on a harmonic-hold mirror (params.follows). */
  follows: boolean;
}

export function loopGlyph(
  t: { bar: number; params?: Record<string, number | string> },
  blockStartQn: number,
  qnPerBar: number,
  lengthBars: number,
  stemBars: number
): LoopGlyph | null {
  const geometry = loopGeometry(t, lengthBars, Math.max(1, stemBars));
  if (!geometry) return null;
  const repeatStartsQn: number[] = [];
  for (let bar = geometry.startBar; bar <= geometry.endBar; bar += geometry.windowBars) {
    repeatStartsQn.push(blockStartQn + (bar - 1) * qnPerBar);
  }
  return {
    startQn: blockStartQn + (geometry.startBar - 1) * qnPerBar,
    endQn: blockStartQn + geometry.endBar * qnPerBar,
    repeatStartsQn,
    srcBar: geometry.srcBar,
    follows: typeof t.params?.follows === 'string',
  };
}
