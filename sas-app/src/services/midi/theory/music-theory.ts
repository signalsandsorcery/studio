/**
 * Music Theory Utilities
 * Provides musical knowledge for MIDI generation
 */

import { Key, Mode } from '../schemas/clip-spec.schema';

// Note names to semitone mapping
const NOTE_TO_SEMITONE: Record<string, number> = {
  'C': 0, 'B#': 0,
  'C#': 1, 'Db': 1,
  'D': 2,
  'D#': 3, 'Eb': 3,
  'E': 4, 'Fb': 4,
  'F': 5, 'E#': 5,
  'F#': 6, 'Gb': 6,
  'G': 7,
  'G#': 8, 'Ab': 8,
  'A': 9,
  'A#': 10, 'Bb': 10,
  'B': 11, 'Cb': 11
};

// Scale intervals (in semitones from root)
const SCALE_INTERVALS: Record<Mode, number[]> = {
  'major': [0, 2, 4, 5, 7, 9, 11],
  'minor': [0, 2, 3, 5, 7, 8, 10],
  'dorian': [0, 2, 3, 5, 7, 9, 10],
  'phrygian': [0, 1, 3, 5, 7, 8, 10],
  'lydian': [0, 2, 4, 6, 7, 9, 11],
  'mixolydian': [0, 2, 4, 5, 7, 9, 10],
  'aeolian': [0, 2, 3, 5, 7, 8, 10], // Same as natural minor
  'locrian': [0, 1, 3, 5, 6, 8, 10],
  'harmonic_minor': [0, 2, 3, 5, 7, 8, 11],
  'melodic_minor': [0, 2, 3, 5, 7, 9, 11],
  'blues': [0, 3, 5, 6, 7, 10], // Blues scale
  'pentatonic_major': [0, 2, 4, 7, 9],
  'pentatonic_minor': [0, 3, 5, 7, 10]
};

// Common chord progressions (as scale degrees)
export const COMMON_PROGRESSIONS = {
  'I-V-vi-IV': [1, 5, 6, 4], // Pop progression
  'I-IV-V': [1, 4, 5], // Classic rock/blues
  'ii-V-I': [2, 5, 1], // Jazz
  'I-vi-IV-V': [1, 6, 4, 5], // 50s progression
  'vi-IV-I-V': [6, 4, 1, 5], // Alternative pop
  'I-bVII-IV-I': [1, 7, 4, 1], // Rock
  'i-iv-i-V': [1, 4, 1, 5], // Minor blues
  'i-bVII-bVI-V': [1, 7, 6, 5] // Andalusian cadence
};

export class MusicTheory {
  /**
   * Get the MIDI pitch for a note name and octave
   */
  static noteToPitch(note: Key, octave: number): number {
    const semitone = NOTE_TO_SEMITONE[note];
    if (semitone === undefined) {
      throw new Error(`Unknown note: ${note}`);
    }
    return (octave + 1) * 12 + semitone;
  }

  /**
   * Get the note name from a MIDI pitch
   */
  static pitchToNote(pitch: number): { note: string; octave: number } {
    const octave = Math.floor(pitch / 12) - 1;
    const semitone = pitch % 12;
    const noteNames = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
    return { note: noteNames[semitone], octave };
  }

  /**
   * Get scale pitches for a given key and mode
   */
  static getScalePitches(key: Key, mode: Mode, octaveStart: number = 3, octaveRange: number = 2): number[] {
    const root = NOTE_TO_SEMITONE[key];
    const intervals = SCALE_INTERVALS[mode];
    const pitches: number[] = [];

    for (let octave = octaveStart; octave < octaveStart + octaveRange; octave++) {
      for (const interval of intervals) {
        const pitch = (octave + 1) * 12 + root + interval;
        if (pitch <= 127) {
          pitches.push(pitch);
        }
      }
    }

    return pitches;
  }

  /**
   * Check if a pitch is in a given scale
   */
  static isInScale(pitch: number, key: Key, mode: Mode): boolean {
    const root = NOTE_TO_SEMITONE[key];
    const intervals = SCALE_INTERVALS[mode];
    const pitchClass = (pitch - root + 12) % 12;
    return intervals.includes(pitchClass);
  }

  /**
   * Get chord tones for a scale degree
   */
  static getChordTones(scaleDegree: number, key: Key, mode: Mode, octave: number = 3): number[] {
    // Get scale pitches for two octaves to ensure we can build chords
    const scalePitches = this.getScalePitches(key, mode, octave, 2);
    const index = scaleDegree - 1; // Convert to 0-based

    if (index < 0 || index >= 7) {
      throw new Error(`Invalid scale degree: ${scaleDegree}`);
    }

    // Build triad from scale (1st, 3rd, 5th notes)
    const chord: number[] = [];
    chord.push(scalePitches[index]);
    chord.push(scalePitches[index + 2]);
    chord.push(scalePitches[index + 4]);

    return chord;
  }

