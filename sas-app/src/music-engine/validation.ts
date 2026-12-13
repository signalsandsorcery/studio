/**
 * Validation utilities for music engine entities
 */

import {
  MusicEngineError,
  ErrorCode,
  ValidationError,
  validationError,
  chordKeyMismatchError,
  chordCountMismatchError,
  invalidChordFormatError,
  lengthInheritanceViolationError,
} from './errors';
import { Loop, Section, Song, Key, MusicalStyle } from './song-schema';
import { chordFitsScale, buildScale, CHORD_TYPES } from './music-theory-constants';

// Map mode names to scale type keys
const MODE_TO_SCALE: Record<string, string> = {
  'major': 'MAJOR',
  'minor': 'NATURAL_MINOR',
  'dorian': 'DORIAN',
  'phrygian': 'PHRYGIAN',
  'lydian': 'LYDIAN',
  'mixolydian': 'MIXOLYDIAN',
  'aeolian': 'AEOLIAN',
  'locrian': 'LOCRIAN',
  'harmonic_minor': 'HARMONIC_MINOR',
  'melodic_minor': 'MELODIC_MINOR',
};

// Styles that allow non-diatonic progressions
const FLEXIBLE_STYLES: MusicalStyle[] = ['blues', 'jazz', 'chromatic', 'atonal', 'free'];

/**
 * Parse a chord string in the format "root:type"
 */
export function parseChordString(chordString: string): { root: string; type: string } | null {
  const parts = chordString.split(':');
  if (parts.length !== 2) {
    return null;
  }
  return { root: parts[0], type: parts[1] };
}

/**
 * Validate a single chord string format
 */
export function validateChordFormat(chord: string): void {
  const parsed = parseChordString(chord);
  if (!parsed) {
    throw invalidChordFormatError(chord);
  }
}

/**
 * Validate that all chords in a loop conform to the loop's key
 * Skips validation for flexible styles (blues, jazz, chromatic, etc.)
 */
export function validateChordsInKey(
  chords: string[],
  key: Key | undefined,
  style?: MusicalStyle,
  context?: string
): void {
  // Skip validation if no key is provided
  if (!key) {
    return;
  }

  // Skip validation for flexible modes that allow non-diatonic progressions
  if (key.mode === 'blues' || key.mode === 'chromatic' || key.mode === 'none') {
    return;
  }

  // Skip validation for flexible styles
  if (style && FLEXIBLE_STYLES.includes(style)) {
    return;
  }

  const scaleType = MODE_TO_SCALE[key.mode.toLowerCase()];
  if (!scaleType) {
    throw new MusicEngineError(
      ErrorCode.INVALID_INPUT,
      `Unknown mode: ${key.mode}`,
      400
    );
  }
  buildScale(key.tonic, scaleType as any);

  for (const chord of chords) {
    const parsed = parseChordString(chord);
    if (!parsed) {
      throw invalidChordFormatError(chord);
    }

    // Look up the chord definition
    const chordType = Object.values(CHORD_TYPES).find(ct => ct.symbol === parsed.type);
    if (!chordType) {
      throw new MusicEngineError(
        ErrorCode.INVALID_INPUT,
        `Unknown chord type: ${parsed.type}`,
        400
      );
    }

    if (!chordFitsScale(parsed.root, chordType, key.tonic, scaleType as any)) {
      throw chordKeyMismatchError(chord, key, context);
    }
  }
}

/**
 * Validate that the number of chords matches the bar length and time signature
 */
export function validateChordCount(
  chords: string[],
  bars: number,
  beatsPerBar: number = 4
): void {
  const expectedChords = bars * beatsPerBar;
  if (chords.length !== expectedChords) {
    throw chordCountMismatchError(expectedChords, chords.length, bars, beatsPerBar);
  }
}

/**
 * Get effective key for an entity based on inheritance
 * Key inheritance: Loop -> Section -> Song
 */
export function getEffectiveKey(
  entity: { key?: Key },
  parent?: { key?: Key },
  grandParent?: { key?: Key }
): Key {
  return entity.key || parent?.key || grandParent?.key || { tonic: 'C', mode: 'major' };
}

/**
 * Validate a loop's structure and content
 * Key inheritance: Loop key -> Section key -> Song key
 */
