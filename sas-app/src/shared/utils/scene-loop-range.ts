/**
 * Sub-scene loop range — pure types + normalization shared by the main-process
 * scene-loop-range-service, the IPC/tool surface, and the renderer's bracket
 * drag math (SceneBarTrack). No I/O, no electron imports.
 *
 * A loop range is EPHEMERAL, session-only playback state (Steve's call,
 * 2026-08-21): it confines LOOP-A's transport loop window to bars
 * [startBar, endBar) of a scene. It is deliberately NOT persisted and has
 * ZERO effect on freezing/bouncing/renders — a bounced track is always the
 * full scene length (renders read length_bars from the DB and the C++
 * SceneRenderer bounces an explicit TimeRange(0, duration) that never
 * consults the live transport loop window).
 *
 * Conventions: bars are 0-based, endBar is EXCLUSIVE, minimum window is one
 * bar, and a range covering the whole scene normalizes to "no sub-loop"
 * (null) so the default full-scene behavior stays byte-identical.
 */

export interface SceneLoopRange {
  /** First bar inside the loop window (0-based). */
  startBar: number;
  /** First bar AFTER the loop window (exclusive; <= sceneBars). */
  endBar: number;
}

export type LoopRangeNormalizeResult =
  | { kind: 'full' }
  | { kind: 'range'; range: SceneLoopRange }
  | { kind: 'invalid'; error: string };

/**
 * Validate a requested loop range against a scene's bar count.
 * 'full' = the request covers the whole scene (treat as "clear the sub-loop").
 */
export function normalizeLoopRange(
  startBar: number,
  endBar: number,
  sceneBars: number
): LoopRangeNormalizeResult {
  if (!Number.isInteger(sceneBars) || sceneBars < 1) {
    return { kind: 'invalid', error: `sceneBars must be a positive integer (got ${sceneBars})` };
  }
  if (!Number.isInteger(startBar) || !Number.isInteger(endBar)) {
    return {
      kind: 'invalid',
      error: `startBar/endBar must be integers (got ${startBar}/${endBar})`,
    };
  }
  if (startBar < 0 || endBar > sceneBars) {
    return {
      kind: 'invalid',
      error: `loop range [${startBar}, ${endBar}) is outside the scene's 0..${sceneBars} bars`,
    };
  }
  if (endBar - startBar < 1) {
    return {
      kind: 'invalid',
      error: `loop range must span at least one bar (got [${startBar}, ${endBar}))`,
    };
  }
  if (startBar === 0 && endBar === sceneBars) {
    return { kind: 'full' };
  }
  return { kind: 'range', range: { startBar, endBar } };
}

/**
 * Drag-friendly clamp: force the pair into a valid >=1-bar window inside the
 * scene instead of erroring (the UI pins the moving handle against the other
 * one). Returns null when the result covers the whole scene ("no sub-loop").
 */
export function clampLoopRangeForDrag(
  startBar: number,
  endBar: number,
  sceneBars: number
): SceneLoopRange | null {
  if (!Number.isInteger(sceneBars) || sceneBars < 1) return null;
  const start = Math.min(Math.max(Math.round(startBar), 0), sceneBars - 1);
  const end = Math.min(Math.max(Math.round(endBar), start + 1), sceneBars);
  if (start === 0 && end === sceneBars) return null;
  return { startBar: start, endBar: end };
}

/**
 * Map a pointer's clientX to the nearest bar boundary (0..bars inclusive) on
 * a track of the given left/width. Zero/negative widths (jsdom) degrade to
 * bar 0 instead of NaN.
 */
export function barFromClientX(
  clientX: number,
  rectLeft: number,
  rectWidth: number,
  bars: number
): number {
  const width = Math.max(1, rectWidth);
  const frac = Math.min(Math.max((clientX - rectLeft) / width, 0), 1);
  return Math.round(frac * bars);
}
