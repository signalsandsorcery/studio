/**
 * Circle of Fifths Utility
 *
 * Provides functions for analyzing key relationships based on the circle of fifths.
 * Used for intelligent key selection when creating new scenes.
 *
 * Music Theory Background:
 * - The circle of fifths shows the relationship between the 12 tones of the chromatic scale
 * - Moving clockwise adds a sharp (or removes a flat)
 * - Moving counter-clockwise adds a flat (or removes a sharp)
 * - Keys adjacent on the circle are closely related and transition smoothly
 */

import { Key } from '../models/LoopProject';
import { transposeNote } from '../harmonic-rules-engine';

/**
 * Circle of fifths order (clockwise)
 * Each step is a perfect 5th (7 semitones) higher
 */
const CIRCLE_OF_FIFTHS_MAJOR: string[] = [
  'C', 'G', 'D', 'A', 'E', 'B', 'F#', 'Db', 'Ab', 'Eb', 'Bb', 'F'
];

/**
 * Circle of fifths for natural minor keys
 * Relative minor is 3 semitones below its relative major
 */
const CIRCLE_OF_FIFTHS_MINOR: string[] = [
  'A', 'E', 'B', 'F#', 'C#', 'G#', 'D#', 'Bb', 'F', 'C', 'G', 'D'
];

/**
 * Enharmonic equivalents for key normalization
 * Standardizes to the more common enharmonic spelling
 */
const ENHARMONIC_MAP: Record<string, string> = {
  'C#': 'Db',
  'D#': 'Eb',
  'Gb': 'F#',  // F# is more common than Gb
  'G#': 'Ab',
  'A#': 'Bb',
};

/**
 * Normalize a key tonic to its standard enharmonic spelling
 */
export function normalizeKeyTonic(tonic: string): string {
  return ENHARMONIC_MAP[tonic] || tonic;
}

/**
 * Get the position of a key on the circle of fifths (0-11)
 * @param key The key to locate
 * @returns Position on circle (0-11) or -1 if not found
 */
export function getCirclePosition(key: Key): number {
  const normalizedTonic = normalizeKeyTonic(key.tonic);
  const circle = key.mode === 'major' ? CIRCLE_OF_FIFTHS_MAJOR : CIRCLE_OF_FIFTHS_MINOR;
  const position = circle.indexOf(normalizedTonic);
  return position >= 0 ? position : -1;
}

/**
 * Calculate the distance between two keys on the circle of fifths
 * @param key1 First key
 * @param key2 Second key
 * @returns Distance (0-6, where 0 is same position, 6 is opposite/tritone)
 */
export function getCircleDistance(key1: Key, key2: Key): number {
  // If different modes, handle specially
  if (key1.mode !== key2.mode) {
    // If they're parallel keys (same tonic, different mode), distance is 0
    if (normalizeKeyTonic(key1.tonic) === normalizeKeyTonic(key2.tonic)) {
      return 0;
    }
    // If they're relative keys (e.g., C major and A minor), distance is 0
    if (areRelativeKeys(key1, key2)) {
      return 0;
    }
  }

  const pos1 = getCirclePosition(key1);
  const pos2 = getCirclePosition(key2);

  if (pos1 === -1 || pos2 === -1) {
    return 6; // Maximum distance if key not found
  }

  // Calculate shortest distance around the circle
  const diff = Math.abs(pos1 - pos2);
  return Math.min(diff, 12 - diff);
}

/**
 * Get the relative key (relative minor for major, relative major for minor)
 * @param key The input key
 * @returns The relative key
 *
 * Examples:
 * - C major → A minor (3 semitones down)
 * - A minor → C major (3 semitones up)
 */
export function getRelativeKey(key: Key): Key {
  if (key.mode === 'major') {
    // Relative minor is 3 semitones down
    const relativeTonic = transposeNote(key.tonic, -3, false);
    return { tonic: normalizeKeyTonic(relativeTonic), mode: 'minor' };
  } else {
    // Relative major is 3 semitones up
    const relativeTonic = transposeNote(key.tonic, 3, false);
    return { tonic: normalizeKeyTonic(relativeTonic), mode: 'major' };
  }
}

/**
 * Check if two keys are relative (share the same key signature)
 */
export function areRelativeKeys(key1: Key, key2: Key): boolean {
  if (key1.mode === key2.mode) {
    return false; // Same mode can't be relative
  }

  const relative1 = getRelativeKey(key1);
  return normalizeKeyTonic(relative1.tonic) === normalizeKeyTonic(key2.tonic) &&
         relative1.mode === key2.mode;
}

/**
 * Get the parallel key (same tonic, opposite mode)
 * @param key The input key
 * @returns The parallel key
 *
 * Examples:
 * - C major → C minor
 * - A minor → A major
 */
export function getParallelKey(key: Key): Key {
  return {
    tonic: key.tonic,
    mode: key.mode === 'major' ? 'minor' : 'major'
  };
}

/**
 * Get the dominant key (a perfect 5th up)
 * @param key The input key
 * @returns The dominant key (same mode)
 *
 * Examples:
 * - C major → G major
 * - A minor → E minor
 */
