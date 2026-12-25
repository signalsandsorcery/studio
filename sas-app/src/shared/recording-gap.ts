/**
 * Sound that is missing in a recording: the input gave it, but it never arrived (the computer was too busy). It is
 * silence in the take, so everything after it keeps its place. Counted in frames of the take, from its first one.
 */
export interface RecordingGap {
  lostFrames: number;
  /** Where the first gap begins. */
  lostAtFrame: number;
  /** How many gaps, when there is more than one. */
  lostCount?: number;
}

const count = (value: unknown): number => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0);

/** What a take's last message or a Stop says of it; null when nothing is missing, or when an engine does not say. */
export function recordingGapOf(said: unknown): RecordingGap | null {
  const v = said !== null && typeof said === 'object' ? (said as Record<string, unknown>) : {};
  const lostFrames = count(v.lostFrames);
  if (lostFrames === 0) return null;
  const lostCount = count(v.lostCount);
  return { lostFrames, lostAtFrame: count(v.lostAtFrame), ...(lostCount > 1 ? { lostCount } : {}) };
}

export const RECORDING_GAP_TITLE = 'Part of the recording is missing';

export function recordingGapWords({ lostFrames, lostAtFrame, lostCount = 1 }: RecordingGap, rate: number): string {
  const seconds = lostFrames / rate, at = Math.floor(lostAtFrame / rate);
  const missing = seconds < 0.1 ? 'Less than 0.1 s of this recording is missing' : `${seconds.toFixed(1)} s of this recording are missing`;
  const place = `${Math.floor(at / 60)}:${String(at % 60).padStart(2, '0')}`;
  return `${missing} ${lostCount > 1 ? `in ${lostCount} places, the first at ${place}` : `at ${place}`}. There is silence in ${lostCount > 1 || seconds >= 0.1 ? 'their' : 'its'} place.`;
}
