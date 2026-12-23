/** How a loop's measured content becomes whole bars at a scene's tempo. Pure, for both hosts. */

/** Plausible whole-bar loop lengths a near-miss content span may snap to. */
export const MUSICAL_BARS: readonly number[] = [1, 2, 4, 8, 16];

/** Snap a near-miss implied-bar count to a musical length within this tolerance (1/16 bar). */
const FIT_SNAP_TOLERANCE_BARS = 0.0625;

/**
 * Max distance (bars) between the measured content and the nearest whole-bar
 * count for the content-length stretch to apply. A clearly-fractional length
 * (e.g. a deliberate 2.3-bar phrase) sits outside this and is left to the legacy
 * path, which preserves it rather than forcing it onto whole bars. Quarter-bar:
 * absorbs tempo-detection + tail error on whole-bar loops without corrupting a
 * genuinely odd one.
 */
const CONTENT_FIT_CONFIDENCE_BARS = 0.25;

/** Legacy desktop engine time-stretch rate guard (mirrors cmd_time_stretch.cpp). */
export const MIN_STRETCH_RATE = 0.5;
export const MAX_STRETCH_RATE = 2.0;

export interface ContentStretchPlan {
  /** Whole-bar count the measured content represents (post octave-fold). */
  impliedBars: number;
  /** Source tempo that lands the stretched content exactly on the target grid. */
  effectiveSourceBpm: number;
  /** `targetBpm / effectiveSourceBpm` — guaranteed within [0.5, 2.0]. */
  rate: number;
  /** True when octave-folding was applied to bring the rate in range. */
  octaveFolded: boolean;
}

/**
 * From a measured content span + the stored (possibly wrong/rounded) source BPM,
 * derive how many whole bars the content is and an EFFECTIVE source tempo that
 * makes the stretched content fill exactly `impliedBars` bars at the target —
 * independent of the stored BPM being wrong.
 *
 * `effectiveSourceBpm = impliedBars * 240 / contentSpanSec`. Feeding that as the
 * stretch source makes the post-stretch content span exactly `impliedBars` bars
 * at `targetBpm` (verified empirically: mean grid error 0.20 → 0.01 bars).
 *
 * Octave-folds (doubles/halves the bar count) to keep the rate inside the
 * engine's [0.5, 2.0] guard — which, as a useful side effect, tends to recover
 * the true tempo for half/double-time detection errors. Returns `null` when no
 * in-range plan exists (caller falls back to the legacy BPM-ratio path).
 *
 * Pure — no I/O. Exported for unit tests.
 */
export function planContentStretch(
  contentSpanSec: number,
  storedBpm: number,
  targetBpm: number,
): ContentStretchPlan | null {
  if (!(contentSpanSec > 0) || !(storedBpm > 0) || !(targetBpm > 0)) return null;

  const barSecStored = 240 / storedBpm;
  const rawBars = contentSpanSec / barSecStored;
  let impliedBars = Math.max(1, Math.round(rawBars));
  // Musical-set gate: snap a near-miss to {1,2,4,8,16} (absorbs measurement +
  // rounding noise near a power-of-two), but leave a genuinely odd-length loop
  // (e.g. a real 3- or 6-bar phrase) on its rounded value.
  for (const m of MUSICAL_BARS) {
    if (Math.abs(rawBars - m) <= FIT_SNAP_TOLERANCE_BARS) {
      impliedBars = m;
      break;
    }
  }

  // Confidence gate: only treat the content as whole-bar when it sits within a
  // quarter-bar of an integer count at the stored tempo. A clearly-fractional
  // length is a deliberate odd loop → fall back to legacy (preserve it).
  if (Math.abs(rawBars - impliedBars) > CONTENT_FIT_CONFIDENCE_BARS) return null;

  let octaveFolded = false;
  let bars = impliedBars;
  let eff = (bars * 240) / contentSpanSec;
  let rate = targetBpm / eff;
  let guard = 0;
  while (rate > MAX_STRETCH_RATE && guard < 8) {
    bars *= 2;
    eff = (bars * 240) / contentSpanSec;
    rate = targetBpm / eff;
    octaveFolded = true;
    guard++;
  }
  while (rate < MIN_STRETCH_RATE && bars % 2 === 0 && bars >= 2 && guard < 8) {
    bars /= 2;
    eff = (bars * 240) / contentSpanSec;
    rate = targetBpm / eff;
    octaveFolded = true;
    guard++;
  }
  if (rate < MIN_STRETCH_RATE || rate > MAX_STRETCH_RATE) return null;

  return { impliedBars: bars, effectiveSourceBpm: eff, rate, octaveFolded };
}

/**
 * Plan for an ARBITRARY-length loop: pad it with silence up to the next
 * musical length instead of tiling its raw (off-grid) period.
 *
 * A 3.25-bar import becomes a 4-bar loop with 0.75 bar of silence appended; a
 * 6-bar phrase becomes 8; anything up to 16 bars is supported. `contentSpanSec`
 * is the full AUDIBLE span (silence stripped at both ends, decay tails kept —
 * padding must never cut audio), measured at `sourceBpm`. A span already within
 * 1/16 bar above a musical length rounds DOWN to it (4.03 → 4, not 8). Returns
 * null when the loop is longer than 16 bars or the stretch rate is out of the
 * engine's range (caller falls back to legacy). Pure — exported for tests.
 */
export function planPaddedLoop(
  contentSpanSec: number,
  sourceBpm: number,
  targetBpm: number,
): ContentStretchPlan | null {
  if (!(contentSpanSec > 0) || !(sourceBpm > 0) || !(targetBpm > 0)) return null;
  const rawBars = contentSpanSec / (240 / sourceBpm);
  const padded = MUSICAL_BARS.find((m) => m >= rawBars - FIT_SNAP_TOLERANCE_BARS);
  if (padded == null) return null;
  const rate = targetBpm / sourceBpm;
  if (rate < MIN_STRETCH_RATE || rate > MAX_STRETCH_RATE) return null;
  return { impliedBars: padded, effectiveSourceBpm: sourceBpm, rate, octaveFolded: false };
}
