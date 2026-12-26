/**
 * Vertical intensity layering helpers (SAS-079).
 *
 * Maps a normalized intensity macro `[0, 1]` to a smooth cosine-faded linear
 * gain for a stem/layer band (`bed`, `low`, `mid`, `high`, `peak`), mirroring
 * the Blueprint 13 adaptive-soundtrack layering concept.
 */

export type IntensityBandName = 'bed' | 'low' | 'mid' | 'high' | 'peak';

export interface IntensityBand {
  /** Lower edge of full-level region in `[0, 1]`. */
  min: number;
  /** Upper edge of full-level region in `[0, 1]`. */
  max: number;
  /** Width of the smooth cosine fade outside `[min, max]` (default `0.15`). */
  fadeWidth?: number;
}

export const INTENSITY_BANDS: Readonly<Record<IntensityBandName, IntensityBand>> = {
  bed: { min: 0, max: 1, fadeWidth: 0 },
  low: { min: 0, max: 0.4, fadeWidth: 0.15 },
  mid: { min: 0.3, max: 0.75, fadeWidth: 0.15 },
  high: { min: 0.55, max: 1, fadeWidth: 0.15 },
  peak: { min: 0.8, max: 1, fadeWidth: 0.15 },
};

const DEFAULT_FADE_WIDTH = 0.15;

/**
 * Compute smooth linear gain in `[0, 1]` for `intensity` against `band`.
 *
 * - Clamps `intensity` to `[0, 1]`.
 * - Returns `1` inside `[min, max]` (and down to `0` if `min <= 0`, up to `1` if `max >= 1`).
 * - Applies a smooth raised-cosine fade across `fadeWidth` outside the edges.
 * - Returns `0` beyond `fadeWidth`.
 */
export function intensityBandGain(intensity: number, band: IntensityBand): number {
  if (!Number.isFinite(intensity)) return 0;
  const x = Math.max(0, Math.min(1, intensity));
  const lo = Math.min(band.min, band.max);
  const hi = Math.max(band.min, band.max);
  const fade =
    band.fadeWidth !== undefined && Number.isFinite(band.fadeWidth) && band.fadeWidth >= 0
      ? band.fadeWidth
      : DEFAULT_FADE_WIDTH;

  if (x >= lo && x <= hi) return 1;
  if (x < lo) {
    if (lo <= 0) return 1;
    if (fade <= 0) return 0;
    const d = lo - x;
    if (d >= fade) return 0;
    return 0.5 * (1 + Math.cos((Math.PI * d) / fade));
  }
  // x > hi
  if (hi >= 1) return 1;
  if (fade <= 0) return 0;
  const d = x - hi;
  if (d >= fade) return 0;
  return 0.5 * (1 + Math.cos((Math.PI * d) / fade));
}
