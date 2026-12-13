/**
 * Bar-loop geometry (2026-09-13) — the ONE TypeScript statement of how a
 * `loop` treatment reads its stem, shared by the brain (generator/src/loops.ts)
 * and the web grid.
 *
 * A loop replaces a lane's plain audio across `[bar, bar + bars - 1]` with
 * repeats of a SOURCE window `[src_bar, src_bar + window_bars)` of the stem's
 * loop, each repeat starting on a downbeat (a ragged final repeat plays the
 * window's head).
 *
 * PARITY: an EXACT mirror of the render compiler
 * (sas-gateway/app/worker/compiler.py `_loop_range` / `_loop_window`) and the
 * Ableton exporter (sas-app ableton-mix-export-service.ts `loopRange` /
 * `loopWindow`). Every copy is pinned by the same LOOP_VECTORS table.
 */

export const LOOP_TREATMENT = 'loop';

export interface LoopTreatmentLike {
  bar: number;
  params?: object;
}

export interface LoopGeometry {
  /** First replaced bar — block-local, 1-based. */
  startBar: number;
  /** Last replaced bar (inclusive). */
  endBar: number;
  /** Source window length in bars. */
  windowBars: number;
  /** 1-based bar inside the stem's loop where the window starts. */
  srcBar: number;
}

function paramsOf(t: LoopTreatmentLike): Record<string, unknown> {
  return (t.params ?? {}) as Record<string, unknown>;
}

function intParam(value: unknown, fallback: number): number {
  const n = Math.trunc(Number(value));
  return value === undefined || !Number.isFinite(n) ? fallback : n;
}

/**
 * Block-local bars a loop REPLACES: `[bar, bar + bars - 1]` clamped to the
 * block (`bars` defaults to `window_bars`, then 1); null when the loop starts
 * outside the block.
 */
export function loopRange(
  t: LoopTreatmentLike,
  lengthBars: number
): { startBar: number; endBar: number } | null {
  const params = paramsOf(t);
  const startBar = Math.trunc(t.bar);
  const count = Math.max(1, intParam(params.bars ?? params.window_bars, 1));
  const endBar = Math.min(startBar + count - 1, lengthBars);
  if (!Number.isFinite(startBar) || startBar < 1 || startBar > endBar) return null;
  return { startBar, endBar };
}

/**
 * The SOURCE window a loop replays: `window_bars` (default 1) clamped to the
 * stem's loop; `src_bar` (default: the in-phase source bar of `bar`) clamped
 * so the window never runs past the stem's end.
 */
export function loopWindow(
  t: LoopTreatmentLike,
  stemBars: number
): { windowBars: number; srcBar: number } {
  const params = paramsOf(t);
  const windowBars = Math.max(1, Math.min(intParam(params.window_bars, 1), stemBars));
  const inPhase = ((Math.trunc(t.bar) - 1) % stemBars) + 1;
  const srcBar = Math.max(1, Math.min(intParam(params.src_bar, inPhase), stemBars - windowBars + 1));
  return { windowBars, srcBar };
}

/** Range + window in one call; null when the loop starts outside the block. */
export function loopGeometry(
  t: LoopTreatmentLike,
  lengthBars: number,
  stemBars: number
): LoopGeometry | null {
  const range = loopRange(t, lengthBars);
  if (!range) return null;
  return { ...range, ...loopWindow(t, stemBars) };
}

/** The 1-based source bar a loop plays at block bar `bar`, or null outside its range. */
export function loopSourceBarAt(geometry: LoopGeometry, bar: number): number | null {
  if (bar < geometry.startBar || bar > geometry.endBar) return null;
  return geometry.srcBar + ((bar - geometry.startBar) % geometry.windowBars);
}
