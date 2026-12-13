/**
 * Loop-phase arithmetic shared by lowering and geometry — the same rule as
 * the render compiler's `_wrap` (sas-gateway compiler.py, S-056): beat values
 * within PHASE_EPS of a loop boundary ARE the boundary (float noise, not
 * music: a 1/960-qn tick is ~1e-3).
 */
export const PHASE_EPS = 1e-9;

/** `beats` mod `loopBeats`, in [0, loopBeats), snapping float noise at either edge to 0. */
export function wrapPhase(beats: number, loopBeats: number): number {
  let phase = beats % loopBeats;
  if (phase < 0) phase += loopBeats;
  return phase < PHASE_EPS || loopBeats - phase < PHASE_EPS ? 0 : phase;
}
