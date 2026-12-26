/**
 * Tests for MIDI Post-Processing
 */

import { MidiProcessor } from '../post-processing/midi-processor';
import { ClipSpec, Note } from '../schemas/clip-spec.schema';

describe('MidiProcessor', () => {
  const createTestSpec = (): ClipSpec => ({
    meta: {
      role: 'bass',
      key: 'C',
      mode: 'major',
      bars: 2,
      time_signature: 'from_project',
      swing: 0
    },
    constraints: {
      register: [36, 60],
      density: 3,
      allow_nondiatonic: false,
      quantize_grid: '1/16',
      humanize: 0
    },
    notes: [
      { start_qn: 0.1, dur_qn: 0.4, pitch: 48, vel: 80, chan: 0 },
      { start_qn: 0.6, dur_qn: 0.3, pitch: 52, vel: 85, chan: 0 },
      { start_qn: 1.1, dur_qn: 0.9, pitch: 55, vel: 90, chan: 0 },
      { start_qn: 2.0, dur_qn: 1.0, pitch: 48, vel: 75, chan: 0 }
    ]
  });

  describe('Quantization', () => {
    it('should quantize notes to grid', () => {
      const spec = createTestSpec();
      const quantized = MidiProcessor.quantizeNotes(spec, '1/16');
      
      expect(quantized.notes[0].start_qn).toBe(0); // 0.1 → 0
      expect(quantized.notes[1].start_qn).toBe(0.5); // 0.6 → 0.5
      expect(quantized.notes[2].start_qn).toBe(1); // 1.1 → 1
      expect(quantized.notes[3].start_qn).toBe(2); // 2.0 → 2
    });

    it('should quantize durations', () => {
      const spec = createTestSpec();
      const quantized = MidiProcessor.quantizeNotes(spec, '1/8');
      
      // Note: Minimum duration is enforced to grid size
      expect(quantized.notes[0].dur_qn).toBe(0.5); // 0.4 → 0.5
      expect(quantized.notes[1].dur_qn).toBe(0.5); // 0.3 → 0.5 (minimum grid size)
      expect(quantized.notes[2].dur_qn).toBe(1.0); // 0.9 → 1.0
      expect(quantized.notes[3].dur_qn).toBe(1.0); // 1.0 → 1.0
    });
  });

  describe('Register Clamping', () => {
    it('should clamp notes to specified register', () => {
      const spec = createTestSpec();
      spec.notes.push({ start_qn: 3, dur_qn: 0.5, pitch: 72, vel: 80, chan: 0 }); // Too high
      spec.notes.push({ start_qn: 3.5, dur_qn: 0.5, pitch: 24, vel: 80, chan: 0 }); // Too low
      
      const clamped = MidiProcessor.clampToRegister(spec, 36, 60);
      
      expect(clamped.notes[4].pitch).toBe(60); // Clamped to max
      expect(clamped.notes[5].pitch).toBe(36); // Clamped to min
      expect(clamped.notes[0].pitch).toBe(48); // Unchanged (in range)
    });
  });

  describe('Scale Enforcement', () => {
    it('should snap non-diatonic notes to scale', () => {
      const spec = createTestSpec();
      spec.notes = [
        { start_qn: 0, dur_qn: 1, pitch: 60, vel: 80, chan: 0 }, // C - in scale
        { start_qn: 1, dur_qn: 1, pitch: 61, vel: 80, chan: 0 }, // C# - not in C major
        { start_qn: 2, dur_qn: 1, pitch: 63, vel: 80, chan: 0 }, // D# - not in C major
      ];
      
      const enforced = MidiProcessor.enforceScale(spec);
      
      expect(enforced.notes[0].pitch).toBe(60); // C stays
      expect(enforced.notes[1].pitch).toBe(60); // C# → C (nearest)
      expect(enforced.notes[2].pitch).toBe(62); // D# → D (nearest in scale)
    });

    it('should not modify notes when allow_nondiatonic is true', () => {
      const spec = createTestSpec();
      spec.constraints.allow_nondiatonic = true;
      spec.notes = [
        { start_qn: 0, dur_qn: 1, pitch: 61, vel: 80, chan: 0 } // C#
      ];
      
      const enforced = MidiProcessor.enforceScale(spec);
      expect(enforced.notes[0].pitch).toBe(61); // Unchanged
    });
  });

  describe('Overlap Removal', () => {
    it('should shorten overlapping notes of the same pitch on the same channel', () => {
      const spec = createTestSpec();
      spec.notes = [
        { start_qn: 0, dur_qn: 1.5, pitch: 60, vel: 80, chan: 0 }, // Overlaps with next same pitch
        { start_qn: 1, dur_qn: 1, pitch: 60, vel: 80, chan: 0 }
      ];

      const cleaned = MidiProcessor.removeOverlaps(spec);

      expect(cleaned.notes[0].dur_qn).toBe(1); // Shortened to not overlap
      expect(cleaned.notes[1].dur_qn).toBe(1); // Unchanged
    });

    it('should preserve polyphonic chords on the same channel (SAS-041)', () => {
      const spec = createTestSpec();
      // Simultaneous Cmaj7 chord on channel 0
      spec.notes = [
        { start_qn: 0, dur_qn: 2, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 0, dur_qn: 2, pitch: 64, vel: 80, chan: 0 },
        { start_qn: 0, dur_qn: 2, pitch: 67, vel: 80, chan: 0 },
        { start_qn: 0, dur_qn: 2, pitch: 71, vel: 80, chan: 0 },
      ];

      const cleaned = MidiProcessor.removeOverlaps(spec);

      expect(cleaned.notes.every((n) => n.dur_qn === 2)).toBe(true);
    });

    it('should handle overlaps independently per (channel, pitch)', () => {
      const spec = createTestSpec();
      spec.notes = [
        { start_qn: 0, dur_qn: 2, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 1, dur_qn: 1, pitch: 64, vel: 80, chan: 0 }, // Different pitch - preserved
        { start_qn: 0.5, dur_qn: 2, pitch: 60, vel: 80, chan: 1 } // Different channel - preserved
      ];

      const cleaned = MidiProcessor.removeOverlaps(spec);

      expect(cleaned.notes.find(n => n.chan === 0 && n.pitch === 60)!.dur_qn).toBe(2);
      expect(cleaned.notes.find(n => n.chan === 0 && n.pitch === 64)!.dur_qn).toBe(1);
      expect(cleaned.notes.find(n => n.chan === 1)!.dur_qn).toBe(2);
    });
  });

  describe('Humanization', () => {
    it('should add small timing variations', () => {
      const spec = createTestSpec();
      const original = spec.notes[0].start_qn;
      const humanized = MidiProcessor.humanize(spec, 20);
      
      // Check that timing changed but not too much
      expect(humanized.notes[0].start_qn).not.toBe(original);
      expect(Math.abs(humanized.notes[0].start_qn - original)).toBeLessThan(0.02);
    });

    it('should vary velocities', () => {
      const spec = createTestSpec();
      spec.notes = Array(10).fill(null).map((_, i) => ({
        start_qn: i * 0.5,
        dur_qn: 0.25,
        pitch: 60,
        vel: 80,
        chan: 0
      }));
      
      const humanized = MidiProcessor.humanize(spec, 30);
      const velocities = humanized.notes.map(n => n.vel);
      
      // Check that velocities vary
      const uniqueVelocities = new Set(velocities);
      expect(uniqueVelocities.size).toBeGreaterThan(1);
      
      // But stay in reasonable range
      velocities.forEach(v => {
        expect(v).toBeGreaterThanOrEqual(70);
        expect(v).toBeLessThanOrEqual(90);
      });
    });
  });

  describe('Validation', () => {
    it('should detect empty clips', () => {
      const spec = createTestSpec();
      spec.notes = [];
      
      const validation = MidiProcessor.validate(spec);
      expect(validation.valid).toBe(false);
      expect(validation.issues).toContain('No notes in clip');
    });

    it('should detect invalid pitches', () => {
      const spec = createTestSpec();
      spec.notes = [
        { start_qn: 0, dur_qn: 1, pitch: -1, vel: 80, chan: 0 },
        { start_qn: 1, dur_qn: 1, pitch: 128, vel: 80, chan: 0 }
      ];
      
      const validation = MidiProcessor.validate(spec);
      expect(validation.valid).toBe(false);
      expect(validation.issues).toContain('Invalid pitch: -1');
      expect(validation.issues).toContain('Invalid pitch: 128');
    });

    it('should detect notes outside register', () => {
      const spec = createTestSpec();
      spec.constraints.register = [48, 60];
      spec.notes = [
        { start_qn: 0, dur_qn: 1, pitch: 72, vel: 80, chan: 0 }
      ];
      
      const validation = MidiProcessor.validate(spec);
      expect(validation.valid).toBe(false);
      expect(validation.issues.some(i => i.includes('outside register'))).toBe(true);
    });

    it('should detect excessive density', () => {
      const spec = createTestSpec();
      spec.meta.bars = 1;
      spec.notes = Array(100).fill(null).map((_, i) => ({
        start_qn: i * 0.04,
        dur_qn: 0.03,
        pitch: 60,
        vel: 80,
        chan: 0
      }));
      
      const validation = MidiProcessor.validate(spec);
      expect(validation.valid).toBe(false);
      expect(validation.issues.some(i => i.includes('high note density'))).toBe(true);
    });
  });

  describe('Utility Functions', () => {
    it('should sort notes by start time', () => {
      const spec = createTestSpec();
      spec.notes = [
        { start_qn: 2, dur_qn: 1, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 0, dur_qn: 1, pitch: 64, vel: 80, chan: 0 },
        { start_qn: 1, dur_qn: 1, pitch: 67, vel: 80, chan: 0 }
      ];
      
      const sorted = MidiProcessor.sortNotes(spec);
      expect(sorted.notes[0].start_qn).toBe(0);
      expect(sorted.notes[1].start_qn).toBe(1);
      expect(sorted.notes[2].start_qn).toBe(2);
    });

    it('should shift notes by offset', () => {
      const spec = createTestSpec();
      const shifted = MidiProcessor.shiftNotes(spec, 4);
      
      expect(shifted.notes[0].start_qn).toBe(4.1);
      expect(shifted.notes[1].start_qn).toBe(4.6);
      expect(shifted.notes[2].start_qn).toBe(5.1);
    });

    it('should transpose notes', () => {
      const spec = createTestSpec();
      const transposed = MidiProcessor.transpose(spec, 12); // Up an octave
      
      expect(transposed.notes[0].pitch).toBe(60); // 48 + 12
      expect(transposed.notes[1].pitch).toBe(64); // 52 + 12
      expect(transposed.notes[2].pitch).toBe(67); // 55 + 12
    });
  });

  describe('Full Processing Pipeline', () => {
    it('should apply all processing options', () => {
      const spec = createTestSpec();
      spec.notes = [
        { start_qn: 0.13, dur_qn: 0.37, pitch: 61, vel: 80, chan: 0 }, // Off grid, not in scale
        { start_qn: 0.87, dur_qn: 0.92, pitch: 60, vel: 80, chan: 0 }, // Overlaps with next same-pitch note (72 clamps to 60)
        { start_qn: 1.63, dur_qn: 0.48, pitch: 72, vel: 80, chan: 0 } // Out of register (clamps to 60)
      ];

      const processed = MidiProcessor.processClipSpec(spec, {
        quantize: true,
        quantizeGrid: '1/16',
        enforceScale: true,
        clampRegister: true,
        removeOverlaps: true,
        humanize: 10
      });

      // Check quantization
      expect(processed.notes[0].start_qn).toBeCloseTo(0.25, 2);

      // Check scale enforcement (C# → C or D)
      expect([60, 62]).toContain(processed.notes[0].pitch);

      // Check register clamping
      expect(processed.notes[2].pitch).toBe(60);

      // Check overlap removal - note may be humanized slightly
      const note1End = processed.notes[1].start_qn + processed.notes[1].dur_qn;
      const note2Start = processed.notes[2].start_qn;
      // Allow small overlap due to humanization
      expect(note1End).toBeLessThanOrEqual(note2Start + 0.02);
    });
  });

  describe('detectBestGrid', () => {
    it('should return default grid for straight 16th-note content', () => {
      const notes: Note[] = [
        { start_qn: 0, dur_qn: 0.25, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 0.25, dur_qn: 0.25, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 0.5, dur_qn: 0.25, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 0.75, dur_qn: 0.25, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 1.0, dur_qn: 0.25, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 1.25, dur_qn: 0.25, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 1.5, dur_qn: 0.25, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 1.75, dur_qn: 0.25, pitch: 60, vel: 80, chan: 0 },
      ];
      expect(MidiProcessor.detectBestGrid(notes, '1/16')).toBe('1/16');
    });

    it('should return default grid for straight 8th-note content', () => {
      const notes: Note[] = [
        { start_qn: 0, dur_qn: 0.5, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 0.5, dur_qn: 0.5, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 1.0, dur_qn: 0.5, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 1.5, dur_qn: 0.5, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 2.0, dur_qn: 0.5, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 2.5, dur_qn: 0.5, pitch: 60, vel: 80, chan: 0 },
      ];
      expect(MidiProcessor.detectBestGrid(notes, '1/16')).toBe('1/16');
    });

    it('should detect triplet 8th content and return 1/8T', () => {
      const t = 1 / 3;
      const notes: Note[] = [
        { start_qn: 0, dur_qn: t, pitch: 60, vel: 80, chan: 0 },
        { start_qn: t, dur_qn: t, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 2 * t, dur_qn: t, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 1.0, dur_qn: t, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 1.0 + t, dur_qn: t, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 1.0 + 2 * t, dur_qn: t, pitch: 60, vel: 80, chan: 0 },
      ];
      expect(MidiProcessor.detectBestGrid(notes, '1/16')).toBe('1/8T');
    });

    it('should detect triplet 16th content and return 1/16T', () => {
      const t = 1 / 6;
      const notes: Note[] = [
        { start_qn: 0, dur_qn: t, pitch: 60, vel: 80, chan: 0 },
        { start_qn: t, dur_qn: t, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 2 * t, dur_qn: t, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 3 * t, dur_qn: t, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 4 * t, dur_qn: t, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 5 * t, dur_qn: t, pitch: 60, vel: 80, chan: 0 },
      ];
      expect(MidiProcessor.detectBestGrid(notes, '1/16')).toBe('1/16T');
    });

    it('should return default grid for mixed content with majority straight', () => {
      const notes: Note[] = [
        // 6 straight notes
        { start_qn: 0, dur_qn: 0.25, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 0.25, dur_qn: 0.25, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 0.5, dur_qn: 0.25, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 0.75, dur_qn: 0.25, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 1.0, dur_qn: 0.25, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 1.25, dur_qn: 0.25, pitch: 60, vel: 80, chan: 0 },
        // 2 triplet notes
        { start_qn: 1.333, dur_qn: 0.333, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 1.667, dur_qn: 0.333, pitch: 60, vel: 80, chan: 0 },
      ];
      expect(MidiProcessor.detectBestGrid(notes, '1/16')).toBe('1/16');
    });

    it('should detect triplet grid for mixed content with majority triplet', () => {
      const t = 1 / 3;
      const notes: Note[] = [
        // 6 triplet notes
        { start_qn: 0, dur_qn: t, pitch: 60, vel: 80, chan: 0 },
        { start_qn: t, dur_qn: t, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 2 * t, dur_qn: t, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 1.0, dur_qn: t, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 1.0 + t, dur_qn: t, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 1.0 + 2 * t, dur_qn: t, pitch: 60, vel: 80, chan: 0 },
        // 1 straight note
        { start_qn: 2.0, dur_qn: 0.25, pitch: 60, vel: 80, chan: 0 },
      ];
      expect(MidiProcessor.detectBestGrid(notes, '1/16')).toBe('1/8T');
    });

    it('should return default grid for empty notes array', () => {
      expect(MidiProcessor.detectBestGrid([], '1/16')).toBe('1/16');
    });

    it('should return default grid for single note', () => {
      const notes: Note[] = [
        { start_qn: 0.333, dur_qn: 0.333, pitch: 60, vel: 80, chan: 0 },
      ];
      expect(MidiProcessor.detectBestGrid(notes, '1/16')).toBe('1/16');
    });

    it('should return default straight grid for dotted rhythms', () => {
      // Dotted rhythms (0, 0.75, 1.5, 2.25, 3.0) align with straight grid
      const notes: Note[] = [
        { start_qn: 0, dur_qn: 0.75, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 0.75, dur_qn: 0.75, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 1.5, dur_qn: 0.75, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 2.25, dur_qn: 0.75, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 3.0, dur_qn: 0.75, pitch: 60, vel: 80, chan: 0 },
      ];
      expect(MidiProcessor.detectBestGrid(notes, '1/16')).toBe('1/16');
    });
  });

  describe('Quantization with Triplet Grids', () => {
    it('should quantize to 1/8T grid', () => {
      const spec = createTestSpec();
      spec.notes = [
        { start_qn: 0.3, dur_qn: 0.3, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 0.7, dur_qn: 0.3, pitch: 60, vel: 80, chan: 0 },
      ];
      const quantized = MidiProcessor.quantizeNotes(spec, '1/8T');
      // 0.3 -> nearest 1/3 grid = 0.333
      expect(quantized.notes[0].start_qn).toBeCloseTo(1 / 3, 4);
      // 0.7 -> nearest 1/3 grid = 0.667
      expect(quantized.notes[1].start_qn).toBeCloseTo(2 / 3, 4);
    });

    it('should quantize to 1/16T grid', () => {
      const spec = createTestSpec();
      spec.notes = [
        { start_qn: 0.15, dur_qn: 0.15, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 0.35, dur_qn: 0.15, pitch: 60, vel: 80, chan: 0 },
      ];
      const quantized = MidiProcessor.quantizeNotes(spec, '1/16T');
      // 0.15 -> nearest 1/6 grid = 0.167
      expect(quantized.notes[0].start_qn).toBeCloseTo(1 / 6, 4);
      // 0.35 -> nearest 1/6 grid = 0.333
      expect(quantized.notes[1].start_qn).toBeCloseTo(2 / 6, 4);
    });

    it('should quantize to 1/4T grid', () => {
      const spec = createTestSpec();
      spec.notes = [
        { start_qn: 0.6, dur_qn: 0.5, pitch: 60, vel: 80, chan: 0 },
      ];
      const quantized = MidiProcessor.quantizeNotes(spec, '1/4T');
      // 0.6 -> nearest 2/3 grid = 0.667
      expect(quantized.notes[0].start_qn).toBeCloseTo(2 / 3, 4);
    });

    it('should quantize to 1/32T grid', () => {
      const spec = createTestSpec();
      spec.notes = [
        { start_qn: 0.08, dur_qn: 0.08, pitch: 60, vel: 80, chan: 0 },
      ];
      const quantized = MidiProcessor.quantizeNotes(spec, '1/32T');
      // 0.08 -> nearest 1/12 grid = 0.083
      expect(quantized.notes[0].start_qn).toBeCloseTo(1 / 12, 4);
    });

    it('should quantize duration on 1/8T grid', () => {
      const spec = createTestSpec();
      spec.notes = [
        { start_qn: 0, dur_qn: 0.3, pitch: 60, vel: 80, chan: 0 },
      ];
      const quantized = MidiProcessor.quantizeNotes(spec, '1/8T');
      // dur_qn 0.3 -> nearest 1/3 grid = 0.333
      expect(quantized.notes[0].dur_qn).toBeCloseTo(1 / 3, 4);
    });

    it('should enforce minimum duration on triplet grid', () => {
      const spec = createTestSpec();
      spec.notes = [
        { start_qn: 0, dur_qn: 0.01, pitch: 60, vel: 80, chan: 0 },
      ];
      const quantized = MidiProcessor.quantizeNotes(spec, '1/8T');
      // dur_qn 0.01 rounds to 0 on 1/3 grid, so min duration (1/3) should be enforced
      expect(quantized.notes[0].dur_qn).toBeCloseTo(1 / 3, 4);
    });
  });

  describe('Quantization with Straight Grids (Regression)', () => {
    it('should preserve 1/16 grid behavior', () => {
      const spec = createTestSpec();
      spec.notes = [
        { start_qn: 0.1, dur_qn: 0.25, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 0.6, dur_qn: 0.25, pitch: 60, vel: 80, chan: 0 },
      ];
      const quantized = MidiProcessor.quantizeNotes(spec, '1/16');
      expect(quantized.notes[0].start_qn).toBe(0);     // 0.1 -> 0
      expect(quantized.notes[1].start_qn).toBe(0.5);    // 0.6 -> 0.5
    });

    it('should preserve 1/8 grid behavior', () => {
      const spec = createTestSpec();
      spec.notes = [
        { start_qn: 0.3, dur_qn: 0.5, pitch: 60, vel: 80, chan: 0 },
        { start_qn: 0.8, dur_qn: 0.5, pitch: 60, vel: 80, chan: 0 },
      ];
      const quantized = MidiProcessor.quantizeNotes(spec, '1/8');
      expect(quantized.notes[0].start_qn).toBe(0.5);    // 0.3 -> 0.5
      expect(quantized.notes[1].start_qn).toBe(1.0);    // 0.8 -> 1.0
    });

    it('should preserve 1/32 grid behavior', () => {
      const spec = createTestSpec();
      spec.notes = [
        { start_qn: 0.13, dur_qn: 0.125, pitch: 60, vel: 80, chan: 0 },
      ];
      const quantized = MidiProcessor.quantizeNotes(spec, '1/32');
      expect(quantized.notes[0].start_qn).toBe(0.125);
    });

    it('should fall back to 0.25 for unknown grid string', () => {
      const spec = createTestSpec();
      spec.notes = [
        { start_qn: 0.1, dur_qn: 0.1, pitch: 60, vel: 80, chan: 0 },
      ];
      const quantized = MidiProcessor.quantizeNotes(spec, 'invalid-grid');
      // Falls back to 0.25 (1/16 equivalent) for min duration
      expect(quantized.notes[0].dur_qn).toBe(0.25);
    });
  });

  describe('processClipSpec integration with smart grid detection', () => {
    it('should use 1/16 grid for straight content when quantize=true', () => {
      const spec = createTestSpec();
      spec.notes = [
        { start_qn: 0.02, dur_qn: 0.25, pitch: 48, vel: 80, chan: 0 },
        { start_qn: 0.26, dur_qn: 0.25, pitch: 48, vel: 80, chan: 0 },
        { start_qn: 0.52, dur_qn: 0.25, pitch: 48, vel: 80, chan: 0 },
        { start_qn: 0.76, dur_qn: 0.25, pitch: 48, vel: 80, chan: 0 },
        { start_qn: 1.01, dur_qn: 0.25, pitch: 48, vel: 80, chan: 0 },
        { start_qn: 1.24, dur_qn: 0.25, pitch: 48, vel: 80, chan: 0 },
      ];
      const processed = MidiProcessor.processClipSpec(spec, {
        quantize: true,
        quantizeGrid: '1/16',
      });
      // Notes should snap to 1/16 grid (multiples of 0.25)
      expect(processed.notes[0].start_qn).toBe(0);
      expect(processed.notes[1].start_qn).toBe(0.25);
      expect(processed.notes[2].start_qn).toBe(0.5);
      expect(processed.notes[3].start_qn).toBe(0.75);
      expect(processed.notes[4].start_qn).toBe(1.0);
      expect(processed.notes[5].start_qn).toBe(1.25);
    });

    it('should auto-detect triplet grid for triplet content when quantize=true', () => {
      const spec = createTestSpec();
      const t = 1 / 3;
      spec.notes = [
        { start_qn: 0, dur_qn: t, pitch: 48, vel: 80, chan: 0 },
        { start_qn: t + 0.01, dur_qn: t, pitch: 48, vel: 80, chan: 0 },    // slightly off
        { start_qn: 2 * t - 0.01, dur_qn: t, pitch: 48, vel: 80, chan: 0 }, // slightly off
        { start_qn: 1.0, dur_qn: t, pitch: 48, vel: 80, chan: 0 },
        { start_qn: 1.0 + t, dur_qn: t, pitch: 48, vel: 80, chan: 0 },
        { start_qn: 1.0 + 2 * t, dur_qn: t, pitch: 48, vel: 80, chan: 0 },
      ];
      const processed = MidiProcessor.processClipSpec(spec, {
        quantize: true,
        quantizeGrid: '1/16',
      });
      // Should auto-detect triplet grid and preserve triplet timing
      expect(processed.notes[0].start_qn).toBeCloseTo(0, 4);
      expect(processed.notes[1].start_qn).toBeCloseTo(t, 4);
      expect(processed.notes[2].start_qn).toBeCloseTo(2 * t, 4);
    });

    it('should not quantize or detect grid when quantize=false', () => {
      const spec = createTestSpec();
      spec.notes = [
        { start_qn: 0.123, dur_qn: 0.456, pitch: 48, vel: 80, chan: 0 },
      ];
      const processed = MidiProcessor.processClipSpec(spec, {
        quantize: false,
      });
      // Timing should be untouched
      expect(processed.notes[0].start_qn).toBe(0.123);
      expect(processed.notes[0].dur_qn).toBe(0.456);
    });
  });

  describe('Quantization Strength', () => {
    it('should fully snap at strength=100 (backward compat)', () => {
      const spec = createTestSpec();
      spec.notes = [
        { start_qn: 0.1, dur_qn: 0.4, pitch: 60, vel: 80, chan: 0 },
      ];
      const quantized = MidiProcessor.quantizeNotes(spec, '1/16', 100);
      // 0.1 should snap fully to 0
      expect(quantized.notes[0].start_qn).toBe(0);
    });

    it('should not move notes at strength=0', () => {
      const spec = createTestSpec();
      spec.notes = [
        { start_qn: 0.1, dur_qn: 0.4, pitch: 60, vel: 80, chan: 0 },
      ];
      const quantized = MidiProcessor.quantizeNotes(spec, '1/16', 0);
      // Position should remain unchanged
      expect(quantized.notes[0].start_qn).toBe(0.1);
    });

    it('should move halfway to grid at strength=50', () => {
      const spec = createTestSpec();
      spec.notes = [
        { start_qn: 0.1, dur_qn: 0.4, pitch: 60, vel: 80, chan: 0 },
      ];
      const quantized = MidiProcessor.quantizeNotes(spec, '1/16', 50);
      // Grid position is 0. Halfway from 0.1 to 0 = 0.05
      expect(quantized.notes[0].start_qn).toBeCloseTo(0.05, 10);
    });

    it('should move 75% to grid at strength=75 (DAW default)', () => {
      const spec = createTestSpec();
      spec.notes = [
        { start_qn: 0.1, dur_qn: 0.4, pitch: 60, vel: 80, chan: 0 },
      ];
      const quantized = MidiProcessor.quantizeNotes(spec, '1/16', 75);
      // Grid position is 0. 75% from 0.1 toward 0 = 0.1 + (0 - 0.1) * 0.75 = 0.025
      expect(quantized.notes[0].start_qn).toBeCloseTo(0.025, 10);
    });

    it('should clamp strength > 100 to 100', () => {
      const spec = createTestSpec();
      spec.notes = [
        { start_qn: 0.1, dur_qn: 0.4, pitch: 60, vel: 80, chan: 0 },
      ];
      const quantized = MidiProcessor.quantizeNotes(spec, '1/16', 150);
      // Should behave same as 100 — full snap to 0
      expect(quantized.notes[0].start_qn).toBe(0);
    });

    it('should clamp strength < 0 to 0', () => {
      const spec = createTestSpec();
      spec.notes = [
        { start_qn: 0.1, dur_qn: 0.4, pitch: 60, vel: 80, chan: 0 },
      ];
      const quantized = MidiProcessor.quantizeNotes(spec, '1/16', -50);
      // Should behave same as 0 — no movement
      expect(quantized.notes[0].start_qn).toBe(0.1);
    });

    it('should enforce min duration even with partial quantization', () => {
      const spec = createTestSpec();
      spec.notes = [
        { start_qn: 0, dur_qn: 0.05, pitch: 60, vel: 80, chan: 0 },
      ];
      // On 1/16 grid (0.25), dur 0.05 quantizes to 0 but min is 0.25
      // At strength=50: dur would be 0.05 + (0 - 0.05)*0.5 = 0.025, but min 0.25 enforced
      const quantized = MidiProcessor.quantizeNotes(spec, '1/16', 50);
      expect(quantized.notes[0].dur_qn).toBe(0.25);
    });

    it('should pass quantizeStrength through processClipSpec', () => {
      const spec = createTestSpec();
      spec.notes = [
        { start_qn: 0.1, dur_qn: 0.4, pitch: 48, vel: 80, chan: 0 },
      ];
      const processed = MidiProcessor.processClipSpec(spec, {
        quantize: true,
        quantizeGrid: '1/16',
        quantizeStrength: 50,
      });
      // At strength=50: 0.1 moves halfway to 0 → 0.05
      expect(processed.notes[0].start_qn).toBeCloseTo(0.05, 10);
    });

    it('should default to strength=100 when quantizeStrength is omitted', () => {
      const spec = createTestSpec();
      spec.notes = [
        { start_qn: 0.1, dur_qn: 0.4, pitch: 48, vel: 80, chan: 0 },
      ];
      const processed = MidiProcessor.processClipSpec(spec, {
        quantize: true,
        quantizeGrid: '1/16',
        // quantizeStrength omitted — should default to 100
      });
      // Full snap: 0.1 → 0
      expect(processed.notes[0].start_qn).toBe(0);
    });

    it('should also apply partial quantization to duration', () => {
      const spec = createTestSpec();
      spec.notes = [
        { start_qn: 0, dur_qn: 0.4, pitch: 60, vel: 80, chan: 0 },
      ];
      const quantized = MidiProcessor.quantizeNotes(spec, '1/16', 50);
      // dur 0.4 grid-quantizes to 0.5. At strength=50: 0.4 + (0.5 - 0.4)*0.5 = 0.45
      expect(quantized.notes[0].dur_qn).toBeCloseTo(0.45, 10);
    });
  });
});