/** A track's volume curve: what a song keeps of it (`meta.volumeLane`), what a call may set, and how it moves a fader. */
export interface VolumeLanePoint { time: number; db: number }

const MAX_POINTS = 10_000;
const MIN_DB = -80;
const MAX_DB = 6;

/** The points of a `setTrackVolumeAutomation` call in time order, or the words that refuse all of them. */
export function volumeLaneFrom(raw: unknown): VolumeLanePoint[] | string {
  if (!Array.isArray(raw)) return 'points must be an array of {time, db}';
  if (raw.length > MAX_POINTS) return `Too many points (${raw.length}, max ${MAX_POINTS})`;
  const points: VolumeLanePoint[] = [];
  for (const [i, point] of raw.entries()) {
    const { time, db } = (point ?? {}) as { time?: unknown; db?: unknown };
    if (typeof time !== 'number' || !Number.isFinite(time) || typeof db !== 'number' || !Number.isFinite(db)) {
      return `point ${i} must be {time: seconds, db: number}`;
    }
    points.push({ time: Math.max(0, time), db: Math.min(MAX_DB, Math.max(MIN_DB, db)) });
  }
  return points.sort((a, b) => a.time - b.time);
}

/** A stored curve, made safe. Empty when there is none or it cannot be read. */
export function toVolumeLane(raw: unknown): VolumeLanePoint[] {
  const points = raw === undefined ? [] : volumeLaneFrom(raw);
  return typeof points === 'string' ? [] : points;
}

/** The curve as the engine moves it: straight lines between places of the fader, whose travel is 20 dB per factor e. */
export const lanePlaces = (points: readonly VolumeLanePoint[]): Array<{ time: number; place: number }> =>
  points.map(({ time, db }) => ({ time, place: Math.exp((db - MAX_DB) / 20) }));

/** The points' times are rounded to a millisecond. */
const SAME_END_S = 0.002;

/**
 * A fade or a crossfade lasts as long as its scene, and its points are in seconds: when the scene's length in seconds
 * goes from `was` to `now`, the curve that ends with the scene goes with it. Null for any other curve, which stays.
 */
export function laneAtNewLength(points: readonly VolumeLanePoint[], was: number, now: number): VolumeLanePoint[] | null {
  const end = points.at(-1)?.time ?? 0;
  if (points.length < 2 || !(now > 0) || !Number.isFinite(now) || now === was || Math.abs(end - was) > SAME_END_S) return null;
  return points.map(({ time, db }) => ({ time: Math.round((time / end) * now * 1000) / 1000, db }));
}
