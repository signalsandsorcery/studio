/**
 * Pure zero-Node scene/contract bar-count clamping helper shared across
 * music-engine contract expansion and Web Lab project persistence/import.
 */

export const SCENE_BARS_MIN = 1;
export const SCENE_BARS_MAX = 64;
export const DEFAULT_SCENE_BARS = 4;

export function clampSceneBars(raw: unknown, fallback = DEFAULT_SCENE_BARS): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.max(SCENE_BARS_MIN, Math.min(SCENE_BARS_MAX, Math.round(raw)));
}
