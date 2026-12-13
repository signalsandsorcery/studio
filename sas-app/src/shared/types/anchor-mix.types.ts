/**
 * Anchor Mix wire types.
 *
 * These cross the IPC boundary (main `anchor-mix-service` → preload →
 * `AnchorMixModal`), so they live in `shared/` rather than beside the
 * service. Everything is dB unless the name says `Slider` — the renderer
 * never has to know about the 0-1 fader curve to draw the preview.
 */

/** What we learned about the anchor track by bouncing it fader-neutral. */
export interface AnchorMeasurement {
  trackDbId: string;
  engineTrackId: string;
  name: string;
  role: string | null;
  /** Peak of the fader-neutral render, dBFS. Independent of the fader. */
  rawPeakDb: number;
  /** The track's own fader, dB (converted from the stored slider position). */
  faderDb: number;
  /** The owning panel bus's fader, dB. 0 when there is no engaged bus. */
  busDb: number;
  /** rawPeakDb + faderDb + busDb — what the track actually peaks at today. */
  effectivePeakDb: number;
}

/** One track's planned fader move. */
export interface AnchorMixTrackMove {
  trackDbId: string;
  engineTrackId: string;
  name: string;
  fromDb: number;
  toDb: number;
  fromSlider: number;
  toSlider: number;
}

export type AnchorMixSkipReason = 'fader-off' | 'animated-fade' | 'no-engine-id';

export interface AnchorMixSkip {
  trackDbId: string;
  name: string;
  reason: AnchorMixSkipReason;
}

/** A track offered as an anchor in the picker. */
export interface AnchorMixCandidate {
  trackDbId: string;
  name: string;
  role: string | null;
}

export interface AnchorMixPlan {
  sceneId: string;
  anchor: AnchorMeasurement;
  targetPeakDb: number;
  /** The delta the target asked for, before the headroom clamp. */
  requestedDeltaDb: number;
  /** The delta actually planned, after the headroom clamp. */
  deltaDb: number;
  /**
   * Non-null when the requested move would have pushed a track outside the
   * fader range. The clamp is GLOBAL — the whole delta shrinks so relative
   * balance survives — so the anchor lands at `achievedAnchorPeakDb` rather
   * than at the requested target.
   */
  clamped: null | { reason: 'ceiling' | 'floor'; achievedAnchorPeakDb: number };
  tracks: AnchorMixTrackMove[];
  skipped: AnchorMixSkip[];
  warnings: string[];
  /** Tracks auto-considered for the anchor role, for the UI picker. */
  candidates: AnchorMixCandidate[];
}

/** Every track in the scene, for the modal's anchor picker. */
export interface AnchorMixSceneTrack {
  trackDbId: string;
  name: string;
  role: string | null;
}

export interface AnchorMixPlanResponse {
  success: boolean;
  plan?: AnchorMixPlan;
  error?: string;
}

export interface AnchorMixApplyResponse {
  success: boolean;
  plan?: AnchorMixPlan;
  moved?: string[];
  failed?: string[];
  error?: string;
}

/** Target presets offered by the modal, in dBFS. */
export const ANCHOR_MIX_TARGET_PRESETS: readonly number[] = [-3, -6, -8, -10, -12];

/** Bounds enforced by both the tool and the modal. */
export const ANCHOR_MIX_TARGET_MIN_DB = -24;
export const ANCHOR_MIX_TARGET_MAX_DB = 0;
