/**
 * Harmonic Rules Engine
 * Music theory analysis and transformation functions
 */

import {
  CHROMATIC_SHARP,
  CHROMATIC_FLAT,
  CHORD_TYPES,
  SCALE_TYPES,
  notePc,
  buildScale,
  chordPitchClasses,
  chordFitsScale,
  diatonicChords,
  type ChordDef,
} from './music-theory-constants';
import type { Section, Loop, Key } from './song-schema';
import { parseChordString, buildChordString } from './song-schema';

type PitchClass = 0|1|2|3|4|5|6|7|8|9|10|11;
export type ScaleName = keyof typeof SCALE_TYPES;

// Key signature mapping for sharp/flat preference
const SHARP_KEYS = new Set(['C','G','D','A','E','B','F#','C#','Am','Em','Bm','F#m','C#m','G#m','D#m','A#m']);

/**
 * Pick appropriate enharmonic spelling based on key context
 */
function pickSpelling(pc: PitchClass, preferSharps: boolean): string {
  return preferSharps ? CHROMATIC_SHARP[pc] : CHROMATIC_FLAT[pc];
}

/**
 * Get the interval between two notes (in semitones)
 */
export function getInterval(fromNote: string, toNote: string): number {
  const fromPc = notePc(fromNote);
  const toPc = notePc(toNote);
  return (toPc - fromPc + 12) % 12;
}

/**
 * Transpose a note by a given interval
 */
export function transposeNote(note: string, semitones: number, preferSharps: boolean = false): string {
  const pc = notePc(note);
  const newPc = ((pc + semitones % 12) + 12) % 12 as PitchClass;
  return pickSpelling(newPc, preferSharps);
}

/**
 * Parse a chord from the new format "C:maj" into components
 */
export function parseChord(chordString: string): {
  root: string;
  type: string;
  chordDef?: ChordDef;
} {
  const { root, type } = parseChordString(chordString);

  // Find the chord definition
  const chordDef = Object.values(CHORD_TYPES).find(c => c.symbol === type);

  return { root, type, chordDef };
}

/**
 * Transpose a chord string
 */
export function transposeChord(chordString: string, semitones: number, preferSharps: boolean = false): string {
  const { root, type } = parseChordString(chordString);
  const newRoot = transposeNote(root, semitones, preferSharps);
  return buildChordString(newRoot, type);
}

/**
 * Get notes in a scale
 */
export function getScaleNotes(root: string, scaleType: ScaleName = 'MAJOR'): string[] {
  const { notes } = buildScale(root, scaleType);
  return notes;
}

/**
 * Convert key object to scale name
 */
function keyToScaleName(key: Key): ScaleName {
  const modeToScale: Record<string, ScaleName> = {
    'major': 'MAJOR',
    'minor': 'NATURAL_MINOR',
    'dorian': 'DORIAN',
    'phrygian': 'PHRYGIAN',
    'lydian': 'LYDIAN',
    'mixolydian': 'MIXOLYDIAN',
    'aeolian': 'AEOLIAN',
    'locrian': 'LOCRIAN',
  };
  return modeToScale[key.mode] || 'MAJOR';
}

/**
 * Get diatonic chords for a key
 */
export function getDiatonicChords(key: Key, seventh: boolean = false): Array<{
  degree: number;
  root: string;
  chord: string;
}> {
  const scaleName = keyToScaleName(key);
  const chords = diatonicChords(key.tonic, scaleName, seventh);

  return chords.map(({ degree, root, chord }) => ({
    degree,
    root,
    chord: buildChordString(root, chord.symbol),
  }));
}

/**
 * Analyze chord progression in Roman numerals
 */
export function analyzeProgression(chords: string[], key: Key): string[] {
  const scaleName = keyToScaleName(key);
  buildScale(key.tonic, scaleName);
  const diatonic = diatonicChords(key.tonic, scaleName, false);

  const romanNumerals = key.mode === 'major'
    ? ['I', 'ii', 'iii', 'IV', 'V', 'vi', 'vii°']
    : ['i', 'ii°', 'III', 'iv', 'v', 'VI', 'VII'];

  return chords.map(chordString => {
    const { root } = parseChordString(chordString);
    const rootPc = notePc(root);

    // Find which scale degree this is
    const scaleDegree = diatonic.findIndex(d => notePc(d.root) === rootPc);

    if (scaleDegree !== -1 && scaleDegree < romanNumerals.length) {
      return romanNumerals[scaleDegree];
    }

    // Non-diatonic chord - represent with altered notation
    const interval = getInterval(key.tonic, root);
    const closestDegree = Math.round(interval / 2) % 7;
    return `♭${romanNumerals[closestDegree] || 'I'}`;
  });
}

