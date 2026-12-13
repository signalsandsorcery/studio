/**
 * Intelligent Key Selection Service
 *
 * Selects musically appropriate keys for new scenes based on the harmonic context
 * of previous scenes in the project. Uses probability-based selection informed by
 * common practice in popular music, film scoring, and classical composition.
 *
 * Probability Distribution (based on music theory research):
 * - 45% Same key as most recent scene (maintaining continuity)
 * - 30% Relative major/minor (most common key change - shares key signature)
 * - 12% Dominant/Subdominant (circle of 5ths relationships)
 * - 5% Parallel major/minor (same tonic, dramatic mode change)
 * - 5% Step modulation (half-step or whole-step up for lift)
 * - 3% Chromatic/distant (unexpected relationships for variety)
 */

import { Key, ChordSymbol, Scene } from '../models/LoopProject';
import {
  getRelativeKey,
  getParallelKey,
  getDominantKey,
  getSubdominantKey,
  getHalfStepUp,
  getWholeStepUp,
  getChromaticMediant,
  getCircleDistance,
  normalizeKeyTonic,
} from './circle-of-fifths';
import { generateChordProgressionWithKey } from './chord-progression-generator';
import { tryParseTimeSignature } from '../../shared/utils/time-signature';

/**
 * Analysis of previous scene keys
 */
export interface KeyAnalysis {
  /** Most recent scene's key */
  mostRecentKey: Key;
  /** All unique keys used in the project */
  uniqueKeys: Key[];
  /** Most frequently used key */
  dominantKey: Key | null;
  /** Number of key changes in the project */
  keyChangeCount: number;
}

/**
 * Analyze the keys used in all previous scenes
 */
export function analyzeProjectKeys(scenes: Scene[]): KeyAnalysis {
  if (scenes.length === 0) {
    throw new Error('Cannot analyze keys: no previous scenes');
  }

  const mostRecentKey = scenes[scenes.length - 1].chordProgression.key;

  // Collect all keys (normalized)
  const allKeys = scenes.map(s => ({
    tonic: normalizeKeyTonic(s.chordProgression.key.tonic),
    mode: s.chordProgression.key.mode
  }));

  // Find unique keys
  const uniqueKeys: Key[] = [];
  for (const key of allKeys) {
    const exists = uniqueKeys.some(uk =>
      normalizeKeyTonic(uk.tonic) === key.tonic && uk.mode === key.mode
    );
    if (!exists) {
      uniqueKeys.push(key);
    }
  }

  // Find most frequent key
  const keyFrequency = new Map<string, { key: Key; count: number }>();
  for (const key of allKeys) {
    const keyString = `${key.tonic}-${key.mode}`;
    if (keyFrequency.has(keyString)) {
      keyFrequency.get(keyString)!.count++;
    } else {
      keyFrequency.set(keyString, { key, count: 1 });
    }
  }

  let dominantKey: Key | null = null;
  let maxCount = 0;
  for (const { key, count } of keyFrequency.values()) {
    if (count > maxCount) {
      maxCount = count;
      dominantKey = key;
    }
  }

  // Count key changes (where key differs from previous scene)
  let keyChangeCount = 0;
  for (let i = 1; i < allKeys.length; i++) {
    const prev = allKeys[i - 1];
    const curr = allKeys[i];
    if (normalizeKeyTonic(prev.tonic) !== normalizeKeyTonic(curr.tonic) || prev.mode !== curr.mode) {
      keyChangeCount++;
    }
  }

  return {
    mostRecentKey,
    uniqueKeys,
    dominantKey,
    keyChangeCount,
  };
}

/**
 * Select a new key using probability-based music theory
 *
 * Probability distribution:
 * - 45% Same key
 * - 30% Relative major/minor (most common key change in popular music)
 * - 12% Dominant/Subdominant (circle of 5ths)
 * - 5% Parallel major/minor
 * - 5% Step modulation
 * - 3% Chromatic/distant
 *
 * @param previousScenes All previous scenes in the project
 * @returns Selected key based on musical probabilities
 */
export function selectKeyWithProbabilities(previousScenes: Scene[]): Key {
  if (previousScenes.length === 0) {
    throw new Error('Cannot select key: no previous scenes');
  }

  const analysis = analyzeProjectKeys(previousScenes);
  const mostRecentKey = analysis.mostRecentKey;

  // Generate random value 0-1 for probability selection
  const roll = Math.random();

  // 45% - Stay in same key as most recent
  if (roll < 0.45) {
    return mostRecentKey;
  }

  // 30% - Relative major/minor (shares key signature)
  // This is the most common key change in popular music
  if (roll < 0.75) {
    return getRelativeKey(mostRecentKey);
  }

  // 12% - Dominant (5th up) or Subdominant (5th down)
  if (roll < 0.87) {
    // Equal chance of dominant vs subdominant
    return Math.random() < 0.5
      ? getDominantKey(mostRecentKey)
      : getSubdominantKey(mostRecentKey);
  }

  // 5% - Parallel major/minor (same tonic, different mode)
  if (roll < 0.92) {
    return getParallelKey(mostRecentKey);
  }

  // 5% - Step modulation (half or whole step up)
  if (roll < 0.97) {
    // Favor whole step (more common than half step)
    return Math.random() < 0.7
      ? getWholeStepUp(mostRecentKey)
      : getHalfStepUp(mostRecentKey);
  }

  // 3% - Chromatic mediant or other distant relationship
  return getChromaticMediant(mostRecentKey);
}

