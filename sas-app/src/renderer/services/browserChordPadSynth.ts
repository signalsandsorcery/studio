/**
 * Chord symbols for browser mode: parses a simple symbol (e.g. "C:maj", "A:min", "F:maj", "G:maj", "Dm7")
 * into the MIDI notes of the chord.
 */

import {
  CHORD_TYPES,
  midiToFreq,
  tryNotePc,
} from '../../music-engine/music-theory-constants';

export { midiToFreq };

export function parseChordSymbolToMidi(symbol: string): number[] {
  if (typeof symbol !== 'string') return [];
  const trimmed = symbol.trim();
  if (!trimmed || /^(n|nc|none|-)$/i.test(trimmed)) return [];

  const match = trimmed.match(/^([A-Ga-g])([#b]?)(?::)?(.*)$/);
  if (!match) return [];

  const semitone = tryNotePc(`${match[1]}${match[2] ?? ''}`);
  if (semitone === undefined) return [];

  const rootMidi = 48 + semitone; // C3..B3 pad register
  const qual = match[3].trim().toLowerCase();

  let intervals: readonly number[];
  if (qual === 'dim7') {
    intervals = CHORD_TYPES.DIM7.intervals;
  } else if (qual === 'dim') {
    intervals = CHORD_TYPES.DIM.intervals;
  } else if (qual === 'aug' || qual === '+') {
    intervals = CHORD_TYPES.AUG.intervals;
  } else if (qual === 'sus2') {
    intervals = CHORD_TYPES.SUS2.intervals;
  } else if (qual === 'sus4' || qual === 'sus') {
    intervals = CHORD_TYPES.SUS4.intervals;
  } else if (qual.startsWith('min7') || qual === 'm7') {
    intervals = CHORD_TYPES.MIN7.intervals;
  } else if (qual.startsWith('min') || (qual.startsWith('m') && !qual.startsWith('maj'))) {
    intervals = CHORD_TYPES.MIN.intervals;
  } else if (qual.startsWith('maj7')) {
    intervals = CHORD_TYPES.MAJ7.intervals;
  } else if (qual === '7' || qual === 'dom7') {
    intervals = CHORD_TYPES.DOM7.intervals;
  } else {
    intervals = CHORD_TYPES.MAJ.intervals;
  }
  return intervals.map((iv) => rootMidi + iv);
}
