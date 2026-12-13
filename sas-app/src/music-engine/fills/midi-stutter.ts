/**
 * MIDI stutter / reverse — pure beat-grid note transforms.
 *
 * These are the MIDI analogues of an audio stutter/ratchet and a reverse:
 * they operate purely on note start-times + durations on the beat grid, with
 * no engine/DB/filesystem access. Used by the `dsl_midi_stutter` /
 * `dsl_midi_reverse` tools (and reusable by any caller).
 *
 * Note shape matches what the engine's `createMidiClip` consumes and
 * `getTrackMidiNotes` returns: `{ pitch, startBeat, durationBeats, velocity,
 * channel? }`. Positions are in BEATS from the start of the clip.
 *
 * Both transforms work WINDOW-BY-WINDOW across the clip: the clip is divided
 * into consecutive windows of `windowBeats`, and the transform is applied
 * independently inside each window. So a `windowBeats = 4` reverse mirrors each
 * bar's rhythm; a `windowBeats = 1` stutter ratchets within every beat.
 */

/**
 * A single MIDI note on the beat grid. Mirrors the engine note shape (and the
 * SDK `PluginMidiNote`). `channel` is optional — preserved when present.
 */
export interface StutterNote {
  pitch: number;
  startBeat: number;
  durationBeats: number;
  velocity: number;
  channel?: number;
}

/** Which window a beat position falls in, and where that window starts. */
function windowIndex(startBeat: number, windowBeats: number): number {
  // Guard against floating-point landing a note exactly on a boundary one
  // ULP early. Notes are 1-indexed nowhere here — startBeat is 0-based beats.
  return Math.floor((startBeat + 1e-9) / windowBeats);
}

/**
 * Stutter (ratchet) the notes inside each `windowBeats` window `repeats` times.
 *
 * For each window, the notes that fall in the FIRST `windowBeats / repeats`
 * slice are compressed to that sub-window length and tiled `repeats` times to
 * fill the whole window — exactly like a beat-repeat / ratchet roll. Notes in
 * the later part of a window are dropped (they're replaced by the repeats of
 * the leading slice), which is the defining behaviour of a stutter.
 *
 * Durations are scaled by `1/repeats` so each ratcheted copy stays inside its
 * sub-slot. Velocity + pitch + channel are preserved.
 *
 * `repeats` is clamped to `>= 1` (1 = identity per window). `windowBeats` must
 * be > 0 (callers validate; a non-positive value returns the notes unchanged).
 */
export function stutterNotes(
  notes: readonly StutterNote[],
  windowBeats: number,
  repeats: number,
): StutterNote[] {
  if (!(windowBeats > 0) || notes.length === 0) return notes.map((n) => ({ ...n }));
  const reps = Math.max(1, Math.floor(repeats));
  if (reps === 1) return notes.map((n) => ({ ...n }));

  const subWindow = windowBeats / reps;
  const out: StutterNote[] = [];

  // Group notes by their window so each window stutters independently.
  const byWindow = new Map<number, StutterNote[]>();
  for (const n of notes) {
    const w = windowIndex(n.startBeat, windowBeats);
    const list = byWindow.get(w) ?? [];
    list.push(n);
    byWindow.set(w, list);
  }

  for (const [w, windowNotes] of byWindow) {
    const windowStart = w * windowBeats;
    // The source slice is the first sub-window of this window.
    const sliceEnd = windowStart + subWindow;
    const sourceNotes = windowNotes.filter((n) => n.startBeat < sliceEnd - 1e-9);
    if (sourceNotes.length === 0) continue;

    for (let r = 0; r < reps; r++) {
      const repStart = windowStart + r * subWindow;
      for (const n of sourceNotes) {
        const offsetInSlice = n.startBeat - windowStart; // [0, subWindow)
        out.push({
          ...n,
          startBeat: repStart + offsetInSlice,
          // Clamp duration to the sub-window so ratchets don't overlap the
          // next repeat. Never produce a non-positive duration.
          durationBeats: Math.max(
            1e-3,
            Math.min(n.durationBeats, subWindow - offsetInSlice),
          ),
        });
      }
    }
  }

  return sortByStart(out);
}

/**
 * Reverse the rhythm inside each `windowBeats` window: a note's span is
 * reflected about the window center, so what played at the start of the window
 * now plays at the end and vice-versa. Pitch + velocity + channel are
 * preserved; only timing changes.
 *
 * A note occupying `[localStart, localStart + dur)` within a window maps to
 * `[windowBeats - localStart - dur, windowBeats - localStart)`. Notes whose
 * span would start before the window (e.g. a note longer than the window) are
 * clamped to the window start with a non-negative duration.
 *
 * `windowBeats` must be > 0 (a non-positive value returns the notes unchanged).
 */
export function reverseNotes(
  notes: readonly StutterNote[],
  windowBeats: number,
): StutterNote[] {
  if (!(windowBeats > 0) || notes.length === 0) return notes.map((n) => ({ ...n }));

  const out: StutterNote[] = notes.map((n) => {
    const w = windowIndex(n.startBeat, windowBeats);
    const windowStart = w * windowBeats;
    const localStart = n.startBeat - windowStart; // [0, windowBeats)
    // Reflect the note's span about the window center.
    const reflectedLocalStart = windowBeats - localStart - n.durationBeats;
    const clampedLocalStart = Math.max(0, reflectedLocalStart);
    // If the note was longer than the window, the reflected start clamps to 0
    // and the duration shrinks to whatever fits to the original head position.
    const duration =
      reflectedLocalStart < 0
        ? Math.max(1e-3, windowBeats - localStart)
        : n.durationBeats;
    return {
      ...n,
      startBeat: windowStart + clampedLocalStart,
      durationBeats: duration,
    };
  });

  return sortByStart(out);
}

/** Stable sort by start beat (then pitch) for predictable, comparable output. */
function sortByStart(notes: StutterNote[]): StutterNote[] {
  return notes.sort((a, b) => a.startBeat - b.startBeat || a.pitch - b.pitch);
}