  /**
   * Quantize a time value to the nearest grid position
   */
  static quantizeToGrid(time: number, gridSize: string): number {
    const gridValues: Record<string, number> = {
      '1/1': 4.0,
      '1/2': 2.0,
      '1/4': 1.0,
      '1/8': 0.5,
      '1/16': 0.25,
      '1/32': 0.125,
      '1/64': 0.0625,
      '1/4T': 2/3, // Triplet quarter
      '1/8T': 1/3, // Triplet eighth
      '1/16T': 1/6, // Triplet sixteenth
      '1/32T': 1/12 // Triplet thirty-second
    };

    const grid = gridValues[gridSize] || 0.25;
    return Math.round(time / grid) * grid;
  }

  /**
   * Apply swing to a time value
   */
  static applySwing(time: number, swingPercent: number, gridSize: string = '1/16'): number {
    if (swingPercent === 0) return time;

    const grid = this.quantizeToGrid(1, gridSize);
    const beatPosition = (time / grid) % 2;

    // Apply swing only to off-beats
    if (beatPosition >= 0.9 && beatPosition <= 1.1) {
      const swingAmount = (swingPercent / 100) * (grid / 3);
      return time + swingAmount;
    }

    return time;
  }

  /**
   * Humanize timing (add small random variations)
   */
  static humanizeTiming(time: number, amount: number = 10): number {
    const maxDeviation = 0.05 * (amount / 100); // Max 5% deviation at 100% humanization
    const deviation = (Math.random() - 0.5) * 2 * maxDeviation;
    return Math.max(0, time + deviation);
  }

  /**
   * Humanize velocity
   */
  static humanizeVelocity(velocity: number, amount: number = 10): number {
    const maxDeviation = 20 * (amount / 100); // Max ±20 velocity at 100%
    const deviation = Math.round((Math.random() - 0.5) * 2 * maxDeviation);
    return Math.max(1, Math.min(127, velocity + deviation));
  }

  /**
   * Get suggested register (pitch range) for a musical role
   */
  static getSuggestedRegister(role: string): [number, number] {
    const registers: Record<string, [number, number]> = {
      'bass': [28, 55], // E1 to G3
      'drums': [35, 81], // Kick to high toms
      'lead': [60, 96], // C4 to C7
      'pad': [48, 84], // C3 to C6
      'chords': [48, 72], // C3 to C5
      'melody': [60, 84], // C4 to C6
      'harmony': [55, 79], // G3 to G5
      'percussion': [60, 84], // Standard percussion range
      'fx': [0, 127], // Full range
      'arpeggio': [48, 84], // C3 to C6
      'ostinato': [36, 72] // C2 to C5
    };

    return registers[role] || [48, 84]; // Default C3 to C6
  }

  /**
   * Get density suggestion for a role
   */
  static getSuggestedDensity(role: string): number {
    const densities: Record<string, number> = {
      'bass': 2, // Sparse, foundational
      'drums': 4, // Busy
      'lead': 3, // Moderate
      'pad': 1, // Very sparse
      'chords': 2, // Sparse
      'melody': 3, // Moderate
      'harmony': 2, // Sparse
      'percussion': 4, // Busy
      'fx': 2, // Sparse
      'arpeggio': 5, // Very busy
      'ostinato': 4 // Busy, repetitive
    };

    return densities[role] || 3;
  }

  /**
   * Clamp pitch to range
   */
  static clampPitch(pitch: number, min: number = 0, max: number = 127): number {
    return Math.max(min, Math.min(max, pitch));
  }

  /**
   * Transpose a pitch by semitones
   */
  static transpose(pitch: number, semitones: number): number {
    return this.clampPitch(pitch + semitones);
  }

  /**
   * Get the interval between two pitches
   */
  static getInterval(pitch1: number, pitch2: number): number {
    return Math.abs(pitch2 - pitch1);
  }

  /**
   * Check if an interval is consonant
   */
  static isConsonant(interval: number): boolean {
    const consonantIntervals = [0, 3, 4, 5, 7, 8, 9, 12, 15, 16]; // Unison, 3rd, 4th, 5th, etc.
    return consonantIntervals.includes(interval % 12);
  }

  /**
   * Simple voice leading - find nearest note in target chord
   */
  static voiceLead(fromPitch: number, toChordPitches: number[]): number {
    if (toChordPitches.length === 0) return fromPitch;

    let nearest = toChordPitches[0];
    let minDistance = Math.abs(fromPitch - nearest);

    for (const pitch of toChordPitches) {
      const distance = Math.abs(fromPitch - pitch);
      if (distance < minDistance) {
        minDistance = distance;
        nearest = pitch;
      }
    }

    return nearest;
  }
}