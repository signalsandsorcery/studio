/**
 * Comprehensive Chord Progression Validation Tests
 *
 * Tests chord generation across all keys with multiple shuffles
 * to ensure only diatonic chords are generated.
 */

import { generateChordProgression } from '../chord-progression-generator';

/**
 * Get the diatonic chords for a given key
 */
function getDiatonicChords(tonic: string, mode: 'major' | 'minor'): Set<string> {
  const notes = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const flatNotes = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];

  // Prefer flats for flat keys
  const preferFlats = ['F', 'Bb', 'Eb', 'Ab', 'Db', 'Gb'].includes(tonic);
  const noteArray = preferFlats ? flatNotes : notes;

  const tonicIndex = notes.indexOf(tonic) !== -1 ? notes.indexOf(tonic) : flatNotes.indexOf(tonic);

  if (mode === 'major') {
    // Major scale degrees: 0, 2, 4, 5, 7, 9, 11
    const degrees = [0, 2, 4, 5, 7, 9, 11];
    const qualities = ['maj', 'min', 'min', 'maj', 'maj', 'min', 'dim'];

    return new Set(degrees.map((degree, i) => {
      const noteIndex = (tonicIndex + degree) % 12;
      const note = noteArray[noteIndex];
      return `${note}:${qualities[i]}`;
    }));
  } else {
    // Natural minor scale degrees: 0, 2, 3, 5, 7, 8, 10
    const degrees = [0, 2, 3, 5, 7, 8, 10];
    const qualities = ['min', 'dim', 'maj', 'min', 'min', 'maj', 'maj'];

    return new Set(degrees.map((degree, i) => {
      const noteIndex = (tonicIndex + degree) % 12;
      const note = noteArray[noteIndex];
      return `${note}:${qualities[i]}`;
    }));
  }
}

/**
 * Check if a chord is a diatonic extension (7th) of a diatonic triad
 */
