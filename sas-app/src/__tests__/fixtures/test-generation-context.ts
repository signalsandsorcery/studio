/**
 * Test fixtures for generation context testing
 * Provides consistent test data across all context-related tests
 */

import type { Note } from '../../shared/types/midi-types';
import type { LoopProject } from '../../music-engine/models/LoopProject';
import { createLoopProject, createLoopTrack } from '../../music-engine/models/LoopProject';

/**
 * Standard 4-bar chord progression in C major
 * Each chord lasts 1 bar (4 beats)
 */
export const TEST_CHORD_PROGRESSION = {
  key: { tonic: 'C', mode: 'major' as const },
  chords: [
    // Bar 1: C:maj7 (beats 0-3)
    'C:maj7', 'C:maj7', 'C:maj7', 'C:maj7',
    // Bar 2: A:min7 (beats 4-7)
    'A:min7', 'A:min7', 'A:min7', 'A:min7',
    // Bar 3: F:maj7 (beats 8-11)
    'F:maj7', 'F:maj7', 'F:maj7', 'F:maj7',
    // Bar 4: G:7 (beats 12-15)
    'G:7', 'G:7', 'G:7', 'G:7'
  ] as string[],
  barsPerChord: 1,
  locked: true,
  seed: 12345
};

/**
 * Bass track MIDI notes - root notes following chord progression
 * Plays on beats 1 and 3 of each bar
 */
export const TEST_BASS_NOTES: Note[] = [
  // Bar 1: C:maj7 - C2 root notes
  { start_qn: 0, dur_qn: 1, pitch: 36, vel: 85, chan: 0 },   // C2
  { start_qn: 2, dur_qn: 1, pitch: 36, vel: 80, chan: 0 },   // C2
  // Bar 2: A:min7 - A1 root notes
  { start_qn: 4, dur_qn: 1, pitch: 33, vel: 85, chan: 0 },   // A1
  { start_qn: 6, dur_qn: 1, pitch: 33, vel: 80, chan: 0 },   // A1
  // Bar 3: F:maj7 - F1 root notes
  { start_qn: 8, dur_qn: 1, pitch: 29, vel: 85, chan: 0 },   // F1
  { start_qn: 10, dur_qn: 1, pitch: 29, vel: 80, chan: 0 },  // F1
  // Bar 4: G:7 - G1 root notes
  { start_qn: 12, dur_qn: 1, pitch: 31, vel: 85, chan: 0 },  // G1
  { start_qn: 14, dur_qn: 1, pitch: 31, vel: 80, chan: 0 }   // G1
];

/**
 * Synth track MIDI notes - chord voicings following progression
 * Plays sustained chords, one per bar
 */
export const TEST_SYNTH_NOTES: Note[] = [
  // Bar 1: C:maj7 (C-E-G-B)
  { start_qn: 0, dur_qn: 4, pitch: 48, vel: 70, chan: 0 },   // C3
  { start_qn: 0, dur_qn: 4, pitch: 52, vel: 70, chan: 0 },   // E3
  { start_qn: 0, dur_qn: 4, pitch: 55, vel: 70, chan: 0 },   // G3
  { start_qn: 0, dur_qn: 4, pitch: 59, vel: 70, chan: 0 },   // B3
  // Bar 2: A:min7 (A-C-E-G)
  { start_qn: 4, dur_qn: 4, pitch: 45, vel: 70, chan: 0 },   // A2
  { start_qn: 4, dur_qn: 4, pitch: 48, vel: 70, chan: 0 },   // C3
  { start_qn: 4, dur_qn: 4, pitch: 52, vel: 70, chan: 0 },   // E3
  { start_qn: 4, dur_qn: 4, pitch: 55, vel: 70, chan: 0 },   // G3
  // Bar 3: F:maj7 (F-A-C-E)
  { start_qn: 8, dur_qn: 4, pitch: 41, vel: 70, chan: 0 },   // F2
  { start_qn: 8, dur_qn: 4, pitch: 45, vel: 70, chan: 0 },   // A2
  { start_qn: 8, dur_qn: 4, pitch: 48, vel: 70, chan: 0 },   // C3
  { start_qn: 8, dur_qn: 4, pitch: 52, vel: 70, chan: 0 },   // E3
  // Bar 4: G:7 (G-B-D-F)
  { start_qn: 12, dur_qn: 4, pitch: 43, vel: 70, chan: 0 },  // G2
  { start_qn: 12, dur_qn: 4, pitch: 47, vel: 70, chan: 0 },  // B2
  { start_qn: 12, dur_qn: 4, pitch: 50, vel: 70, chan: 0 },  // D3
  { start_qn: 12, dur_qn: 4, pitch: 53, vel: 70, chan: 0 }   // F3
];