/**
 * Check if a chord belongs to a key
 */
export function isChordInKey(chordString: string, key: Key): boolean {
  const { root, type } = parseChordString(chordString);
  const chordDef = Object.values(CHORD_TYPES).find(c => c.symbol === type);

  if (!chordDef) return false;

  const scaleName = keyToScaleName(key);
  return chordFitsScale(root, chordDef, key.tonic, scaleName);
}

/**
 * Suggest chord substitutions
 */
export function suggestSubstitutions(chordString: string, key: Key): string[] {
  const suggestions: string[] = [];
  const { root, type } = parseChordString(chordString);

  // Relative minor/major substitution
  if (type === 'maj') {
    const relMinor = transposeNote(root, -3, SHARP_KEYS.has(root));
    suggestions.push(buildChordString(relMinor, 'min'));
  } else if (type === 'min') {
    const relMajor = transposeNote(root, 3, SHARP_KEYS.has(root));
    suggestions.push(buildChordString(relMajor, 'maj'));
  }

  // Dominant substitution (tritone substitution)
  if (type === '7') {
    const tritone = transposeNote(root, 6, SHARP_KEYS.has(root));
    suggestions.push(buildChordString(tritone, '7'));
  }

  // Modal interchange options
  const diatonic = getDiatonicChords(key, false);
  diatonic.forEach(({ chord }) => {
    if (!suggestions.includes(chord) && chord !== chordString) {
      suggestions.push(chord);
    }
  });

  return suggestions.slice(0, 5); // Limit to 5 suggestions
}

/**
 * Detect the key of a chord progression
 */
export function detectKey(chords: string[]): Key | null {
  let bestKey: Key | null = null;
  let bestScore = 0;

  const modes: Array<Key['mode']> = ['major', 'minor', 'dorian', 'phrygian', 'lydian', 'mixolydian', 'aeolian', 'locrian'];
  const roots = [...CHROMATIC_SHARP];

  for (const root of roots) {
    for (const mode of modes) {
      const key: Key = { tonic: root, mode };
      let score = 0;

      for (const chord of chords) {
        if (isChordInKey(chord, key)) {
          score++;

          // Extra weight for tonic
          const { root: chordRoot } = parseChordString(chord);
          if (chordRoot === root) score += 2;

          // Extra weight for dominant (perfect 5th above)
          if (getInterval(root, chordRoot) === 7) score += 1;
        }
      }

      if (score > bestScore) {
        bestScore = score;
        bestKey = key;
      }
    }
  }

  return bestKey;
}

/**
 * Generate a chord progression
 */
export function generateProgression(
  key: Key,
  length: number = 8,
  style: 'pop' | 'jazz' | 'blues' = 'pop'
): string[] {
  const diatonic = getDiatonicChords(key, style === 'jazz');
  const progression: string[] = [];

  // Common progression patterns by style
  const patterns = {
    pop: [0, 3, 4, 0, 0, 3, 4, 4], // I-IV-V-I pattern
    jazz: [1, 4, 0, 0, 1, 4, 0, 0], // ii-V-I pattern
    blues: [0, 0, 0, 0, 3, 3, 0, 0, 4, 3, 0, 4], // 12-bar blues
  };

  const pattern = patterns[style];
  for (let i = 0; i < length; i++) {
    const index = pattern[i % pattern.length];
    if (index < diatonic.length) {
      progression.push(diatonic[index].chord);
    }
  }

  return progression;
}

/**
 * Validate chord progression voice leading
 */
export function validateVoiceLeading(chords: string[]): {
  valid: boolean;
  issues: string[];
} {
  const issues: string[] = [];

  for (let i = 1; i < chords.length; i++) {
    const prevChord = parseChordString(chords[i - 1]);
    const currChord = parseChordString(chords[i]);

    const interval = getInterval(prevChord.root, currChord.root);

    // Check for parallel fifths/octaves (simplified)
    if (interval === 7 || interval === 0) {
      if (prevChord.type === currChord.type) {
        issues.push(`Potential parallel motion between ${chords[i - 1]} and ${chords[i]}`);
      }
    }

    // Check for large leaps (more than an octave)
    if (interval > 7) {
      issues.push(`Large leap from ${chords[i - 1]} to ${chords[i]}`);
    }
  }

  return {
    valid: issues.length === 0,
    issues,
  };
}