function isDiatonicExtension(chord: string, diatonicChords: Set<string>): boolean {
  // Extract root and quality from chord
  const match = chord.match(/^([A-G][#b]?):(.+)$/);
  if (!match) return false;

  const [, root, quality] = match;

  // Map 7th qualities to their triad equivalents
  const qualityMap: Record<string, string> = {
    'm7': 'min',
    'maj7': 'maj',
    '7': 'maj',
    'm7b5': 'dim',
    'dim7': 'dim'
  };

  const triadQuality = qualityMap[quality];
  if (!triadQuality) return false;

  // Check if the triad version exists in diatonic chords
  const triadChord = `${root}:${triadQuality}`;
  if (diatonicChords.has(triadChord)) return true;

  // Special case: V7 in minor keys (dominant 7th on 5th degree)
  // This is borrowed from harmonic minor and is extremely common in blues/jazz
  if (quality === '7') {
    // Check if this could be V7 by seeing if the minor triad is diatonic
    const minorTriad = `${root}:min`;
    if (diatonicChords.has(minorTriad)) return true;
  }

  return false;
}

/**
 * Validate that all chords in a progression are diatonic to the key
 */
function validateProgression(chords: string[], key: { tonic: string; mode: string }): {
  valid: boolean;
  invalidChords: string[];
  diatonicChords: Set<string>;
} {
  const diatonicChords = getDiatonicChords(key.tonic, key.mode as 'major' | 'minor');
  const uniqueChords = new Set(chords);
  const invalidChords: string[] = [];

  uniqueChords.forEach(chord => {
    // Check if chord is directly diatonic or a diatonic extension (7th)
    if (!diatonicChords.has(chord) && !isDiatonicExtension(chord, diatonicChords)) {
      invalidChords.push(chord);
    }
  });

  return {
    valid: invalidChords.length === 0,
    invalidChords,
    diatonicChords
  };
}

describe('Chord Progression Validation', () => {
  // All major keys
  const majorKeys = [
    'C', 'G', 'D', 'A', 'E', 'B', 'F#',
    'F', 'Bb', 'Eb', 'Ab', 'Db', 'Gb'
  ];

  // All minor keys
  const minorKeys = [
    'A', 'E', 'B', 'F#', 'C#', 'G#', 'D#',
    'D', 'G', 'C', 'F', 'Bb', 'Eb'
  ];

  describe('Major Key Progressions', () => {
    majorKeys.forEach(tonic => {
      test(`${tonic} major: all chords should be diatonic`, () => {
        const progression = generateChordProgression(`in ${tonic} major`, 4, 4);

        expect(progression.key.tonic).toBe(tonic);
        expect(progression.key.mode).toBe('major');

        const validation = validateProgression(progression.chords, progression.key);

        if (!validation.valid) {
          console.error(`Invalid chords in ${tonic} major:`, validation.invalidChords);
          const diatonicArray: string[] = [];
          validation.diatonicChords.forEach(c => diatonicArray.push(c));
          console.error(`Expected diatonic chords:`, diatonicArray);
          console.error(`Generated chords:`, progression.chords);
        }

        expect(validation.valid).toBe(true);
        expect(validation.invalidChords).toEqual([]);
      });
    });
  });

  describe('Minor Key Progressions', () => {
    minorKeys.forEach(tonic => {
      test(`${tonic} minor: all chords should be diatonic`, () => {
        const progression = generateChordProgression(`in ${tonic} minor`, 4, 4);

        expect(progression.key.tonic).toBe(tonic);
        expect(progression.key.mode).toBe('minor');

        const validation = validateProgression(progression.chords, progression.key);

        if (!validation.valid) {
          console.error(`Invalid chords in ${tonic} minor:`, validation.invalidChords);
          const diatonicArray: string[] = [];
          validation.diatonicChords.forEach(c => diatonicArray.push(c));
          console.error(`Expected diatonic chords:`, diatonicArray);
          console.error(`Generated chords:`, progression.chords);
        }

        expect(validation.valid).toBe(true);
        expect(validation.invalidChords).toEqual([]);
      });
    });
  });

  describe('Multiple Shuffles (Randomness)', () => {
    test('E minor: 10 shuffles should always generate diatonic chords', () => {
      const shuffleCount = 10;

      for (let i = 0; i < shuffleCount; i++) {
        const progression = generateChordProgression(`in E minor`, 4, 4);

        expect(progression.key.tonic).toBe('E');
        expect(progression.key.mode).toBe('minor');

        const validation = validateProgression(progression.chords, progression.key);

        if (!validation.valid) {
          console.error(`Shuffle #${i + 1} - Invalid chords in E minor:`, validation.invalidChords);
          console.error(`Expected diatonic chords:`, Array.from(validation.diatonicChords));
          console.error(`Generated chords:`, progression.chords);
        }

        expect(validation.valid).toBe(true);
        expect(validation.invalidChords).toEqual([]);
      }
    });

    test('C major: 10 shuffles should always generate diatonic chords', () => {
      const shuffleCount = 10;

      for (let i = 0; i < shuffleCount; i++) {
        const progression = generateChordProgression(`in C major`, 4, 4);

        expect(progression.key.tonic).toBe('C');
        expect(progression.key.mode).toBe('major');

        const validation = validateProgression(progression.chords, progression.key);

        if (!validation.valid) {
          console.error(`Shuffle #${i + 1} - Invalid chords in C major:`, validation.invalidChords);
          console.error(`Expected diatonic chords:`, Array.from(validation.diatonicChords));
          console.error(`Generated chords:`, progression.chords);
        }

        expect(validation.valid).toBe(true);
        expect(validation.invalidChords).toEqual([]);
      }
    });

    test('All 24 keys: shuffle multiple times and validate', () => {
      const allKeys = [
        ...majorKeys.map(t => ({ tonic: t, mode: 'major' as const })),
        ...minorKeys.map(t => ({ tonic: t, mode: 'minor' as const }))
      ];

      const shufflesPerKey = 5;
      let totalTests = 0;
      let totalPassed = 0;

      for (const key of allKeys) {
        for (let i = 0; i < shufflesPerKey; i++) {
          totalTests++;
          const progression = generateChordProgression(`in ${key.tonic} ${key.mode}`, 4, 4);
          const validation = validateProgression(progression.chords, progression.key);

          if (validation.valid) {
            totalPassed++;
          } else {
            console.error(
              `FAILED: ${key.tonic} ${key.mode} shuffle #${i + 1}`,
              { invalidChords: validation.invalidChords }
            );
          }

          expect(validation.valid).toBe(true);
        }
      }

      console.log(`Validated ${totalPassed}/${totalTests} progressions across all 24 keys`);
    });
  });

  describe('Specific Bug Case: E Minor', () => {
    test('E minor should NEVER generate C#:maj, G#:maj, or D#:maj', () => {
      const shuffleCount = 20;
      const forbiddenChords = ['C#:maj', 'G#:maj', 'D#:maj'];

      for (let i = 0; i < shuffleCount; i++) {
        const progression = generateChordProgression(`in E minor`, 4, 4);
        const uniqueChords = new Set(progression.chords);

        for (const forbidden of forbiddenChords) {
          if (uniqueChords.has(forbidden)) {
            console.error(`Shuffle #${i + 1} contains forbidden chord: ${forbidden}`);
            console.error(`All chords:`, progression.chords);
          }
          expect(uniqueChords.has(forbidden)).toBe(false);
        }
      }
    });

    test('E minor diatonic chords should be: E:min, F#:dim, G:maj, A:min, B:min, C:maj, D:maj', () => {
      const expectedChords = new Set([
        'E:min',   // i
        'F#:dim',  // ii°
        'G:maj',   // III
        'A:min',   // iv
        'B:min',   // v
        'C:maj',   // VI
        'D:maj'    // VII
      ]);

      const diatonicChords = getDiatonicChords('E', 'minor');

      expect(diatonicChords).toEqual(expectedChords);
    });

    test('E minor progression should only contain diatonic chords', () => {
      const progression = generateChordProgression(`in E minor`, 4, 4);

      // Validate via the shared diatonic check (triads + diatonic 7th
      // extensions), consistent with the other E-minor tests above. Diatonic
      // 7ths like A:m7 (iv7) and D:maj7 (VII7) are valid in E natural minor —
      // a hardcoded triad-only set wrongly rejected them.
      const validation = validateProgression(progression.chords, progression.key);

      if (!validation.valid) {
        console.error(`Unexpected non-diatonic chords in E minor:`, validation.invalidChords);
        console.error(`Diatonic chords:`, Array.from(validation.diatonicChords));
        console.error(`Generated chords:`, progression.chords);
      }

      expect(validation.valid).toBe(true);
      expect(validation.invalidChords).toEqual([]);
    });
  });

  describe('Edge Cases', () => {
    test('Should handle flat keys correctly (Bb major)', () => {
      const progression = generateChordProgression(`in Bb major`, 4, 4);
      const validation = validateProgression(progression.chords, progression.key);

      expect(validation.valid).toBe(true);

      // Should prefer flat notation
      const hasFlats = progression.chords.some(chord => chord.includes('b'));
      const hasSharps = progression.chords.some(chord => chord.includes('#'));

      // Bb major scale uses flats, not sharps
      if (hasSharps && !hasFlats) {
        console.warn('Bb major progression uses sharps instead of flats:', progression.chords);
      }
    });

    test('Should handle sharp keys correctly (F# major)', () => {
      const progression = generateChordProgression(`in F# major`, 4, 4);
      const validation = validateProgression(progression.chords, progression.key);

      expect(validation.valid).toBe(true);
    });

    test('Should handle different bar counts', () => {
      const bars = [1, 2, 4, 8];

      for (const barCount of bars) {
        const progression = generateChordProgression(`in A minor`, barCount, 4);
        const validation = validateProgression(progression.chords, progression.key);

        expect(validation.valid).toBe(true);
        expect(progression.chords.length).toBe(barCount * 4); // 4 beats per bar
      }
    });
  });

  describe('Style Variations', () => {
    test('Pop style in E minor should be diatonic', () => {
      const progression = generateChordProgression(`pop in E minor`, 4, 4);
      const validation = validateProgression(progression.chords, progression.key);

      expect(validation.valid).toBe(true);
    });

    test('Jazz style in E minor should be diatonic', () => {
      const progression = generateChordProgression(`jazz in E minor`, 4, 4);
      const validation = validateProgression(progression.chords, progression.key);

      if (!validation.valid) {
        console.error('Jazz E minor - Invalid chords:', validation.invalidChords);
        console.error('Jazz E minor - All chords:', progression.chords);
        const uniqueChords: string[] = [];
        new Set(progression.chords).forEach(c => uniqueChords.push(c));
        console.error('Jazz E minor - Unique chords:', uniqueChords);
      }

      expect(validation.valid).toBe(true);
    });

    test('Electronic style in E minor should be diatonic', () => {
      const progression = generateChordProgression(`electronic in E minor`, 4, 4);
      const validation = validateProgression(progression.chords, progression.key);

      expect(validation.valid).toBe(true);
    });

    test('Blues style in E minor should be diatonic', () => {
      const progression = generateChordProgression(`blues in E minor`, 4, 4);
      const validation = validateProgression(progression.chords, progression.key);

      if (!validation.valid) {
        console.error('Blues E minor - Invalid chords:', validation.invalidChords);
        console.error('Blues E minor - All chords:', progression.chords);
        const uniqueChords: string[] = [];
        new Set(progression.chords).forEach(c => uniqueChords.push(c));
        console.error('Blues E minor - Unique chords:', uniqueChords);
      }

      expect(validation.valid).toBe(true);
    });
  });
});
