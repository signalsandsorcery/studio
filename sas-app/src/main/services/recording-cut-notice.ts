/**
 * A recording the engine had to end by itself. The engine keeps what was recorded and says why on the take's last
 * file (`recording.chunkFinalized {interrupted}`); nobody pressed Stop, so without a word here a musician plays on
 * into nothing. A take that ended before its first sound has no file; the engine says that with a notice of its own.
 */
import type { EngineEvent } from '../../audio-engine/engine-client';
import * as path from 'node:path';
import { RECORDING_GAP_TITLE, recordingGapOf, recordingGapWords, type RecordedPass } from '../../shared/recording-gap';

export interface RecordingCutNotice {
  type: 'error' | 'warning';
  title: string;
  message: string;
  duration: number;
}

/** The engine process itself ended (engine-gone.ts): the take has no last file yet, the next engine finds it. */
export const ENGINE_GONE = 'engineGone';

const CAUSES: Readonly<Record<string, string>> = {
  noSpace: 'The disk is full. Free some space, then record again.',
  ioError: "The recording could not be written to the disk. Check the disk and its free space, then record again.",
  diskTooSlow: 'The disk could not keep up. Close other programs that use it, or record to a faster disk.',
  deviceLost: 'The input was disconnected. Connect it again, or pick another input.',
  rateChanged: "The input's sample rate changed. Record again to use the new one.",
  clockReset: 'The input restarted. Record again.',
  budgetReached: 'It reached the longest length one recording can have.',
};

/**
 * Why a take ended by itself, and whether it left no file at all (the engine then says it with
 * `projectNotice {kind: "takeEndedEmpty", why}`). Null: an ordinary chunk, or a stop the user asked for.
 */
export function recordingEnded(event: Pick<EngineEvent, 'eventName' | 'params'>): { reason: string; empty: boolean } | null {
  const empty = event.eventName === 'projectNotice' && event.params?.kind === 'takeEndedEmpty';
  if (!empty && event.eventName !== 'recording.chunkFinalized') return null;
  const why = empty ? event.params?.why : event.params?.interrupted;
  // "superseded": the user started another recording.
  if (typeof why !== 'string' || why === '' || why === 'superseded') return null;
  return { reason: why, empty };
}

/** The words for a take that ended by itself, or null ({@link recordingEnded}). */
export function recordingCutNotice(event: Pick<EngineEvent, 'eventName' | 'params'>): RecordingCutNotice | null {
  const ended = recordingEnded(event);
  if (!ended) return null;
  const why = ended.reason;
  if (why === ENGINE_GONE) {
    return {
      type: 'error',
      title: 'Recording stopped',
      message: 'The audio engine stopped and starts again. What you played until then is kept: what is not on a track waits under "Recorded takes" in the Recorder.',
      duration: 0,
    };
  }
  return {
    type: 'error',
    title: 'Recording stopped',
    message: `${CAUSES[why] ?? 'The audio engine had to end it.'} ${ended.empty ? 'Nothing was recorded.' : 'What you played until then is kept.'}`,
    duration: 0,
  };
}

/** The words for sound that is missing in a recording, on its last file, or null. `passesOf`: the takes of the recording in this folder. */
export function recordingGapNotice(event: Pick<EngineEvent, 'eventName' | 'params'>, passesOf: (sessionId: string) => RecordedPass[]): RecordingCutNotice | null {
  if (event.eventName !== 'recording.chunkFinalized') return null;
  const gap = recordingGapOf(event.params), rate = event.params?.sampleRate;
  if (!gap || typeof rate !== 'number' || !(rate > 0)) return null;
  const passes = passesOf(path.basename(path.dirname(String(event.params?.filePath))));
  return { type: 'warning', title: RECORDING_GAP_TITLE, message: recordingGapWords(gap, rate, passes), duration: 0 };
}
