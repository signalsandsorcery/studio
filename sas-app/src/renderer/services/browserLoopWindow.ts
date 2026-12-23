/**
 * Loop markers on Web: while a scene plays, only the bars between them repeat. Each clip is cut to those bars and
 * loops at their length, so the audio thread keeps the loop exact and no timer takes part.
 *
 * Playback only, and only until the page is closed, as on Desktop: a freeze, an export and the saved project always
 * have the whole scene.
 */
export interface LoopWindow { startBeat: number; beats: number }

interface Note { pitch: number; velocity: number; startBeat: number; durationBeats: number }

/** The notes a clip plays between the markers, counted from the first one. A note that began earlier is not heard. */
export function windowNotes<N extends Note>(notes: readonly N[], clipBeats: number, window: LoopWindow): N[] {
  if (!(clipBeats > 0)) return [];
  const end = window.startBeat + window.beats;
  const out: N[] = [];
  for (let clip = Math.floor(window.startBeat / clipBeats) * clipBeats; clip < end; clip += clipBeats) {
    for (const note of notes) {
      const at = clip + note.startBeat;
      if (note.startBeat >= clipBeats || at < window.startBeat || at >= end) continue;
      out.push({ ...note, startBeat: at - window.startBeat, durationBeats: Math.min(note.durationBeats, end - at) });
    }
  }
  return out.sort((a, b) => a.startBeat - b.startBeat);
}

/** How long a clip is before it repeats: its own length, else whole bars up to its last note's end. */
export function clipLength(notes: readonly Note[], loopBeats: number | undefined, barBeats: number): number {
  if (loopBeats && loopBeats > 0) return loopBeats;
  const end = notes.reduce((beat, note) => Math.max(beat, note.startBeat + note.durationBeats), barBeats);
  return Math.ceil(end / barBeats) * barBeats;
}

/** The transport's own count, which only grows, as a place in the scene. */
export const shownBeat = (beat: number, window: LoopWindow | null): number =>
  window ? window.startBeat + (beat % window.beats) : beat;
