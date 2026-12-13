/**
 * MIDI tiling — repeat a shorter pattern to fill a longer scene loop.
 *
 * When a user imports a 2-bar part into a 4-bar scene we tile the notes ×2 so
 * the pattern fills the destination loop rather than playing once and leaving
 * silence. Notes are beat-based (`startTime`/`duration` in beats, 4 beats per
 * bar — the `tracks.midi_data` format read back by
 * `project-binding-service.getTrackMidiData`), so each repeat just shifts
 * `startTime` by one source-pattern length and the engine re-clip handles the
 * rest.
 *
 * Pure function — no DB, no engine. Scene lengths are always powers of two
 * (2/4/8/16), so when `destBars` exceeds `sourceBars` the ratio is a clean
 * integer; a non-integer or shrinking ratio returns the notes unchanged (the
 * import gate rejects source > dest before this is ever called).
 */

const BEATS_PER_BAR = 4;

/** Beat-based MIDI note, matching the `tracks.midi_data` JSON shape. */
export interface ImportMidiNote {
  pitch: number;
  /** Beat position within the clip. */
  startTime: number;
  /** Length in beats. */
  duration: number;
  velocity: number;
  channel?: number;
}

/**
 * Tile `notes` (a `sourceBars`-long pattern) to fill `destBars`. Returns a new
 * array; the input is not mutated. When `destBars <= sourceBars` or the ratio
 * is not a clean integer, returns a shallow copy of the original notes.
 */
export function tileMidiNotes(
  notes: ImportMidiNote[],
  sourceBars: number,
  destBars: number,
): ImportMidiNote[] {
  if (!Number.isFinite(sourceBars) || sourceBars <= 0) return notes.slice();
  if (!Number.isFinite(destBars) || destBars <= sourceBars) return notes.slice();

  const factor = Math.floor(destBars / sourceBars);
  if (factor <= 1) return notes.slice();

  const beatsPerRepeat = sourceBars * BEATS_PER_BAR;
  const tiled: ImportMidiNote[] = [];
  for (let k = 0; k < factor; k++) {
    const offset = k * beatsPerRepeat;
    for (const note of notes) {
      tiled.push({ ...note, startTime: note.startTime + offset });
    }
  }
  return tiled;
}
