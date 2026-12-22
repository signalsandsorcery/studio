import type { ReadMidiResult, PluginMidiNote } from '../../shared/types/plugin-sdk.types';

/**
 * A host's answer to `readMidiNotes` / `readImportableTrackMidi` as the SDK declares it: `{ clips }`.
 *
 * The Desktop host answers in that shape. The browser host's store answers `{ notes }` (the track's notes, no clip
 * times), and its own readers depend on that. Panels read `clips[0].notes`, so without this the piano roll of a
 * browser track opened empty, and the first edit there saved over the track's notes. A track without notes has no
 * clip, on every host.
 */
export function asReadMidiResult(answer: unknown): ReadMidiResult {
  if (typeof answer !== 'object' || answer === null) return { clips: [] };
  if ('clips' in answer && Array.isArray(answer.clips)) return answer as ReadMidiResult;
  const notes = 'notes' in answer && Array.isArray(answer.notes) ? (answer.notes as PluginMidiNote[]) : [];
  return { clips: notes.length > 0 ? [{ startTime: 0, endTime: 0, notes }] : [] };
}