export function getDominantKey(key: Key): Key {
  const dominantTonic = transposeNote(key.tonic, 7, true); // 7 semitones = perfect 5th
  return {
    tonic: normalizeKeyTonic(dominantTonic),
    mode: key.mode
  };
}

/**
 * Get the subdominant key (a perfect 5th down / perfect 4th up)
 * @param key The input key
 * @returns The subdominant key (same mode)
 *
 * Examples:
 * - C major → F major
 * - A minor → D minor
 */
export function getSubdominantKey(key: Key): Key {
  const subdominantTonic = transposeNote(key.tonic, -7, false); // -7 semitones = down a 5th
  return {
    tonic: normalizeKeyTonic(subdominantTonic),
    mode: key.mode
  };
}

/**
 * Get a key a half-step (semitone) higher
 * Common in "truck driver's modulation" - dramatic lift
 */
export function getHalfStepUp(key: Key): Key {
  const newTonic = transposeNote(key.tonic, 1, true);
  return {
    tonic: normalizeKeyTonic(newTonic),
    mode: key.mode
  };
}

/**
 * Get a key a whole-step (two semitones) higher
 * Creates a lifting effect, common in pop/rock
 */
export function getWholeStepUp(key: Key): Key {
  const newTonic = transposeNote(key.tonic, 2, true);
  return {
    tonic: normalizeKeyTonic(newTonic),
    mode: key.mode
  };
}

/**
 * Get a chromatic mediant key (3rd relationship but not diatonic)
 * Examples: C major → E major, C major → Ab major
 * Creates unexpected but interesting color changes
 */
export function getChromaticMediant(key: Key): Key {
  const options = [
    transposeNote(key.tonic, 4, true),   // Major 3rd up (C → E)
    transposeNote(key.tonic, -4, false), // Major 3rd down (C → Ab)
    transposeNote(key.tonic, 3, false),  // Minor 3rd up (C → Eb)
    transposeNote(key.tonic, -3, false), // Minor 3rd down (C → A)
  ];

  // Filter out the relative key (which is also a minor 3rd relationship)
  const relativeKey = getRelativeKey(key);
  const filteredOptions = options.filter(tonic =>
    normalizeKeyTonic(tonic) !== normalizeKeyTonic(relativeKey.tonic)
  );

  // Pick a random chromatic mediant
  const chosenTonic = filteredOptions[Math.floor(Math.random() * filteredOptions.length)];

  // Randomly choose major or minor mode for variety
  const newMode = Math.random() < 0.5 ? 'major' : 'minor';

  return {
    tonic: normalizeKeyTonic(chosenTonic),
    mode: newMode as 'major' | 'minor'
  };
}

/**
 * Get all closely related keys (within 1 step on circle of fifths)
 * @param key The input key
 * @returns Array of closely related keys
 */
export function getCloselyRelatedKeys(key: Key): Key[] {
  return [
    getDominantKey(key),
    getSubdominantKey(key),
    getRelativeKey(key),
    getParallelKey(key),
  ];
}

/**
 * Score how compatible/smooth a key transition would be
 * @param fromKey Starting key
 * @param toKey Destination key
 * @returns Compatibility score (0-100, higher is more compatible)
 */
export function getKeyCompatibilityScore(fromKey: Key, toKey: Key): number {
  const normalizedFrom = normalizeKeyTonic(fromKey.tonic);
  const normalizedTo = normalizeKeyTonic(toKey.tonic);

  // Same key = perfect compatibility
  if (normalizedFrom === normalizedTo && fromKey.mode === toKey.mode) {
    return 100;
  }

  // Relative keys = very compatible (share key signature)
  if (areRelativeKeys(fromKey, toKey)) {
    return 95;
  }

  // Parallel keys = good compatibility (same tonic)
  if (normalizedFrom === normalizedTo) {
    return 85;
  }

  // Dominant/Subdominant = good compatibility (circle of 5ths)
  const circleDistance = getCircleDistance(fromKey, toKey);
  if (circleDistance === 1 && fromKey.mode === toKey.mode) {
    return 80;
  }

  // Other relationships based on circle distance
  if (circleDistance === 2) return 60;
  if (circleDistance === 3) return 40;
  if (circleDistance === 4) return 30;
  if (circleDistance === 5) return 25;
  if (circleDistance === 6) return 20; // Tritone - most distant

  return 50; // Default for other relationships
}

/**
 * Get a random key from common/popular keys
 * Used for first scene or when no previous context exists
 *
 * Weighted toward keys that are easier to play (fewer accidentals)
 */
export function getRandomPopularKey(): Key {
  const popularMajorKeys = ['C', 'G', 'D', 'A', 'E', 'F', 'Bb'];
  const popularMinorKeys = ['A', 'E', 'D', 'B', 'F#', 'C', 'G'];

  const isMajor = Math.random() < 0.6; // 60% major, 40% minor (reflects pop music)

  if (isMajor) {
    const tonic = popularMajorKeys[Math.floor(Math.random() * popularMajorKeys.length)];
    return { tonic, mode: 'major' };
  } else {
    const tonic = popularMinorKeys[Math.floor(Math.random() * popularMinorKeys.length)];
    return { tonic, mode: 'minor' };
  }
}
