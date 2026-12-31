/**
 * Sound that is missing in a recording: the input gave it, but it never arrived (the computer was too busy). It is
 * silence in its place, so everything after it stays where it was. Counted in frames from the recording's first one,
 * also when it was cut into a take for each pass of the loop.
 */
export interface RecordingGap {
  lostFrames: number;
  /** Where the first gap begins. */
  lostAtFrame: number;
  /** How many gaps, when there is more than one. */
  lostCount?: number;
}

const count = (value: unknown): number => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0);

/** One take of a recording over a loop: its number for a person, and its frames in the recording. */
export interface RecordedPass { number: number; start: number; end: number }

/** What a take's last message or a Stop says of it; null when nothing is missing, or when an engine does not say (then nobody knows). */
export function recordingGapOf(said: unknown): RecordingGap | null {
  const v = said !== null && typeof said === 'object' ? (said as Record<string, unknown>) : {};
  const lostFrames = count(v.lostFrames);
  if (lostFrames === 0) return null;
  const lostCount = count(v.lostCount);
  return { lostFrames, lostAtFrame: count(v.lostAtFrame), ...(lostCount > 1 ? { lostCount } : {}) };
}

export const RECORDING_GAP_TITLE = 'Part of the recording is missing';

/** `passes`: the takes of the recording. With more than one, the place is named in the take that has it. */
export function recordingGapWords({ lostFrames, lostAtFrame, lostCount = 1 }: RecordingGap, rate: number, passes: readonly RecordedPass[] = []): string {
  const pass = passes.length > 1 ? passes.find(({ start, end }) => start <= lostAtFrame && lostAtFrame < end) : undefined;
  const seconds = lostFrames / rate, at = Math.floor((lostAtFrame - (pass?.start ?? 0)) / rate);
  const missing = seconds < 0.1 ? 'Less than 0.1 s of this recording is missing' : `${seconds.toFixed(1)} s of this recording are missing`;
  const time = `${Math.floor(at / 60)}:${String(at % 60).padStart(2, '0')}`, place = pass ? `in its take ${pass.number} at ${time}` : `at ${time}`;
  return `${missing} ${lostCount > 1 ? `in ${lostCount} places, the first ${place}` : place}. There is silence in ${lostCount > 1 || seconds >= 0.1 ? 'their' : 'its'} place.`;
}