export function validateLoop(
  loop: Partial<Loop>,
  parentKey?: Key,
  beatsPerBar: number = 4
): void {
  const errors: ValidationError[] = [];

  // Validate required fields
  if (!loop.name || loop.name.trim() === '') {
    errors.push({
      field: 'name',
      value: loop.name,
      constraint: 'required',
      message: 'Loop name is required',
    });
  }

  if (!loop.bars || loop.bars <= 0) {
    errors.push({
      field: 'bars',
      value: loop.bars,
      constraint: 'positive',
      message: 'Loop must have at least 1 bar',
    });
  }

  if (!loop.chordsPerBeat || !Array.isArray(loop.chordsPerBeat)) {
    errors.push({
      field: 'chordsPerBeat',
      value: loop.chordsPerBeat,
      constraint: 'required',
      message: 'Loop must have chords array',
    });
  }

  if (errors.length > 0) {
    throw validationError('Loop validation failed', errors);
  }

  // Validate chord format
  for (const chord of loop.chordsPerBeat!) {
    validateChordFormat(chord);
  }

  // Validate chord count matches bar length
  validateChordCount(loop.chordsPerBeat!, loop.bars!, beatsPerBar);

  // Determine effective key for validation
  // If loop has its own key, use it; otherwise use parent key
  const effectiveKey = loop.key || parentKey;

  // Validate chords against key with style context
  validateChordsInKey(loop.chordsPerBeat!, effectiveKey, loop.style, `loop '${loop.name}'`);
}

/**
 * Validate that a loop can be used in a section
 * Key inheritance works as follows:
 * - Loop inherits from Section if no key specified
 * - Section inherits from Song if no key specified
 * - Validation ensures chords fit the effective key
 */
export function validateLoopInSection(
  loop: Loop,
  section: Section,
  song: Song
): void {
  // Get effective keys using inheritance chain
  const loopEffectiveKey = getEffectiveKey(loop, section, song);

  // Validate that loop's chords fit in the effective key context
  // Use loop's style or section's style for validation context
  const style = loop.style || section.style;
  validateChordsInKey(
    loop.chordsPerBeat,
    loopEffectiveKey,
    style,
    `Loop '${loop.name}' in section '${section.name}'`
  );
}

/**
 * Validate section structure
 */
export function validateSection(
  section: Partial<Section>,
  song: Song
): void {
  const errors: ValidationError[] = [];

  // Validate required fields
  if (!section.name || section.name.trim() === '') {
    errors.push({
      field: 'name',
      value: section.name,
      constraint: 'required',
      message: 'Section name is required',
    });
  }

  if (!section.loopSequence || !Array.isArray(section.loopSequence)) {
    errors.push({
      field: 'loopSequence',
      value: section.loopSequence,
      constraint: 'required',
      message: 'Section must have a loop sequence',
    });
  }

  if (section.loopSequence && section.loopSequence.length === 0) {
    errors.push({
      field: 'loopSequence',
      value: section.loopSequence,
      constraint: 'non-empty',
      message: 'Section must contain at least one loop',
    });
  }

  if (errors.length > 0) {
    throw validationError('Section validation failed', errors);
  }

  // Validate all referenced loops exist and are compatible
  for (const loopId of section.loopSequence!) {
    const loop = song.loops[loopId];
    if (!loop) {
      errors.push({
        field: 'loopSequence',
        value: loopId,
        constraint: 'reference',
        message: `Loop '${loopId}' not found in song`,
      });
      continue;
    }

    // Validate loop compatibility with section
    try {
      validateLoopInSection(loop, section as Section, song);
    } catch (error) {
      if (error instanceof MusicEngineError) {
        errors.push({
          field: 'loopSequence',
          value: loopId,
          constraint: 'compatibility',
          message: error.message,
        });
      }
    }
  }

  if (errors.length > 0) {
    throw validationError('Section validation failed', errors);
  }
}

/**
 * Calculate the total length of a section in beats
 */
export function calculateSectionLength(
  section: Section,
  song: Song,
  beatsPerBar: number = 4
): number {
  let totalBeats = 0;

  for (const loopId of section.loopSequence) {
    const loop = song.loops[loopId];
    if (loop) {
      totalBeats += loop.bars * beatsPerBar;
    }
  }

  return totalBeats;
}

/**
 * Validate that all loops in a sequence have compatible lengths
 */
export function validateLoopSequenceLength(
  loopIds: string[],
  song: Song,
  expectedTotalBeats?: number,
  beatsPerBar: number = 4
): void {
  let totalBeats = 0;

  for (const loopId of loopIds) {
    const loop = song.loops[loopId];
    if (!loop) {
      throw new MusicEngineError(
        ErrorCode.LOOP_NOT_FOUND,
        `Loop '${loopId}' not found`,
        404
      );
    }
    totalBeats += loop.bars * beatsPerBar;
  }

  if (expectedTotalBeats && totalBeats !== expectedTotalBeats) {
    throw lengthInheritanceViolationError(
      totalBeats,
      expectedTotalBeats,
      'Loop sequence'
    );
  }
}

/**
 * Validate updates to a loop
 */
