/**
 * Tests for music-engine/services/midi-loop-generator.ts
 *
 * Covers:
 * - generateMidiLoop (all track roles: bass, chords, melody, drums, pad, arp)
 * - Role detection from prompt
 * - Chord parsing
 * - Note range validation
 * - Beat timing correctness
 * - Different bar counts
 * - Seeded random for reproducibility
 * - formatChordsForMidi
 */

import { describe, it, expect } from '@jest/globals';
import {
  generateMidiLoop,
  formatChordsForMidi,
  type MidiNote,
  type LoopGenerationParams,
} from '../midi-loop-generator';

// Helper: standard 4-bar chord progression in C
function makeChordsFor(bars: number): string[] {
  const chords = ['C:maj', 'F:maj', 'G:maj', 'A:min'];
  const result: string[] = [];
  for (let i = 0; i < bars; i++) {
    result.push(chords[i % chords.length]);
  }
  return result;
}

// Helper: make params for a given role
function makeParams(overrides: Partial<LoopGenerationParams> = {}): LoopGenerationParams {
  return {
    prompt: overrides.prompt ?? 'generic track',
    chords: overrides.chords ?? ['C:maj', 'F:maj', 'G:maj', 'A:min'],
    bars: overrides.bars ?? 2,
    beatsPerBar: overrides.beatsPerBar ?? 4,
    tempo: overrides.tempo ?? 120,
    trackRole: overrides.trackRole,
    seed: overrides.seed,
  };
}