/**
 * Harmonize a melody note with possible chords
 */
export function harmonizeMelodyNote(note: string, key: Key): string[] {
  const diatonic = getDiatonicChords(key, false);
  const possibleChords: string[] = [];
  const notePitchClass = notePc(note);

  for (const { chord } of diatonic) {
    const { root, type } = parseChordString(chord);
    const chordDef = Object.values(CHORD_TYPES).find(c => c.symbol === type);

    if (chordDef) {
      const chordPcs = chordPitchClasses(root, chordDef);
      if (chordPcs.has(notePitchClass)) {
        possibleChords.push(chord);
      }
    }
  }

  return possibleChords;
}

/**
 * Transpose all chords in a loop
 */
export function transposeLoop(loop: Loop, semitones: number, preferSharps: boolean = false): Loop {
  return {
    ...loop,
    chordsPerBeat: loop.chordsPerBeat.map(chord =>
      transposeChord(chord, semitones, preferSharps)
    ),
  };
}

/**
 * Analyze a loop for chord density and complexity
 */
export function analyzeLoop(loop: Loop): {
  uniqueChords: number;
  changeRate: number; // Changes per bar
  complexity: 'simple' | 'moderate' | 'complex';
} {
  const uniqueChords = new Set(loop.chordsPerBeat).size;

  // Count chord changes
  let changes = 0;
  for (let i = 1; i < loop.chordsPerBeat.length; i++) {
    if (loop.chordsPerBeat[i] !== loop.chordsPerBeat[i - 1]) {
      changes++;
    }
  }

  const changeRate = changes / loop.bars;

  // Determine complexity
  let complexity: 'simple' | 'moderate' | 'complex';
  if (uniqueChords <= 2 && changeRate <= 2) {
    complexity = 'simple';
  } else if (uniqueChords <= 4 && changeRate <= 4) {
    complexity = 'moderate';
  } else {
    complexity = 'complex';
  }

  return {
    uniqueChords,
    changeRate,
    complexity,
  };
}

/**
 * Get chord progression for an entire section
 */
export function getSectionProgression(section: Section, loops: Record<string, Loop>): string[] {
  const chords: string[] = [];

  for (const loopId of section.loopSequence) {
    const loop = loops[loopId];
    if (loop) {
      chords.push(...loop.chordsPerBeat);
    }
  }

  return chords;
}

/**
 * Convert section chords to Roman numerals
 */
export function sectionChordsToRomanNumerals(section: Section, loops: Record<string, Loop>): string[] {
  const chords = getSectionProgression(section, loops);
  if (!section.key) {
    return [];
  }
  return analyzeProgression(chords, section.key);
}

/**
 * Create a chord loop from a Roman numeral progression.
 *
 * `beatsPerBar` (the scene meter's slots per bar — the numerator; 4 for
 * 4/4) is WIRED as of P6: when the caller passes one numeral PER BAR
 * (`romanNumerals.length === bars`), each chord is expanded to
 * `beatsPerBar` dense per-beat entries so the returned Loop honors the
 * schema invariant `chordsPerBeat.length === bars × beatsPerBar`. Any
 * other numeral count is treated as already per-beat and mapped 1:1 (the
 * historical behavior — the default `bars = 1` call shape passes
 * per-beat tokens).
 */
export function createLoopFromRomanNumerals(
  romanNumerals: string[],
  key: Key,
  bars: number = 1,
  beatsPerBar: number = 4
): Loop {
  const diatonic = getDiatonicChords(key, false);
  const romanToChord: Record<string, string> = {};

  const romanSymbols = key.mode === 'major'
    ? ['I', 'ii', 'iii', 'IV', 'V', 'vi', 'vii°']
    : ['i', 'ii°', 'III', 'iv', 'v', 'VI', 'VII'];

  romanSymbols.forEach((roman, index) => {
    if (index < diatonic.length) {
      romanToChord[roman] = diatonic[index].chord;
    }
  });

  const resolved = romanNumerals.map(roman =>
    romanToChord[roman] || buildChordString(key.tonic, 'maj')
  );

  // Per-bar numerals → dense per-beat grid; per-beat numerals stay 1:1.
  const chordsPerBeat =
    bars > 1 && romanNumerals.length === bars && beatsPerBar > 1
      ? resolved.flatMap(chord => Array<string>(beatsPerBar).fill(chord))
      : resolved;

  return {
    id: `loop_${Date.now()}`,
    name: 'Generated from Roman numerals',
    bars,
    chordsPerBeat,
  };
}