/**
 * Chord-symbol → MIDI pitches.
 *
 * Pure utility consumed by the chord-progression preview (renderer) and by
 * the MIDI loop generator (music-engine). Input format is the canonical
 * S&S chord symbol: "root:quality" (e.g. "C:maj7", "A:min", "F:sus4"),
 * matching `ChordSymbol` in src/music-engine/models/LoopProject.ts.
 *
 * Colloquial forms like "Cmaj7" / "Am" are accepted as a fallback so the
 * utility can be called from UI contexts that haven't normalized the string.
 */

/** Semitone offsets of the 12 chromatic pitch classes, C = 0. */
const NOTE_TO_SEMITONE: Readonly<Record<string, number>> = {
  C: 0,
  'C#': 1,
  Db: 1,
  D: 2,
  'D#': 3,
  Eb: 3,
  E: 4,
  F: 5,
  'F#': 6,
  Gb: 6,
  G: 7,
  'G#': 8,
  Ab: 8,
  A: 9,
  'A#': 10,
  Bb: 10,
  B: 11,
};

/** Intervals (semitones from root) keyed by chord quality. */
const CHORD_INTERVALS: Readonly<Record<string, readonly number[]>> = {
  maj: [0, 4, 7],
  min: [0, 3, 7],
  m: [0, 3, 7], // colloquial alias for 'min'
  maj7: [0, 4, 7, 11],
  m7: [0, 3, 7, 10],
  min7: [0, 3, 7, 10],
  '7': [0, 4, 7, 10],
  dim: [0, 3, 6],
  aug: [0, 4, 8],
  m7b5: [0, 3, 6, 10],
  sus2: [0, 2, 7],
  sus4: [0, 5, 7],
  '6': [0, 4, 7, 9],
  m6: [0, 3, 7, 9],
  '9': [0, 4, 7, 10, 14],
  m9: [0, 3, 7, 10, 14],
  min9: [0, 3, 7, 10, 14],
};

/** Parse "C:maj7" or "Cmaj7" into { root: 'C', quality: 'maj7' }. */
function splitSymbol(symbol: string): { root: string; quality: string } {
  const trimmed = symbol.trim();
  const colonIndex = trimmed.indexOf(':');
  if (colonIndex > 0) {
    return {
      root: trimmed.slice(0, colonIndex),
      quality: trimmed.slice(colonIndex + 1) || 'maj',
    };
  }
  // Colloquial fallback — root is the longest prefix that matches a known note.
  // Try two-character (C#, Bb) before one-character.
  for (const len of [2, 1] as const) {
    const candidate = trimmed.slice(0, len);
    if (candidate in NOTE_TO_SEMITONE) {
      const quality = trimmed.slice(len) || 'maj';
      return { root: candidate, quality };
    }
  }
  return { root: 'C', quality: 'maj' };
}

/**
 * Convert a chord symbol to a list of MIDI pitches in close root-position
 * voicing, all within one octave above the given voicing octave.
 *
 * @param symbol        Chord symbol, e.g. "C:maj7" or "Am"
 * @param voicingOctave Octave of the root note. C4 = 60, so voicingOctave=4
 *                      places the root at MIDI 60.
 * @returns Sorted-ascending array of MIDI pitches (0–127). Never empty —
 *          unknown symbols fall back to a C major triad at the voicing octave.
 */
export function chordSymbolToMidi(symbol: string, voicingOctave: number = 4): number[] {
  const { root, quality } = splitSymbol(symbol);
  const rootSemitone = NOTE_TO_SEMITONE[root] ?? 0;
  const intervals = CHORD_INTERVALS[quality] ?? CHORD_INTERVALS.maj;
  const rootMidi = (voicingOctave + 1) * 12 + rootSemitone; // C4 = (4+1)*12 + 0 = 60
  return intervals.map((i: number) => rootMidi + i);
}

/**
 * MIDI pitch → playback rate relative to a reference pitch. Used by the
 * preview player to pitch-shift a single sampled note.
 */
export function midiToPlaybackRate(midi: number, referenceMidi: number = 60): number {
  return Math.pow(2, (midi - referenceMidi) / 12);
}
