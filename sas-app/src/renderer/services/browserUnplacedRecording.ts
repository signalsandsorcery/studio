/** A recording that ended after another tab changed the project: no track can take it here, so the musician gets the file. */
import type { RecordingChunkFinalizedEvent } from '../../shared/types/plugin-sdk.types';
import { changedInAnotherTab } from './browserProjectSession';
import { askBeforeLeaving } from './browserRecorder';
import { readAudioPath } from './browserSamples';
import { takeWav } from './browserTakes';

export const UNPLACED_RECORDING_EVENT = 'sas:unplaced-recording';
const WAV_HEADER = 44;
let held: readonly RecordingChunkFinalizedEvent[] = [];

export const hasUnplacedRecording = (): boolean => held.length > 0;

export function holdUnplacedRecording(takes: readonly RecordingChunkFinalizedEvent[]): void {
  if (!takes.length || !changedInAnotherTab()) return;
  held = takes;
  window.addEventListener('beforeunload', askBeforeLeaving);
  window.dispatchEvent(new Event(UNPLACED_RECORDING_EVENT));
}

/** All takes end to end, as they were played: each began on the frame the one before it ended. */
export async function downloadUnplacedRecording(): Promise<void> {
  const parts = await Promise.all(held.map(async ({ filePath }) => new Int16Array((await readAudioPath(filePath)).slice(WAV_HEADER))));
  const samples = new Int16Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) { samples.set(part, at); at += part.length; }
  const url = URL.createObjectURL(new Blob([takeWav(samples, held[0].sampleRate)], { type: 'audio/wav' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'recording.wav';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  window.removeEventListener('beforeunload', askBeforeLeaving);
}