/**
 * Create a test LoopProject with 2 tracks and MIDI data
 */
export function createTestProjectWithMidi(): LoopProject {
  const project = createLoopProject('Test Project');

  // Set chord progression
  project.currentLoop.chordProgression.key = TEST_CHORD_PROGRESSION.key;
  project.currentLoop.chordProgression.chords = TEST_CHORD_PROGRESSION.chords as any;
  project.currentLoop.chordProgression.barsPerChord = TEST_CHORD_PROGRESSION.barsPerChord;
  project.currentLoop.chordProgression.locked = TEST_CHORD_PROGRESSION.locked;
  project.currentLoop.chordProgression.seed = TEST_CHORD_PROGRESSION.seed;
  project.currentLoop.bars = 4;

  // Create bass track
  const bassTrack = createLoopTrack('Bass groove', 0);
  bassTrack.role = 'bass';
  bassTrack.presetCategory = 'Bass';
  bassTrack.midiData = {
    notes: TEST_BASS_NOTES.map(n => ({
      startTime: n.start_qn,
      duration: n.dur_qn,
      pitch: n.pitch,
      velocity: n.vel,
      channel: n.chan ?? 0
    })),
    hash: 'bass-hash-123',
    generatedAt: new Date(),
    generationTime: 1000
  };
  bassTrack.engineTrack = {
    trackIndex: 1,  // Use 1 instead of 0 to avoid falsy check bug
    trackGuid: 'bass-guid',
    trackName: 'sas_bass-123',
    locked: true
  };
  project.currentLoop.tracks.push(bassTrack);

  // Create synth track
  const synthTrack = createLoopTrack('Synth pads', 1);
  synthTrack.role = 'chords';
  synthTrack.presetCategory = 'Synths';
  synthTrack.midiData = {
    notes: TEST_SYNTH_NOTES.map(n => ({
      startTime: n.start_qn,
      duration: n.dur_qn,
      pitch: n.pitch,
      velocity: n.vel,
      channel: n.chan ?? 0
    })),
    hash: 'synth-hash-456',
    generatedAt: new Date(),
    generationTime: 1500
  };
  synthTrack.engineTrack = {
    trackIndex: 2,  // Use 2 instead of 1 to avoid falsy check bug
    trackGuid: 'synth-guid',
    trackName: 'sas_synth-456',
    locked: true
  };
  project.currentLoop.tracks.push(synthTrack);

  return project;
}

/**
 * Expected context section that should appear in LLM system prompt
 */
export const EXPECTED_CONTEXT_IN_PROMPT = `
=== CHORD PROGRESSION ===
Key: C major

Beat-by-beat chord progression:
  Bar 1: C:maj7 | C:maj7 | C:maj7 | C:maj7
  Bar 2: A:min7 | A:min7 | A:min7 | A:min7
  Bar 3: F:maj7 | F:maj7 | F:maj7 | F:maj7
  Bar 4: G:7 | G:7 | G:7 | G:7

=== CONCURRENT TRACKS ===
Other tracks currently playing in this arrangement:

BASS Track (Bass):
  - During C:maj7: playing C2 (2 notes)
  - During A:min7: playing A1 (2 notes)
  - During F:maj7: playing F1 (2 notes)
  - During G:7: playing G1 (2 notes)

CHORDS Track (Synths):
  - During C:maj7: playing C3, E3, G3, B3 (4 notes)
  - During A:min7: playing A2, C3, E3, G3 (4 notes)
  - During F:maj7: playing F2, A2, C3, E3 (4 notes)
  - During G:7: playing G2, B2, D3, F3 (4 notes)

=== IMPORTANT ===
Generate notes that:
1. Follow the beat-by-beat chord progression exactly
2. Complement and harmonize with the concurrent tracks
3. Use appropriate chord tones for each beat
4. Avoid clashing with existing melodies
`.trim();