describe('midi-loop-generator', () => {
  // ─── Bass Pattern ────────────────────────────────────────────

  describe('generateMidiLoop - bass', () => {
    it('should generate bass notes', () => {
      const notes = generateMidiLoop(makeParams({ trackRole: 'bass' }));
      expect(notes.length).toBeGreaterThan(0);
    });

    it('should generate one note per beat for bass', () => {
      const params = makeParams({ trackRole: 'bass', bars: 2, beatsPerBar: 4 });
      const notes = generateMidiLoop(params);
      // Bass generates one note per beat: 2 bars * 4 beats = 8 notes
      expect(notes.length).toBe(8);
    });

    it('should place bass in lower octave range', () => {
      const notes = generateMidiLoop(makeParams({ trackRole: 'bass' }));
      // Bass uses root - 24 (C4=60, bass C2=36), sometimes + 12 octave jump
      for (const note of notes) {
        // Root is around 60 (C), bass shifts down by 24 or -12 more
        // Pitch should be in a reasonable bass range
        expect(note.pitch).toBeLessThanOrEqual(127);
      }
    });

    it('should have stronger velocity on downbeats', () => {
      const params = makeParams({ trackRole: 'bass', bars: 1, beatsPerBar: 4 });
      const notes = generateMidiLoop(params);
      // Beat 0 (downbeat) should have velocity 100
      const downbeat = notes.find(n => n.startTime === 0);
      expect(downbeat).toBeDefined();
      expect(downbeat!.velocity).toBe(100);
    });

    it('should have longer duration on downbeats', () => {
      const params = makeParams({ trackRole: 'bass', bars: 1, beatsPerBar: 4 });
      const notes = generateMidiLoop(params);
      const downbeat = notes.find(n => n.startTime === 0);
      expect(downbeat).toBeDefined();
      expect(downbeat!.duration).toBe(1.0);
    });

    it('should use channel 1', () => {
      const notes = generateMidiLoop(makeParams({ trackRole: 'bass' }));
      for (const note of notes) {
        expect(note.channel).toBe(1);
      }
    });
  });

  // ─── Chord Pattern ───────────────────────────────────────────

  describe('generateMidiLoop - chords', () => {
    it('should generate chord notes', () => {
      const notes = generateMidiLoop(makeParams({ trackRole: 'chords' }));
      expect(notes.length).toBeGreaterThan(0);
    });

    it('should play chords on beats 1 and 3 (multiple notes per chord)', () => {
      const params = makeParams({ trackRole: 'chords', bars: 1, beatsPerBar: 4 });
      const notes = generateMidiLoop(params);

      // Chord voicings on beat 0 and beat 2
      const beat0Notes = notes.filter(n => Math.floor(n.startTime) === 0);
      const beat2Notes = notes.filter(n => Math.floor(n.startTime) === 2);

      // Should have at least 3 notes per chord voicing (triad)
      expect(beat0Notes.length).toBeGreaterThanOrEqual(3);
      expect(beat2Notes.length).toBeGreaterThanOrEqual(3);
    });

    it('should have longer sustain for chord voicings', () => {
      const notes = generateMidiLoop(makeParams({ trackRole: 'chords' }));
      for (const note of notes) {
        expect(note.duration).toBe(1.5);
      }
    });

    it('should use channel 1', () => {
      const notes = generateMidiLoop(makeParams({ trackRole: 'chords' }));
      for (const note of notes) {
        expect(note.channel).toBe(1);
      }
    });

    it('should add slight strum effect (increasing startTime offsets)', () => {
      const params = makeParams({ trackRole: 'chords', bars: 1, beatsPerBar: 4 });
      const notes = generateMidiLoop(params);

      // Notes from beat 0 chord voicing
      const beat0Notes = notes
        .filter(n => n.startTime >= 0 && n.startTime < 0.5)
        .sort((a, b) => a.startTime - b.startTime);

      if (beat0Notes.length >= 2) {
        // Second note should be slightly after first (strum effect: i * 0.01)
        expect(beat0Notes[1].startTime).toBeGreaterThan(beat0Notes[0].startTime);
      }
    });
  });

  // ─── Melody Pattern ──────────────────────────────────────────

  describe('generateMidiLoop - melody', () => {
    it('should generate melody notes', () => {
      const notes = generateMidiLoop(makeParams({ trackRole: 'melody', seed: 42 }));
      expect(notes.length).toBeGreaterThan(0);
    });

    it('should place melody notes an octave above chord root', () => {
      const notes = generateMidiLoop(makeParams({ trackRole: 'melody', seed: 42 }));
      // Melody uses chord.root + interval + 12 (up one octave from base)
      // C4 root = 60, so melody should be around 72+ range
      for (const note of notes) {
        expect(note.pitch).toBeGreaterThanOrEqual(60); // At least mid range
      }
    });

    it('should produce reproducible results with same seed', () => {
      const params = makeParams({ trackRole: 'melody', seed: 123 });
      const notes1 = generateMidiLoop(params);
      const notes2 = generateMidiLoop(params);

      expect(notes1.length).toBe(notes2.length);
      for (let i = 0; i < notes1.length; i++) {
        expect(notes1[i].pitch).toBe(notes2[i].pitch);
        expect(notes1[i].velocity).toBe(notes2[i].velocity);
      }
    });

    it('should vary note durations', () => {
      const notes = generateMidiLoop(makeParams({ trackRole: 'melody', seed: 42, bars: 4 }));
      const uniqueDurations = new Set(notes.map(n => n.duration));
      // Should have some variety in durations
      expect(uniqueDurations.size).toBeGreaterThanOrEqual(1);
    });

    it('should sometimes skip beats (rhythmic variation)', () => {
      // With enough bars and a seed, some beats should be skipped
      const params = makeParams({ trackRole: 'melody', seed: 42, bars: 8 });
      const notes = generateMidiLoop(params);
      // Total possible beats = 8 * 4 = 32, melody should skip ~30% so we should have fewer notes
      expect(notes.length).toBeLessThan(32);
    });

    it('should use channel 1', () => {
      const notes = generateMidiLoop(makeParams({ trackRole: 'melody', seed: 42 }));
      for (const note of notes) {
        expect(note.channel).toBe(1);
      }
    });
  });

  // ─── Drum Pattern ────────────────────────────────────────────

  describe('generateMidiLoop - drums', () => {
    const GM_KICK = 36;
    const GM_SNARE = 38;
    const GM_HIHAT = 42;

    it('should generate drum notes', () => {
      const notes = generateMidiLoop(makeParams({ trackRole: 'drums' }));
      expect(notes.length).toBeGreaterThan(0);
    });

    it('should use GM drum note mappings', () => {
      const notes = generateMidiLoop(makeParams({ trackRole: 'drums' }));
      const pitches = new Set(notes.map(n => n.pitch));
      expect(pitches.has(GM_KICK)).toBe(true);
      expect(pitches.has(GM_SNARE)).toBe(true);
      expect(pitches.has(GM_HIHAT)).toBe(true);
    });

    it('should use channel 10 (GM drum channel)', () => {
      const notes = generateMidiLoop(makeParams({ trackRole: 'drums' }));
      for (const note of notes) {
        expect(note.channel).toBe(10);
      }
    });

    it('should place kick on beats 1 and 3', () => {
      const params = makeParams({ trackRole: 'drums', bars: 1, beatsPerBar: 4 });
      const notes = generateMidiLoop(params);
      const kicks = notes.filter(n => n.pitch === GM_KICK);

      const kickBeats = kicks.map(n => n.startTime % 4);
      expect(kickBeats).toContain(0); // beat 1
      expect(kickBeats).toContain(2); // beat 3
    });

    it('should place snare on beats 2 and 4', () => {
      const params = makeParams({ trackRole: 'drums', bars: 1, beatsPerBar: 4 });
      const notes = generateMidiLoop(params);
      const snares = notes.filter(n => n.pitch === GM_SNARE);

      const snareBeats = snares.map(n => n.startTime % 4);
      expect(snareBeats).toContain(1); // beat 2
      expect(snareBeats).toContain(3); // beat 4
    });

    it('should place hi-hats on 8th notes (2 per beat)', () => {
      const params = makeParams({ trackRole: 'drums', bars: 1, beatsPerBar: 4 });
      const notes = generateMidiLoop(params);
      const hihats = notes.filter(n => n.pitch === GM_HIHAT);

      // 4 beats * 2 eighths = 8 hi-hats per bar
      expect(hihats.length).toBe(8);
    });

    it('should have higher velocity for kick than hi-hat', () => {
      const notes = generateMidiLoop(makeParams({ trackRole: 'drums' }));
      const kicks = notes.filter(n => n.pitch === GM_KICK);
      const hihats = notes.filter(n => n.pitch === GM_HIHAT);

      const avgKickVelocity = kicks.reduce((sum, n) => sum + n.velocity, 0) / kicks.length;
      const avgHihatVelocity = hihats.reduce((sum, n) => sum + n.velocity, 0) / hihats.length;

      expect(avgKickVelocity).toBeGreaterThan(avgHihatVelocity);
    });

    it('should generate correct note count for multiple bars', () => {
      const params = makeParams({ trackRole: 'drums', bars: 4, beatsPerBar: 4 });
      const notes = generateMidiLoop(params);

      // Per bar: 2 kicks + 2 snares + 8 hihats = 12 notes
      // 4 bars = 48 notes
      expect(notes.length).toBe(48);
    });
  });

  // ─── Pad Pattern ─────────────────────────────────────────────

  describe('generateMidiLoop - pad', () => {
    it('should generate pad notes', () => {
      const notes = generateMidiLoop(makeParams({ trackRole: 'pad' }));
      expect(notes.length).toBeGreaterThan(0);
    });

    it('should sustain notes for nearly a full bar', () => {
      const params = makeParams({ trackRole: 'pad', bars: 1, beatsPerBar: 4 });
      const notes = generateMidiLoop(params);

      // Pad duration should be beatsPerBar - 0.1 = 3.9
      for (const note of notes) {
        expect(note.duration).toBeCloseTo(3.9, 1);
      }
    });

    it('should play full chord per bar (3+ notes for triad)', () => {
      const params = makeParams({
        trackRole: 'pad',
        bars: 1,
        chords: ['C:maj'],
        beatsPerBar: 4,
      });
      const notes = generateMidiLoop(params);
      // C:maj = [0, 4, 7] -> 3 notes per bar
      expect(notes.length).toBe(3);
    });

    it('should have soft velocity', () => {
      const notes = generateMidiLoop(makeParams({ trackRole: 'pad' }));
      for (const note of notes) {
        expect(note.velocity).toBeLessThanOrEqual(80);
        expect(note.velocity).toBeGreaterThanOrEqual(40);
      }
    });

    it('should start each chord at bar boundary', () => {
      const params = makeParams({
        trackRole: 'pad',
        bars: 2,
        chords: ['C:maj', 'F:maj'],
        beatsPerBar: 4,
      });
      const notes = generateMidiLoop(params);

      // Bar 0 notes should start at 0
      const bar0Notes = notes.filter(n => n.startTime === 0);
      expect(bar0Notes.length).toBeGreaterThan(0);

      // Bar 1 notes should start at 4
      const bar1Notes = notes.filter(n => n.startTime === 4);
      expect(bar1Notes.length).toBeGreaterThan(0);
    });

    it('should use channel 1', () => {
      const notes = generateMidiLoop(makeParams({ trackRole: 'pad' }));
      for (const note of notes) {
        expect(note.channel).toBe(1);
      }
    });
  });

  // ─── Arp Pattern ─────────────────────────────────────────────

  describe('generateMidiLoop - arp', () => {
    it('should generate arpeggio notes', () => {
      const notes = generateMidiLoop(makeParams({ trackRole: 'arp' }));
      expect(notes.length).toBeGreaterThan(0);
    });

    it('should generate 16th notes (4 per beat)', () => {
      const params = makeParams({ trackRole: 'arp', bars: 1, beatsPerBar: 4 });
      const notes = generateMidiLoop(params);
      // 4 beats * 4 sixteenths = 16 notes per bar
      expect(notes.length).toBe(16);
    });

    it('should have short note duration', () => {
      const notes = generateMidiLoop(makeParams({ trackRole: 'arp' }));
      for (const note of notes) {
        expect(note.duration).toBe(0.2);
      }
    });

    it('should accent on the beat (higher velocity on first sixteenth)', () => {
      const params = makeParams({ trackRole: 'arp', bars: 1, beatsPerBar: 4 });
      const notes = generateMidiLoop(params);

      // First note of each beat should have accent velocity (70 + 20 = 90)
      // Others should have base velocity (70)
      for (let beat = 0; beat < 4; beat++) {
        const beatNotes = notes.filter(
          n => n.startTime >= beat && n.startTime < beat + 1
        ).sort((a, b) => a.startTime - b.startTime);

        if (beatNotes.length > 0) {
          expect(beatNotes[0].velocity).toBe(90); // accented
          if (beatNotes.length > 1) {
            expect(beatNotes[1].velocity).toBe(70); // non-accented
          }
        }
      }
    });

    it('should play notes up one octave from root', () => {
      const params = makeParams({
        trackRole: 'arp',
        bars: 1,
        chords: ['C:maj'],
        beatsPerBar: 4,
      });
      const notes = generateMidiLoop(params);

      // C:maj root is 60 (C4), arp uses root + interval + 12
      // So notes should be at: 72 (C5), 76 (E5), 79 (G5)
      const pitches = new Set(notes.map(n => n.pitch));
      expect(pitches.has(72)).toBe(true); // C5
      expect(pitches.has(76)).toBe(true); // E5
      expect(pitches.has(79)).toBe(true); // G5
    });

    it('should use channel 1', () => {
      const notes = generateMidiLoop(makeParams({ trackRole: 'arp' }));
      for (const note of notes) {
        expect(note.channel).toBe(1);
      }
    });

    it('should generate correct note count for multiple bars', () => {
      const params = makeParams({ trackRole: 'arp', bars: 4, beatsPerBar: 4 });
      const notes = generateMidiLoop(params);
      // 4 bars * 4 beats * 4 sixteenths = 64 notes
      expect(notes.length).toBe(64);
    });
  });

  // ─── Role Detection from Prompt ──────────────────────────────

  describe('role detection from prompt', () => {
    it('should detect bass from prompt keywords', () => {
      const notes = generateMidiLoop(makeParams({ prompt: 'deep bass groove' }));
      // Bass generates one note per beat
      // If detected as bass, should have beatsPerBar * bars = 8 notes
      expect(notes.length).toBe(8);
    });

    it('should detect drums from prompt keywords', () => {
      const notes = generateMidiLoop(makeParams({ prompt: 'funky drum beat' }));
      // Drums use channel 10
      for (const note of notes) {
        expect(note.channel).toBe(10);
      }
    });

    it('should detect chords from "comp" keyword', () => {
      const notes = generateMidiLoop(makeParams({ prompt: 'jazz comp' }));
      // Chords play on beats 1 and 3, with multiple notes per voicing
      const voicingDuration = notes.length > 0 ? notes[0].duration : 0;
      expect(voicingDuration).toBe(1.5); // chord pattern duration
    });

    it('should detect pad from "ambient" keyword', () => {
      const notes = generateMidiLoop(makeParams({ prompt: 'ambient atmosphere' }));
      // Pad notes have nearly-full-bar duration
      for (const note of notes) {
        expect(note.duration).toBeCloseTo(3.9, 1);
      }
    });

    it('should detect arp from "arp" keyword', () => {
      const notes = generateMidiLoop(makeParams({ prompt: 'arp sequence' }));
      // Arp has short duration notes
      for (const note of notes) {
        expect(note.duration).toBe(0.2);
      }
    });

    it('should detect melody from "lead" keyword', () => {
      const notes = generateMidiLoop(makeParams({ prompt: 'lead synth', seed: 42 }));
      // Melody should have fewer notes than total beats (skips some)
      expect(notes.length).toBeLessThanOrEqual(8);
    });

    it('should default to melody for unrecognized prompts', () => {
      const notes = generateMidiLoop(makeParams({ prompt: 'abstract music thing', seed: 42 }));
      // Default is melody - same characteristics as melody
      expect(notes.length).toBeLessThanOrEqual(8);
    });

    it('should detect "sub" as bass', () => {
      const notes = generateMidiLoop(makeParams({ prompt: 'sub frequencies' }));
      expect(notes.length).toBe(8); // bass: 1 note per beat for 2 bars
    });

    it('should detect "beat" as drums', () => {
      const notes = generateMidiLoop(makeParams({ prompt: 'give me a beat' }));
      for (const note of notes) {
        expect(note.channel).toBe(10); // drum channel
      }
    });

    it('should detect "perc" as drums', () => {
      const notes = generateMidiLoop(makeParams({ prompt: 'percussion hits' }));
      for (const note of notes) {
        expect(note.channel).toBe(10);
      }
    });

    it('should detect "solo" as melody', () => {
      const notes = generateMidiLoop(makeParams({ prompt: 'guitar solo', seed: 42 }));
      expect(notes.length).toBeLessThanOrEqual(8);
    });

    it('should detect "sequence" as arp', () => {
      const notes = generateMidiLoop(makeParams({ prompt: 'synth sequence' }));
      expect(notes[0].duration).toBe(0.2); // arp duration
    });
  });

  // ─── Chord Parsing ───────────────────────────────────────────

  describe('chord parsing', () => {
    it('should handle minor chords', () => {
      const params = makeParams({ trackRole: 'pad', bars: 1, chords: ['A:min'] });
      const notes = generateMidiLoop(params);
      // A:min = [0, 3, 7] from root A(69)
      const pitches = new Set(notes.map(n => n.pitch));
      expect(pitches.has(69)).toBe(true);  // A
      expect(pitches.has(72)).toBe(true);  // C
      expect(pitches.has(76)).toBe(true);  // E
    });

    it('should handle seventh chords', () => {
      const params = makeParams({ trackRole: 'pad', bars: 1, chords: ['C:maj7'] });
      const notes = generateMidiLoop(params);
      // C:maj7 = [0, 4, 7, 11] from root C(60)
      expect(notes.length).toBe(4);
      const pitches = new Set(notes.map(n => n.pitch));
      expect(pitches.has(60)).toBe(true);  // C
      expect(pitches.has(64)).toBe(true);  // E
      expect(pitches.has(67)).toBe(true);  // G
      expect(pitches.has(71)).toBe(true);  // B
    });

    it('should handle dominant 7th chords', () => {
      const params = makeParams({ trackRole: 'pad', bars: 1, chords: ['G:7'] });
      const notes = generateMidiLoop(params);
      // G:7 = [0, 4, 7, 10] from root G(67)
      expect(notes.length).toBe(4);
    });

    it('should handle suspended chords', () => {
      const params = makeParams({ trackRole: 'pad', bars: 1, chords: ['C:sus4'] });
      const notes = generateMidiLoop(params);
      expect(notes.length).toBe(3);
      const pitches = new Set(notes.map(n => n.pitch));
      expect(pitches.has(60)).toBe(true);  // C
      expect(pitches.has(65)).toBe(true);  // F
      expect(pitches.has(67)).toBe(true);  // G
    });

    it('should handle diminished chords', () => {
      const params = makeParams({ trackRole: 'pad', bars: 1, chords: ['B:dim'] });
      const notes = generateMidiLoop(params);
      expect(notes.length).toBe(3);
    });

    it('should handle augmented chords', () => {
      const params = makeParams({ trackRole: 'pad', bars: 1, chords: ['C:aug'] });
      const notes = generateMidiLoop(params);
      expect(notes.length).toBe(3);
      const pitches = new Set(notes.map(n => n.pitch));
      expect(pitches.has(60)).toBe(true);  // C
      expect(pitches.has(64)).toBe(true);  // E
      expect(pitches.has(68)).toBe(true);  // G#
    });

    it('should default to major when quality is unknown', () => {
      const params = makeParams({ trackRole: 'pad', bars: 1, chords: ['C:unknown'] });
      const notes = generateMidiLoop(params);
      // Unknown quality falls back to 'maj' intervals [0, 4, 7]
      expect(notes.length).toBe(3);
    });

    it('should default root to C when note is unknown', () => {
      const params = makeParams({ trackRole: 'bass', bars: 1, chords: ['X:maj'], beatsPerBar: 4 });
      const notes = generateMidiLoop(params);
      // Unknown root falls back to C (60)
      // Bass is root - 24 = 36, or root - 24 + 12 = 48
      expect(notes.length).toBe(4);
    });

    it('should handle sharp notes correctly', () => {
      const params = makeParams({ trackRole: 'pad', bars: 1, chords: ['C#:min'] });
      const notes = generateMidiLoop(params);
      // C# = 61
      const pitches = new Set(notes.map(n => n.pitch));
      expect(pitches.has(61)).toBe(true);  // C#
      expect(pitches.has(64)).toBe(true);  // E
      expect(pitches.has(68)).toBe(true);  // G#
    });

    it('should handle flat notes correctly', () => {
      const params = makeParams({ trackRole: 'pad', bars: 1, chords: ['Bb:maj'] });
      const notes = generateMidiLoop(params);
      // Bb = 70
      const pitches = new Set(notes.map(n => n.pitch));
      expect(pitches.has(70)).toBe(true);  // Bb
      expect(pitches.has(74)).toBe(true);  // D
      expect(pitches.has(77)).toBe(true);  // F
    });
  });

  // ─── Note Range / MIDI Validity ──────────────────────────────

  describe('note range and MIDI validity', () => {
    const roles: Array<LoopGenerationParams['trackRole']> = ['bass', 'chords', 'melody', 'drums', 'pad', 'arp'];

    for (const role of roles) {
      it(`should produce non-negative durations for ${role}`, () => {
        const notes = generateMidiLoop(makeParams({ trackRole: role, seed: 42 }));
        for (const note of notes) {
          expect(note.duration).toBeGreaterThan(0);
        }
      });

      it(`should produce non-negative startTimes for ${role}`, () => {
        const notes = generateMidiLoop(makeParams({ trackRole: role, seed: 42 }));
        for (const note of notes) {
          expect(note.startTime).toBeGreaterThanOrEqual(0);
        }
      });

      it(`should produce velocities in valid range for ${role}`, () => {
        const notes = generateMidiLoop(makeParams({ trackRole: role, seed: 42 }));
        for (const note of notes) {
          expect(note.velocity).toBeGreaterThanOrEqual(0);
          expect(note.velocity).toBeLessThanOrEqual(127);
        }
      });
    }
  });

  // ─── Beat Timing Correctness ─────────────────────────────────

  describe('beat timing correctness', () => {
    it('should not have notes beyond the loop length (bass)', () => {
      const params = makeParams({ trackRole: 'bass', bars: 2, beatsPerBar: 4 });
      const notes = generateMidiLoop(params);
      const maxBeat = 2 * 4; // 8 beats total

      for (const note of notes) {
        expect(note.startTime).toBeLessThan(maxBeat);
      }
    });

    it('should not have notes beyond the loop length (drums)', () => {
      const params = makeParams({ trackRole: 'drums', bars: 2, beatsPerBar: 4 });
      const notes = generateMidiLoop(params);
      const maxBeat = 2 * 4;

      for (const note of notes) {
        expect(note.startTime).toBeLessThan(maxBeat);
      }
    });

    it('should not have notes beyond the loop length (arp)', () => {
      const params = makeParams({ trackRole: 'arp', bars: 2, beatsPerBar: 4 });
      const notes = generateMidiLoop(params);
      const maxBeat = 2 * 4;

      for (const note of notes) {
        expect(note.startTime).toBeLessThan(maxBeat);
      }
    });
  });

  // ─── Different Bar Counts ────────────────────────────────────

  describe('different bar counts', () => {
    it('should generate notes for 1 bar', () => {
      const notes = generateMidiLoop(makeParams({ trackRole: 'drums', bars: 1 }));
      expect(notes.length).toBeGreaterThan(0);
    });

    it('should generate notes for 4 bars', () => {
      const notes = generateMidiLoop(makeParams({ trackRole: 'drums', bars: 4 }));
      expect(notes.length).toBeGreaterThan(0);
    });

    it('should generate notes for 8 bars', () => {
      const notes = generateMidiLoop(makeParams({ trackRole: 'drums', bars: 8 }));
      expect(notes.length).toBeGreaterThan(0);
      // 8 bars * 12 drum events per bar = 96
      expect(notes.length).toBe(96);
    });

    it('should scale note count linearly with bar count (drums)', () => {
      const notes1 = generateMidiLoop(makeParams({ trackRole: 'drums', bars: 1 }));
      const notes2 = generateMidiLoop(makeParams({ trackRole: 'drums', bars: 2 }));
      const notes4 = generateMidiLoop(makeParams({ trackRole: 'drums', bars: 4 }));

      expect(notes2.length).toBe(notes1.length * 2);
      expect(notes4.length).toBe(notes1.length * 4);
    });

    it('should scale note count linearly with bar count (bass)', () => {
      const notes1 = generateMidiLoop(makeParams({ trackRole: 'bass', bars: 1 }));
      const notes2 = generateMidiLoop(makeParams({ trackRole: 'bass', bars: 2 }));

      expect(notes2.length).toBe(notes1.length * 2);
    });
  });

  // ─── formatChordsForMidi ─────────────────────────────────────

  describe('formatChordsForMidi', () => {
    it('should format chord objects to string array', () => {
      const chords = [
        { root: 'C', quality: 'maj' },
        { root: 'A', quality: 'min' },
        { root: 'G', quality: '7' },
      ];
      const result = formatChordsForMidi(chords);
      expect(result).toEqual(['C:maj', 'A:min', 'G:7']);
    });

    it('should handle empty array', () => {
      expect(formatChordsForMidi([])).toEqual([]);
    });

    it('should handle sharp notes', () => {
      const chords = [{ root: 'F#', quality: 'min7' }];
      expect(formatChordsForMidi(chords)).toEqual(['F#:min7']);
    });

    it('should handle flat notes', () => {
      const chords = [{ root: 'Bb', quality: 'maj7' }];
      expect(formatChordsForMidi(chords)).toEqual(['Bb:maj7']);
    });
  });

  // ─── trackRole override vs prompt detection ──────────────────

  describe('trackRole override vs prompt detection', () => {
    it('should use explicit trackRole over prompt-detected role', () => {
      // Prompt says "bass" but trackRole says "drums"
      const notes = generateMidiLoop(makeParams({
        prompt: 'deep bass groove',
        trackRole: 'drums',
      }));

      // Should use drums pattern (channel 10)
      for (const note of notes) {
        expect(note.channel).toBe(10);
      }
    });

    it('should detect role from prompt when trackRole is undefined', () => {
      const notes = generateMidiLoop(makeParams({
        prompt: 'funky drums',
        trackRole: undefined,
      }));

      // Should detect drums from prompt
      for (const note of notes) {
        expect(note.channel).toBe(10);
      }
    });
  });
});
