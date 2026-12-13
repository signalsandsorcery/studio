/**
 * Anchor Mix — the pure math, shared by the main-process service and the
 * renderer modal.
 *
 * It lives here (no I/O, no electron, no better-sqlite3) so the modal can
 * re-derive a whole preview when the user changes the target dB, WITHOUT a
 * second measurement bounce. That is only sound because the measurement is
 * taken fader-neutral: `anchor.rawPeakDb` does not move when faders do, so
 * one render answers every target.
 */

import {
  DB_MAX,
  DB_MIN,
  SLIDER_UNITY,
  dbToSlider,
  sliderToDb,
} from './volume-conversion';
import type { AnchorMixPlan, AnchorMixTrackMove } from '../types/anchor-mix.types';

/** The fader a track sits at today, in dB. A missing volume means unity. */
export function trackFaderDb(volume: number | null | undefined): number {
  return sliderToDb(typeof volume === 'number' ? volume : SLIDER_UNITY);
}

/** A fader parked at (or below) zero is deliberately OFF — Anchor Mix leaves it there. */
export function isFaderOff(volume: number | null | undefined): boolean {
  return typeof volume === 'number' && volume <= 0;
}

export interface HeadroomClampResult {
  deltaDb: number;
  clamped: null | { reason: 'ceiling' | 'floor' };
}

/**
 * Clamp a requested delta so that NO movable track leaves the fader range.
 *
 * Global by design. Clamping tracks individually would change their levels
 * relative to each other, which is exactly what Anchor Mix promises not to
 * do — and it would also make the move non-invertible, breaking Undo.
 */
export function clampDeltaToHeadroom(
  requestedDeltaDb: number,
  movableFaderDbs: number[]
): HeadroomClampResult {
  if (movableFaderDbs.length === 0) return { deltaDb: 0, clamped: null };
  const maxUp = DB_MAX - Math.max(...movableFaderDbs);
  const maxDown = DB_MIN - Math.min(...movableFaderDbs);
  if (requestedDeltaDb > maxUp) return { deltaDb: maxUp, clamped: { reason: 'ceiling' } };
  if (requestedDeltaDb < maxDown) return { deltaDb: maxDown, clamped: { reason: 'floor' } };
  return { deltaDb: requestedDeltaDb, clamped: null };
}

/** Shift one already-planned move to a new delta. */
export function shiftMove(move: AnchorMixTrackMove, deltaDb: number): AnchorMixTrackMove {
  const toDb = Math.max(DB_MIN, Math.min(DB_MAX, move.fromDb + deltaDb));
  return { ...move, toDb, toSlider: dbToSlider(toDb) };
}

/**
 * Re-derive a whole plan for a different target peak, reusing the
 * measurement. Pure — the caller can run this on every keystroke.
 *
 * `warnings`, `skipped` and `candidates` carry over unchanged: none of them
 * depend on the target (a non-unity bus is still a non-unity bus, an
 * Animate-owned fader is still Animate-owned).
 */
export function recomputePlanForTarget(plan: AnchorMixPlan, targetPeakDb: number): AnchorMixPlan {
  const requestedDeltaDb = targetPeakDb - plan.anchor.effectivePeakDb;
  const { deltaDb, clamped } = clampDeltaToHeadroom(
    requestedDeltaDb,
    plan.tracks.map((t) => t.fromDb)
  );
  return {
    ...plan,
    targetPeakDb,
    requestedDeltaDb,
    deltaDb,
    clamped: clamped
      ? { ...clamped, achievedAnchorPeakDb: plan.anchor.effectivePeakDb + deltaDb }
      : null,
    tracks: plan.tracks.map((t) => shiftMove(t, deltaDb)),
  };
}

/** `-8.0 dB` / `+3.2 dB` — one formatting rule for the modal and the tool. */
export function formatDb(db: number): string {
  return `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
}