export function validateLoopUpdate(
  existingLoop: Loop,
  updates: Partial<Loop>,
  song: Song,
  beatsPerBar: number = 4
): void {
  const updatedLoop = { ...existingLoop, ...updates };

  // Check which sections use this loop
  const affectedSections: string[] = [];
  for (const [sectionId, section] of Object.entries(song.sections)) {
    if (section.loopSequence.includes(existingLoop.id)) {
      affectedSections.push(sectionId);
    }
  }

  // Validate the updated loop
  validateLoop(updatedLoop, undefined, beatsPerBar);

  // If loop is used in sections, validate compatibility
  for (const sectionId of affectedSections) {
    const section = song.sections[sectionId];
    try {
      validateLoopInSection(updatedLoop as Loop, section, song);
    } catch (error) {
      if (error instanceof MusicEngineError) {
        throw new MusicEngineError(
          ErrorCode.UPDATE_FAILED,
          `Cannot update loop: ${error.message}`,
          400,
          { affectedSections }
        );
      }
    }
  }
}

/**
 * Detect possible keys for a chord progression
 * Returns multiple possibilities for ambiguous progressions
 */
export function detectPossibleKeys(chords: string[]): Array<{ key: Key; confidence: number }> {
  const results: Array<{ key: Key; confidence: number }> = [];

  // Parse all chords
  const parsedChords = chords.map(c => parseChordString(c)).filter(c => c !== null);
  if (parsedChords.length === 0) {
    return [];
  }

  // Check for blues progression patterns (I7-IV7-V7)
  const isBluesLike = parsedChords.filter(c => c!.type === '7').length / parsedChords.length > 0.5;

  if (isBluesLike) {
    // Detect blues key based on common blues patterns
    const roots = parsedChords.map(c => c!.root);
    const uniqueRoots = [...new Set(roots)];

    // Look for I-IV-V pattern
    if (uniqueRoots.length >= 3) {
      // Simplified: assume first unique root is tonic
      results.push({
        key: { tonic: uniqueRoots[0], mode: 'blues' },
        confidence: 0.8
      });
    }
  }

  // Try common keys and see which ones fit best
  const commonKeys = [
    { tonic: 'C', mode: 'major' as const },
    { tonic: 'G', mode: 'major' as const },
    { tonic: 'D', mode: 'major' as const },
    { tonic: 'A', mode: 'major' as const },
    { tonic: 'E', mode: 'major' as const },
    { tonic: 'F', mode: 'major' as const },
    { tonic: 'A', mode: 'minor' as const },
    { tonic: 'E', mode: 'minor' as const },
    { tonic: 'D', mode: 'minor' as const },
  ];

  for (const key of commonKeys) {
    const scaleType = MODE_TO_SCALE[key.mode];
    if (!scaleType) continue;

    let matches = 0;

    for (const chord of parsedChords) {
      const chordType = Object.values(CHORD_TYPES).find(ct => ct.symbol === chord!.type);
      if (chordType && chordFitsScale(chord!.root, chordType, key.tonic, scaleType as any)) {
        matches++;
      }
    }

    const confidence = matches / parsedChords.length;
    if (confidence > 0.6) {
      results.push({ key, confidence });
    }
  }

  // Sort by confidence
  results.sort((a, b) => b.confidence - a.confidence);

  // If no good matches, suggest chromatic
  if (results.length === 0) {
    results.push({
      key: { tonic: 'C', mode: 'chromatic' },
      confidence: 0.5
    });
  }

  return results;
}

/**
 * Analyze a chord progression and return musical insights
 */
export function analyzeProgression(chords: string[]): {
  possibleKeys: Array<{ key: Key; confidence: number }>;
  isBlues: boolean;
  isJazz: boolean;
  isChromatic: boolean;
  suggestedStyle?: MusicalStyle;
} {
  const possibleKeys = detectPossibleKeys(chords);
  const parsedChords = chords.map(c => parseChordString(c)).filter(c => c !== null);

  // Detect characteristics
  const has7thChords = parsedChords.filter(c => c!.type.includes('7')).length > 0;
  const hasDominant7ths = parsedChords.filter(c => c!.type === '7').length / parsedChords.length > 0.5;
  const hasExtensions = parsedChords.filter(c =>
    c!.type.includes('9') || c!.type.includes('11') || c!.type.includes('13')
  ).length > 0;

  const isBlues = hasDominant7ths && possibleKeys.some(k => k.key.mode === 'blues');
  const isJazz = has7thChords && hasExtensions;
  const isChromatic = possibleKeys.length === 0 ||
                      possibleKeys[0].confidence < 0.5 ||
                      possibleKeys.some(k => k.key.mode === 'chromatic');

  let suggestedStyle: MusicalStyle | undefined;
  if (isBlues) suggestedStyle = 'blues';
  else if (isJazz) suggestedStyle = 'jazz';
  else if (isChromatic) suggestedStyle = 'chromatic';

  return {
    possibleKeys,
    isBlues,
    isJazz,
    isChromatic,
    suggestedStyle
  };
}