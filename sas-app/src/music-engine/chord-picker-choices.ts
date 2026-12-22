import type { Key } from './models/LoopProject';
import { SCALE_TYPES, tryNotePc } from './music-theory-constants';

const SHARPS = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const FLATS = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];

const MODES = {
  major: { scale: SCALE_TYPES.MAJOR, aboveMajor: 0 },
  dorian: { scale: SCALE_TYPES.DORIAN, aboveMajor: 2 },
  phrygian: { scale: SCALE_TYPES.PHRYGIAN, aboveMajor: 4 },
  lydian: { scale: SCALE_TYPES.LYDIAN, aboveMajor: 5 },
  mixolydian: { scale: SCALE_TYPES.MIXOLYDIAN, aboveMajor: 7 },
  minor: { scale: SCALE_TYPES.NATURAL_MINOR, aboveMajor: 9 },
  aeolian: { scale: SCALE_TYPES.AEOLIAN, aboveMajor: 9 },
  locrian: { scale: SCALE_TYPES.LOCRIAN, aboveMajor: 11 },
} as const;

/** The major keys whose signature has flats: F, Bb, Eb, Ab, Db. */
const FLAT_MAJORS = new Set([5, 10, 3, 8, 1]);

/**
 * The chords the picker offers for a key: the seven triads of the key's own mode, spelled as its signature spells them.
 * A minor key also offers the major V, right after its minor v, because it is the usual way back to the tonic.
 * A mode without seven chords of its own (blues, chromatic, none) gets the major key's.
 */
export function chordPickerChoices(key: Key): string[] {
  const mode = key.mode in MODES ? (key.mode as keyof typeof MODES) : 'major';
  const { scale, aboveMajor } = MODES[mode];
  const intervals: readonly number[] = scale.intervals;
  const tonic = Math.max(SHARPS.indexOf(key.tonic), FLATS.indexOf(key.tonic));
  if (tonic < 0) return [];
  const flats = key.tonic.endsWith('b') || (!key.tonic.endsWith('#') && FLAT_MAJORS.has((tonic - aboveMajor + 12) % 12));
  const names = flats ? FLATS : SHARPS;
  const choices = intervals.map((root, i) => {
    const above = (steps: number): number => (intervals[(i + steps) % 7] - root + 12) % 12;
    const quality = above(4) === 6 ? 'dim' : above(2) === 4 ? 'maj' : 'min';
    return `${names[(tonic + root) % 12]}:${quality}`;
  });
  if (mode === 'minor' || mode === 'aeolian') choices.splice(5, 0, `${names[(tonic + 7) % 12]}:maj`);
  return choices;
}

/** Whether two chord names mean the same chord, however the root is spelled (D#:maj and Eb:maj). */
export function isSameChord(a: string, b: string): boolean {
  if (a === b) return true;
  const [rootA, qualityA] = a.split(':');
  const [rootB, qualityB] = b.split(':');
  const pitch = tryNotePc(rootA);
  return pitch !== undefined && pitch === tryNotePc(rootB) && qualityA === qualityB;
}
