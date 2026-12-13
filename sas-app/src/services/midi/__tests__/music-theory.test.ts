/**
 * Tests for Music Theory Utilities
 */

import { MusicTheory } from '../theory/music-theory';

describe('MusicTheory', () => {
  describe('Note/Pitch Conversion', () => {
    it('should convert note names to MIDI pitches', () => {
      expect(MusicTheory.noteToPitch('C', 4)).toBe(60); // Middle C
      expect(MusicTheory.noteToPitch('A', 4)).toBe(69); // A440
      expect(MusicTheory.noteToPitch('C', 3)).toBe(48);
      expect(MusicTheory.noteToPitch('G#', 5)).toBe(80);
    });

    it('should convert MIDI pitches to note names', () => {
      const middleC = MusicTheory.pitchToNote(60);
      expect(middleC.note).toBe('C');
      expect(middleC.octave).toBe(4);

      const a440 = MusicTheory.pitchToNote(69);
      expect(a440.note).toBe('A');
      expect(a440.octave).toBe(4);
    });

    it('should handle enharmonic equivalents', () => {
      expect(MusicTheory.noteToPitch('C#', 4)).toBe(MusicTheory.noteToPitch('Db', 4));
      expect(MusicTheory.noteToPitch('F#', 4)).toBe(MusicTheory.noteToPitch('Gb', 4));
    });
  });

  describe('Scale Generation', () => {
    it('should generate correct major scale pitches', () => {
      const cMajor = MusicTheory.getScalePitches('C', 'major', 4, 1);
      expect(cMajor).toEqual([60, 62, 64, 65, 67, 69, 71]); // C D E F G A B
    });

    it('should generate correct minor scale pitches', () => {
      const aMinor = MusicTheory.getScalePitches('A', 'minor', 3, 1);
      expect(aMinor).toEqual([57, 59, 60, 62, 64, 65, 67]); // A B C D E F G
    });

    it('should generate correct pentatonic scale', () => {
      const cPentatonic = MusicTheory.getScalePitches('C', 'pentatonic_major', 4, 1);
      expect(cPentatonic).toEqual([60, 62, 64, 67, 69]); // C D E G A
    });

    it('should check if pitch is in scale', () => {
      expect(MusicTheory.isInScale(60, 'C', 'major')).toBe(true); // C in C major
      expect(MusicTheory.isInScale(61, 'C', 'major')).toBe(false); // C# not in C major
      expect(MusicTheory.isInScale(63, 'C', 'major')).toBe(false); // D# not in C major
      expect(MusicTheory.isInScale(64, 'C', 'major')).toBe(true); // E in C major
    });
  });

  describe('Chord Generation', () => {
    it('should generate chord tones for scale degrees', () => {
      // I chord in C major (C-E-G)
      const tonic = MusicTheory.getChordTones(1, 'C', 'major', 4);
      expect(tonic).toEqual([60, 64, 67]);

      // V chord in C major (G-B-D)
      const dominant = MusicTheory.getChordTones(5, 'C', 'major', 4);
      expect(dominant).toEqual([67, 71, 74]); // G-B-D (D is in next octave)
    });
  });

  describe('Quantization', () => {
    it('should quantize to grid correctly', () => {
      expect(MusicTheory.quantizeToGrid(0.12, '1/16')).toBeCloseTo(0.0, 5); // 0.12 rounds to 0
      expect(MusicTheory.quantizeToGrid(0.13, '1/16')).toBeCloseTo(0.25, 5); // 0.13 rounds to 0.25
      expect(MusicTheory.quantizeToGrid(0.4, '1/8')).toBeCloseTo(0.5, 5);
      expect(MusicTheory.quantizeToGrid(0.9, '1/4')).toBeCloseTo(1.0, 5);
      expect(MusicTheory.quantizeToGrid(1.1, '1/4')).toBeCloseTo(1.0, 5);
    });

    it('should handle triplet quantization', () => {
      expect(MusicTheory.quantizeToGrid(0.3, '1/8T')).toBeCloseTo(1/3, 5);
      expect(MusicTheory.quantizeToGrid(0.7, '1/8T')).toBeCloseTo(2/3, 5);
    });
  });

  describe('Swing', () => {
    it('should not modify timing when swing is 0', () => {
      expect(MusicTheory.applySwing(0.5, 0)).toBe(0.5);
      expect(MusicTheory.applySwing(1.0, 0)).toBe(1.0);
    });

    it('should delay off-beats when swing is applied', () => {
      const swung = MusicTheory.applySwing(1.0, 50, '1/8');
      expect(swung).toBeGreaterThan(1.0);
    });
  });

  describe('Humanization', () => {
    it('should add timing variation', () => {
      const original = 1.0;
      const humanized = MusicTheory.humanizeTiming(original, 50);
      expect(Math.abs(humanized - original)).toBeLessThanOrEqual(0.025);
    });

    it('should add velocity variation', () => {
      const original = 80;
      const humanized = MusicTheory.humanizeVelocity(original, 50);
      expect(humanized).toBeGreaterThanOrEqual(70);
      expect(humanized).toBeLessThanOrEqual(90);
    });

    it('should respect velocity bounds', () => {
      const low = MusicTheory.humanizeVelocity(10, 100);
      expect(low).toBeGreaterThanOrEqual(1);
      
      const high = MusicTheory.humanizeVelocity(120, 100);
      expect(high).toBeLessThanOrEqual(127);
    });
  });

  describe('Register Suggestions', () => {
    it('should suggest appropriate registers for roles', () => {
      const bassRange = MusicTheory.getSuggestedRegister('bass');
      expect(bassRange[0]).toBeLessThan(40); // Low range
      expect(bassRange[1]).toBeLessThan(60);

      const leadRange = MusicTheory.getSuggestedRegister('lead');
      expect(leadRange[0]).toBeGreaterThanOrEqual(60); // Higher range
    });

    it('should suggest appropriate density for roles', () => {
      expect(MusicTheory.getSuggestedDensity('pad')).toBe(1); // Sparse
      expect(MusicTheory.getSuggestedDensity('arpeggio')).toBe(5); // Busy
      expect(MusicTheory.getSuggestedDensity('bass')).toBe(2); // Moderate-sparse
    });
  });

  describe('Pitch Operations', () => {
    it('should clamp pitches to valid MIDI range', () => {
      expect(MusicTheory.clampPitch(-10)).toBe(0);
      expect(MusicTheory.clampPitch(140)).toBe(127);
      expect(MusicTheory.clampPitch(60)).toBe(60);
    });

    it('should transpose correctly', () => {
      expect(MusicTheory.transpose(60, 12)).toBe(72); // Up an octave
      expect(MusicTheory.transpose(60, -12)).toBe(48); // Down an octave
      expect(MusicTheory.transpose(120, 20)).toBe(127); // Clamped at max
    });

    it('should calculate intervals', () => {
      expect(MusicTheory.getInterval(60, 67)).toBe(7); // Perfect fifth
      expect(MusicTheory.getInterval(60, 64)).toBe(4); // Major third
      expect(MusicTheory.getInterval(64, 60)).toBe(4); // Works both ways
    });

    it('should identify consonant intervals', () => {
      expect(MusicTheory.isConsonant(0)).toBe(true); // Unison
      expect(MusicTheory.isConsonant(7)).toBe(true); // Perfect fifth
      expect(MusicTheory.isConsonant(4)).toBe(true); // Major third
      expect(MusicTheory.isConsonant(1)).toBe(false); // Minor second (dissonant)
      expect(MusicTheory.isConsonant(6)).toBe(false); // Tritone (dissonant)
    });
  });

  describe('Voice Leading', () => {
    it('should find nearest pitch in chord', () => {
      const chord = [60, 64, 67]; // C major
      expect(MusicTheory.voiceLead(62, chord)).toBe(60); // D → C
      expect(MusicTheory.voiceLead(65, chord)).toBe(64); // F → E
      expect(MusicTheory.voiceLead(66, chord)).toBe(67); // F# → G
    });

    it('should handle empty chord', () => {
      expect(MusicTheory.voiceLead(60, [])).toBe(60);
    });
  });
});