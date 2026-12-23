/**
 * A recording the engine had to end by itself. The engine keeps what was recorded and says why on the take's last
 * file (`recording.chunkFinalized {interrupted}`); nobody pressed Stop, so without a word here a musician plays on
 * into nothing.
 */
import type { EngineEvent } from '../../audio-engine/engine-client';

export interface RecordingCutNotice {
  type: 'error';
  title: string;
  message: string;
  duration: number;
}

const CAUSES: Readonly<Record<string, string>> = {
  noSpace: 'The disk is full. Free some space, then record again.',
  ioError: "The recording could not be written to the disk. Check the disk and its free space, then record again.",
  diskTooSlow: 'The disk could not keep up. Close other programs that use it, or record to a faster disk.',
  deviceLost: 'The input was disconnected. Connect it again, or pick another input.',
  rateChanged: "The input's sample rate changed. Record again to use the new one.",
  clockReset: 'The input restarted. Record again.',
  budgetReached: 'It reached the longest length one recording can have.',
};

/** The words for a take that ended by itself, or null: an ordinary chunk, or a stop the user asked for. */
export function recordingCutNotice(event: Pick<EngineEvent, 'eventName' | 'params'>): RecordingCutNotice | null {
  if (event.eventName !== 'recording.chunkFinalized') return null;
  const why = event.params?.interrupted;
  // "superseded": the user started another recording.
  if (typeof why !== 'string' || why === '' || why === 'superseded') return null;
  return {
    type: 'error',
    title: 'Recording stopped',
    message: `${CAUSES[why] ?? 'The audio engine had to end it.'} What you played until then is kept.`,
    duration: 0,
  };
}