/**
 * Generate key and chords for a new scene using intelligent selection
 *
 * This is the main entry point for intelligent key selection.
 * It analyzes previous scenes and selects a musically appropriate key,
 * then generates a chord progression in that key.
 *
 * @param previousScenes All previous scenes in the project
 * @param bars Number of bars in the chord progression (default 4)
 * @param style Musical style for chord progression (default 'pop')
 * @returns Key and chord progression for the new scene
 */
export function generateIntelligentKeyAndChords(
  previousScenes: Scene[],
  bars: number = 4,
  style: 'pop' | 'jazz' | 'blues' | 'electronic' = 'pop',
  timeSignature: string = '4/4'
): { key: Key; chords: ChordSymbol[] } {
  // Select key based on previous scenes
  const selectedKey = selectKeyWithProbabilities(previousScenes);

  // Chord-grid stride = the scene meter's slots per bar (one slot per
  // denominator beat, Migration 078). Default '4/4' → the historical 4.
  const slotsPerBar = tryParseTimeSignature(timeSignature)?.slotsPerBar ?? 4;

  // Generate chord progression in the selected key
  // Note: Intelligent key selection only uses 'major' and 'minor' modes
  const progression = generateChordProgressionWithKey(
    selectedKey.tonic,
    selectedKey.mode as 'major' | 'minor',
    bars,
    slotsPerBar,
    style
  );

  return {
    key: selectedKey,
    chords: progression.chords
  };
}

/**
 * Get a descriptive reason for why a particular key was selected
 *
 * Useful for debugging, testing, and potentially UI feedback
 *
 * @param previousKey The key of the previous scene
 * @param selectedKey The newly selected key
 * @returns Human-readable description of the relationship
 */
export function describeKeyRelationship(previousKey: Key, selectedKey: Key): string {
  const prevTonic = normalizeKeyTonic(previousKey.tonic);
  const selTonic = normalizeKeyTonic(selectedKey.tonic);

  // Same key
  if (prevTonic === selTonic && previousKey.mode === selectedKey.mode) {
    return 'Same key (maintains harmonic continuity)';
  }

  // Relative major/minor
  const relative = getRelativeKey(previousKey);
  if (normalizeKeyTonic(relative.tonic) === selTonic && relative.mode === selectedKey.mode) {
    return 'Relative key (shares key signature, smooth transition)';
  }

  // Parallel major/minor
  if (prevTonic === selTonic) {
    return `Parallel ${selectedKey.mode} (same tonic, mode change for contrast)`;
  }

  // Dominant
  const dominant = getDominantKey(previousKey);
  if (normalizeKeyTonic(dominant.tonic) === selTonic && dominant.mode === selectedKey.mode) {
    return 'Dominant key (up a perfect 5th, creates tension/lift)';
  }

  // Subdominant
  const subdominant = getSubdominantKey(previousKey);
  if (normalizeKeyTonic(subdominant.tonic) === selTonic && subdominant.mode === selectedKey.mode) {
    return 'Subdominant key (down a perfect 5th, relaxing effect)';
  }

  // Half-step modulation
  const halfStep = getHalfStepUp(previousKey);
  if (normalizeKeyTonic(halfStep.tonic) === selTonic && halfStep.mode === selectedKey.mode) {
    return 'Half-step modulation (dramatic lift, "truck driver" modulation)';
  }

  // Whole-step modulation
  const wholeStep = getWholeStepUp(previousKey);
  if (normalizeKeyTonic(wholeStep.tonic) === selTonic && wholeStep.mode === selectedKey.mode) {
    return 'Whole-step modulation (lifting effect, common in pop/rock)';
  }

  // Circle of fifths distance
  const circleDistance = getCircleDistance(previousKey, selectedKey);
  if (circleDistance <= 2) {
    return `Closely related (${circleDistance} steps on circle of fifths)`;
  }

  if (circleDistance >= 5) {
    return `Distant relationship (${circleDistance} steps on circle, chromatic mediant or tritone)`;
  }

  return `Moderately related (${circleDistance} steps on circle of fifths)`;
}

/**
 * Validate that a key selection makes musical sense
 *
 * This is primarily for testing and safety checks
 *
 * @param previousScenes Previous scenes
 * @param selectedKey The key that was selected
 * @returns True if the selection is valid
 */
export function validateKeySelection(previousScenes: Scene[], selectedKey: Key): boolean {
  if (previousScenes.length === 0) {
    // No previous scenes - any key is valid
    return true;
  }

  // Check that the key is properly formed
  if (!selectedKey.tonic || !selectedKey.mode) {
    return false;
  }

  if (selectedKey.mode !== 'major' && selectedKey.mode !== 'minor') {
    return false;
  }

  // Check that tonic is a valid note
  const validNotes = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B', 'C#', 'D#', 'G#', 'A#'];
  if (!validNotes.includes(selectedKey.tonic)) {
    return false;
  }

  return true;
}
