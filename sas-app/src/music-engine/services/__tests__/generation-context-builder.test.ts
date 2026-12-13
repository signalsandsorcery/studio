/**
 * Tests for GenerationContextBuilder
 *
 * TDD approach: Writing tests first to define the service contract
 */

import { GenerationContextBuilder } from '../generation-context-builder';
import { createLoopProject, createLoopTrack } from '../../models/LoopProject';
import { Note } from '../../../shared/types/midi-types';

describe('GenerationContextBuilder', () => {
  let builder: GenerationContextBuilder;

  beforeEach(() => {
    builder = new GenerationContextBuilder();
  });

  describe('buildChordTiming', () => {
    it('should create timing info for 4-bar chord progression with 1 bar per chord', () => {
      const project = createLoopProject('Test Project');
      // Default progression: 4 chords, 1 bar each = 4 bars total
      // Each bar = 4 beats, so chord 1: 0-4, chord 2: 4-8, chord 3: 8-12, chord 4: 12-16

      const timing = builder.buildChordTiming(
        project.currentLoop.chordProgression,
        4
      );

      expect(timing.key).toEqual(project.currentLoop.chordProgression.key);
      expect(timing.chordsWithTiming).toHaveLength(4);

      // Verify first chord timing (don't check specific chord symbol since it's random)
      expect(timing.chordsWithTiming[0].symbol).toBeTruthy();
      expect(timing.chordsWithTiming[0].startQn).toBe(0);
      expect(timing.chordsWithTiming[0].endQn).toBe(4);

      // Verify second chord timing
      expect(timing.chordsWithTiming[1].symbol).toBeTruthy();
      expect(timing.chordsWithTiming[1].startQn).toBe(4);
      expect(timing.chordsWithTiming[1].endQn).toBe(8);

      // Verify third chord timing
      expect(timing.chordsWithTiming[2].symbol).toBeTruthy();
      expect(timing.chordsWithTiming[2].startQn).toBe(8);
      expect(timing.chordsWithTiming[2].endQn).toBe(12);

      // Verify fourth chord timing
      expect(timing.chordsWithTiming[3].symbol).toBeTruthy();
      expect(timing.chordsWithTiming[3].startQn).toBe(12);
      expect(timing.chordsWithTiming[3].endQn).toBe(16);
    });

    it('should handle 8-bar progression (2 bars per chord)', () => {
      const project = createLoopProject('Test Project');
      // Same 4 chords but 8 bars total = 2 bars per chord
      // Need to extend chord array to 32 beats (8 bars * 4 beats/bar)
      project.currentLoop.chordProgression.chords = [
        // Bars 1-2: C:maj7 (8 beats)
        'C:maj7', 'C:maj7', 'C:maj7', 'C:maj7', 'C:maj7', 'C:maj7', 'C:maj7', 'C:maj7',
        // Bars 3-4: A:min7 (8 beats)
        'A:min7', 'A:min7', 'A:min7', 'A:min7', 'A:min7', 'A:min7', 'A:min7', 'A:min7',
        // Bars 5-6: F:maj7 (8 beats)
        'F:maj7', 'F:maj7', 'F:maj7', 'F:maj7', 'F:maj7', 'F:maj7', 'F:maj7', 'F:maj7',
        // Bars 7-8: G:7 (8 beats)
        'G:7', 'G:7', 'G:7', 'G:7', 'G:7', 'G:7', 'G:7', 'G:7',
      ];
      project.currentLoop.chordProgression.barsPerChord = 2;

      const timing = builder.buildChordTiming(
        project.currentLoop.chordProgression,
        8
      );

      expect(timing.chordsWithTiming).toHaveLength(4);
      expect(timing.chordsWithTiming[0].startQn).toBe(0);
      expect(timing.chordsWithTiming[0].endQn).toBe(8);
      expect(timing.chordsWithTiming[1].startQn).toBe(8);
      expect(timing.chordsWithTiming[1].endQn).toBe(16);
      expect(timing.chordsWithTiming[2].startQn).toBe(16);
      expect(timing.chordsWithTiming[2].endQn).toBe(24);
      expect(timing.chordsWithTiming[3].startQn).toBe(24);
      expect(timing.chordsWithTiming[3].endQn).toBe(32);
    });
  });

  describe('segmentNotesByChords', () => {
    it('should group notes by chord timing', () => {
      const project = createLoopProject('Test Project');
      const timing = builder.buildChordTiming(
        project.currentLoop.chordProgression,
        4
      );

      // Create notes that span multiple chords
      const notes: Note[] = [
        { start_qn: 0, dur_qn: 1, pitch: 60, vel: 80, chan: 0 },    // In chord 1 (0-4)
        { start_qn: 2, dur_qn: 0.5, pitch: 64, vel: 70, chan: 0 },  // In chord 1 (0-4)
        { start_qn: 4, dur_qn: 1, pitch: 57, vel: 85, chan: 0 },    // In chord 2 (4-8)
        { start_qn: 6, dur_qn: 0.5, pitch: 60, vel: 75, chan: 0 },  // In chord 2 (4-8)
        { start_qn: 8, dur_qn: 1, pitch: 65, vel: 80, chan: 0 },    // In chord 3 (8-12)
        { start_qn: 12, dur_qn: 1, pitch: 67, vel: 80, chan: 0 },   // In chord 4 (12-16)
      ];

      const segments = builder.segmentNotesByChords(notes, timing);

      // Number of segments depends on random chord generation (3-4 segments)
      expect(segments.length).toBeGreaterThan(0);
      expect(segments.length).toBeLessThanOrEqual(4);

      // Verify first segment (chord symbol is random, so just check it exists)
      expect(segments[0].chord).toBeTruthy();
      expect(segments[0].chordRangeQn[0]).toBe(0);
      expect(segments[0].notes).toHaveLength(2);
      expect(segments[0].notes[0].pitch).toBe(60);
      expect(segments[0].notes[1].pitch).toBe(64);

      // Verify second segment
      expect(segments[1].chord).toBeTruthy();
      expect(segments[1].chordRangeQn[0]).toBe(4);
      expect(segments[1].notes).toHaveLength(2);

      // Verify that all 6 notes are distributed across segments
      const totalNotes = segments.reduce((sum, seg) => sum + seg.notes.length, 0);
      expect(totalNotes).toBe(6);
    });

    it('should include notes that start during chord time range', () => {
      const project = createLoopProject('Test Project');
      const timing = builder.buildChordTiming(
        project.currentLoop.chordProgression,
        4
      );

      // Note that starts at 3.9 (just before chord boundary at 4)
      const notes: Note[] = [
        { start_qn: 3.9, dur_qn: 0.5, pitch: 60, vel: 80, chan: 0 },
      ];

      const segments = builder.segmentNotesByChords(notes, timing);

      // Should be in chord 1 (0-4) because it starts before 4
      expect(segments[0].notes).toHaveLength(1);
      expect(segments[1].notes).toHaveLength(0);
    });

    it('should handle empty note arrays gracefully', () => {
      const project = createLoopProject('Test Project');
      const timing = builder.buildChordTiming(
        project.currentLoop.chordProgression,
        4
      );

      const segments = builder.segmentNotesByChords([], timing);

      expect(segments).toHaveLength(4);
      segments.forEach(segment => {
        expect(segment.notes).toHaveLength(0);
      });
    });

    it('should handle notes outside chord range', () => {
      const project = createLoopProject('Test Project');
      const timing = builder.buildChordTiming(
        project.currentLoop.chordProgression,
        4
      );

      // Note that starts after all chords (at beat 20)
      const notes: Note[] = [
        { start_qn: 20, dur_qn: 1, pitch: 60, vel: 80, chan: 0 },
      ];

      const segments = builder.segmentNotesByChords(notes, timing);

      // Should not appear in any chord segment
      segments.forEach(segment => {
        expect(segment.notes).toHaveLength(0);
      });
    });
  });

  describe('buildContext', () => {
    it('should build context with no concurrent tracks (first track)', () => {
      const project = createLoopProject('Test Project');
      project.activeSceneId = null; // Disable scene filtering for legacy test

      const context = builder.buildContext(project);

      expect(context.concurrentTracks).toHaveLength(0);
      expect(context.chordProgression).toBeDefined();
      expect(context.chordProgression.chordsWithTiming).toHaveLength(4);
    });

    it('should build context with one concurrent track', () => {
      const project = createLoopProject('Test Project');
      project.activeSceneId = null; // Disable scene filtering for legacy test

      // Add a track with MIDI data
      const track = createLoopTrack('bass line', 0);
      track.role = 'bass';
      track.presetCategory = 'Basses';
      track.midiData = {
        notes: [
          { pitch: 48, velocity: 90, startTime: 0, duration: 1, channel: 0 },
          { pitch: 48, velocity: 85, startTime: 1, duration: 1, channel: 0 },
        ],
        hash: 'test-hash',
        generatedAt: new Date(),
        generationTime: 1000
      };
      project.currentLoop.tracks.push(track);

      const context = builder.buildContext(project);

      expect(context.concurrentTracks).toHaveLength(1);
      expect(context.concurrentTracks[0].trackId).toBe(track.id);
      expect(context.concurrentTracks[0].role).toBe('bass');
      expect(context.concurrentTracks[0].presetCategory).toBe('Basses');
      // Number of chord segments depends on random generation (3-4 segments)
      // Just verify it has at least one segment
      expect(context.concurrentTracks[0].notesByChord.length).toBeGreaterThan(0);
      expect(context.concurrentTracks[0].notesByChord.length).toBeLessThanOrEqual(4);
    });

    it('should exclude specified track ID from context', () => {
      const project = createLoopProject('Test Project');
      project.activeSceneId = null; // Disable scene filtering for legacy test

      // Add two tracks
      const track1 = createLoopTrack('bass', 0);
      track1.midiData = {
        notes: [{ pitch: 48, velocity: 90, startTime: 0, duration: 1, channel: 0 }],
        hash: 'hash1',
        generatedAt: new Date(),
        generationTime: 1000
      };

      const track2 = createLoopTrack('chords', 1);
      track2.midiData = {
        notes: [{ pitch: 60, velocity: 80, startTime: 0, duration: 1, channel: 0 }],
        hash: 'hash2',
        generatedAt: new Date(),
        generationTime: 1000
      };

      project.currentLoop.tracks.push(track1, track2);

      // Build context excluding track1
      const context = builder.buildContext(project, track1.id);

      expect(context.concurrentTracks).toHaveLength(1);
      expect(context.concurrentTracks[0].trackId).toBe(track2.id);
    });

    it('should skip tracks without MIDI data', () => {
      const project = createLoopProject('Test Project');
      project.activeSceneId = null; // Disable scene filtering for legacy test

      // Add track without MIDI data
      const track = createLoopTrack('no midi yet', 0);
      project.currentLoop.tracks.push(track);

      const context = builder.buildContext(project);

      expect(context.concurrentTracks).toHaveLength(0);
    });

    it('should convert MidiNote format to Note format', () => {
      const project = createLoopProject('Test Project');
      project.activeSceneId = null; // Disable scene filtering for legacy test

      const track = createLoopTrack('test', 0);
      track.role = 'lead';
      // MidiNote format uses startTime (in beats) and channel
      track.midiData = {
        notes: [
          { pitch: 60, velocity: 80, startTime: 0, duration: 1, channel: 0 },
          { pitch: 64, velocity: 75, startTime: 2, duration: 0.5, channel: 0 },
        ],
        hash: 'test',
        generatedAt: new Date(),
        generationTime: 1000
      };
      project.currentLoop.tracks.push(track);

      const context = builder.buildContext(project);

      expect(context.concurrentTracks).toHaveLength(1);
      const notes = context.concurrentTracks[0].notesByChord[0].notes;

      // Should be converted to Note format with start_qn, dur_qn, vel, chan
      expect(notes[0]).toMatchObject({
        start_qn: 0,
        dur_qn: 1,
        pitch: 60,
        vel: 80,
        chan: 0
      });
    });

    it('should handle multiple concurrent tracks', () => {
      const project = createLoopProject('Test Project');
      project.activeSceneId = null; // Disable scene filtering for legacy test

      // Add 3 tracks
      const tracks = [
        createLoopTrack('bass', 0),
        createLoopTrack('chords', 1),
        createLoopTrack('lead', 2)
      ];

      tracks.forEach((track, i) => {
        track.midiData = {
          notes: [{ pitch: 48 + i * 12, velocity: 80, startTime: 0, duration: 1, channel: 0 }],
          hash: `hash${i}`,
          generatedAt: new Date(),
          generationTime: 1000
        };
        project.currentLoop.tracks.push(track);
      });

      const context = builder.buildContext(project);

      expect(context.concurrentTracks).toHaveLength(3);
      expect(context.concurrentTracks[0].trackId).toBe(tracks[0].id);
      expect(context.concurrentTracks[1].trackId).toBe(tracks[1].id);
      expect(context.concurrentTracks[2].trackId).toBe(tracks[2].id);
    });
  });

  describe('scene-scoped context (CRITICAL for performance)', () => {
    /**
     * These tests verify that the generation context ONLY includes:
     * 1. Tracks belonging to the currently active scene
     * 2. Chord progression from the currently active scene
     *
     * This is critical for performance - including tracks from other scenes
     * sends unnecessary context to the LLM, causing:
     * - Slower generation (more tokens to process)
     * - Higher costs (more input tokens)
     * - Potentially confused generation (conflicting harmonic info)
     */

    it('should only include tracks from the active scene', () => {
      const project = createLoopProject('Multi-Scene Project');

      // Create Scene A (active)
      const sceneAId = 'scene-a-id';
      const sceneBId = 'scene-b-id';

      // Set activeSceneId
      project.activeSceneId = sceneAId;

      // Create tracks for Scene A
      const sceneATrack1 = createLoopTrack('bass in scene A', 0);
      sceneATrack1.sceneId = sceneAId;
      sceneATrack1.role = 'bass';
      sceneATrack1.midiData = {
        notes: [{ pitch: 36, velocity: 90, startTime: 0, duration: 1, channel: 0 }],
        hash: 'sceneA-bass',
        generatedAt: new Date(),
        generationTime: 1000
      };

      const sceneATrack2 = createLoopTrack('lead in scene A', 1);
      sceneATrack2.sceneId = sceneAId;
      sceneATrack2.role = 'lead';
      sceneATrack2.midiData = {
        notes: [{ pitch: 72, velocity: 80, startTime: 0, duration: 0.5, channel: 0 }],
        hash: 'sceneA-lead',
        generatedAt: new Date(),
        generationTime: 1000
      };

      // Create tracks for Scene B (should be EXCLUDED)
      const sceneBTrack1 = createLoopTrack('bass in scene B', 2);
      sceneBTrack1.sceneId = sceneBId;
      sceneBTrack1.role = 'bass';
      sceneBTrack1.midiData = {
        notes: [{ pitch: 40, velocity: 85, startTime: 0, duration: 1, channel: 0 }],
        hash: 'sceneB-bass',
        generatedAt: new Date(),
        generationTime: 1000
      };

      const sceneBTrack2 = createLoopTrack('drums in scene B', 3);
      sceneBTrack2.sceneId = sceneBId;
      sceneBTrack2.role = 'drums';
      sceneBTrack2.midiData = {
        notes: [{ pitch: 36, velocity: 100, startTime: 0, duration: 0.25, channel: 9 }],
        hash: 'sceneB-drums',
        generatedAt: new Date(),
        generationTime: 1000
      };

      // Add all tracks to currentLoop.tracks (simulating current behavior)
      project.currentLoop.tracks.push(sceneATrack1, sceneATrack2, sceneBTrack1, sceneBTrack2);

      // Build context
      const context = builder.buildContext(project);

      // CRITICAL ASSERTION: Only Scene A tracks should be included
      expect(context.concurrentTracks).toHaveLength(2);
      expect(context.concurrentTracks.map(t => t.trackId)).toContain(sceneATrack1.id);
      expect(context.concurrentTracks.map(t => t.trackId)).toContain(sceneATrack2.id);
      expect(context.concurrentTracks.map(t => t.trackId)).not.toContain(sceneBTrack1.id);
      expect(context.concurrentTracks.map(t => t.trackId)).not.toContain(sceneBTrack2.id);
    });

    it('should use chord progression from the active scene, not currentLoop', () => {
      const project = createLoopProject('Multi-Scene Project');

      // Define distinct chord progressions for each scene
      const sceneAChords: ('C:maj7' | 'A:min7' | 'F:maj7' | 'G:7')[] = ['C:maj7', 'C:maj7', 'C:maj7', 'C:maj7', 'A:min7', 'A:min7', 'A:min7', 'A:min7', 'F:maj7', 'F:maj7', 'F:maj7', 'F:maj7', 'G:7', 'G:7', 'G:7', 'G:7'];
      const sceneBChords: ('E:min7' | 'A:min7' | 'D:7' | 'G:maj7')[] = ['E:min7', 'E:min7', 'E:min7', 'E:min7', 'A:min7', 'A:min7', 'A:min7', 'A:min7', 'D:7', 'D:7', 'D:7', 'D:7', 'G:maj7', 'G:maj7', 'G:maj7', 'G:maj7'];

      // Create Scene A
      const sceneAId = 'scene-a-id';
      project.scenes = [{
        id: sceneAId,
        name: 'Scene A',
        position: 0,
        color: '#3B82F6',
        chordProgression: {
          key: { tonic: 'C' as const, mode: 'major' as const },
          chords: sceneAChords,
          barsPerChord: 1,
          locked: false
        },
        bars: 4,
        startBar: 0,
        engineFolderId: 'folder-a',
        collapsed: false,
        createdAt: new Date()
      }];

      // Create Scene B with DIFFERENT chord progression
      const sceneBId = 'scene-b-id';
      project.scenes.push({
        id: sceneBId,
        name: 'Scene B',
        position: 1,
        color: '#10B981',
        chordProgression: {
          key: { tonic: 'E' as const, mode: 'minor' as const },
          chords: sceneBChords,
          barsPerChord: 1,
          locked: false
        },
        bars: 4,
        startBar: 0,
        engineFolderId: 'folder-b',
        collapsed: false,
        createdAt: new Date()
      });

      // Set activeSceneId to Scene A
      project.activeSceneId = sceneAId;

      // IMPORTANT: currentLoop.chordProgression may have different chords (legacy/bug)
      // Set it to Scene B's chords to simulate the bug
      project.currentLoop.chordProgression = {
        key: { tonic: 'E' as const, mode: 'minor' as const },
        chords: sceneBChords,
        barsPerChord: 1,
        locked: false
      };

      // Build context
      const context = builder.buildContext(project);

      // CRITICAL ASSERTION: Chord progression should be from Scene A, not currentLoop
      expect(context.chordProgression.key.tonic).toBe('C');
      expect(context.chordProgression.key.mode).toBe('major');

      // Verify the chords are Scene A's (C, Am, F, G), not Scene B's (Em, Am, D, G)
      const firstChord = context.chordProgression.chordsWithTiming[0].symbol;
      expect(firstChord).toBe('C:maj7');
    });

    it('should exclude tracks without sceneId when activeSceneId is set', () => {
      const project = createLoopProject('Mixed Project');
      const sceneAId = 'scene-a-id';
      project.activeSceneId = sceneAId;

      // Track WITH sceneId (should be included)
      const sceneTrack = createLoopTrack('scene track', 0);
      sceneTrack.sceneId = sceneAId;
      sceneTrack.midiData = {
        notes: [{ pitch: 60, velocity: 80, startTime: 0, duration: 1, channel: 0 }],
        hash: 'scene-track',
        generatedAt: new Date(),
        generationTime: 1000
      };

      // Track WITHOUT sceneId (should be EXCLUDED when filtering is active)
      const orphanTrack = createLoopTrack('orphan track', 1);
      // orphanTrack.sceneId is undefined
      orphanTrack.midiData = {
        notes: [{ pitch: 48, velocity: 90, startTime: 0, duration: 1, channel: 0 }],
        hash: 'orphan-track',
        generatedAt: new Date(),
        generationTime: 1000
      };

      project.currentLoop.tracks.push(sceneTrack, orphanTrack);

      const context = builder.buildContext(project);

      // Only tracks with matching sceneId should be included
      expect(context.concurrentTracks).toHaveLength(1);
      expect(context.concurrentTracks[0].trackId).toBe(sceneTrack.id);
    });

    it('should include all tracks when activeSceneId is null (backward compatibility)', () => {
      const project = createLoopProject('Legacy Project');
      project.activeSceneId = null; // No scene filtering

      const track1 = createLoopTrack('track 1', 0);
      track1.midiData = {
        notes: [{ pitch: 60, velocity: 80, startTime: 0, duration: 1, channel: 0 }],
        hash: 'track1',
        generatedAt: new Date(),
        generationTime: 1000
      };

      const track2 = createLoopTrack('track 2', 1);
      track2.midiData = {
        notes: [{ pitch: 48, velocity: 90, startTime: 0, duration: 1, channel: 0 }],
        hash: 'track2',
        generatedAt: new Date(),
        generationTime: 1000
      };

      project.currentLoop.tracks.push(track1, track2);

      const context = builder.buildContext(project);

      // All tracks should be included when activeSceneId is null
      expect(context.concurrentTracks).toHaveLength(2);
    });

    it('should handle project with multiple scenes and many tracks efficiently', () => {
      const project = createLoopProject('Large Multi-Scene Project');

      const sceneAId = 'scene-a-id';
      const sceneBId = 'scene-b-id';
      const sceneCId = 'scene-c-id';
      project.activeSceneId = sceneBId; // Scene B is active

      // Add 5 tracks to Scene A
      for (let i = 0; i < 5; i++) {
        const track = createLoopTrack(`scene-a-track-${i}`, i);
        track.sceneId = sceneAId;
        track.midiData = {
          notes: [{ pitch: 36 + i, velocity: 80, startTime: 0, duration: 1, channel: 0 }],
          hash: `sceneA-${i}`,
          generatedAt: new Date(),
          generationTime: 1000
        };
        project.currentLoop.tracks.push(track);
      }

      // Add 3 tracks to Scene B (active scene)
      for (let i = 0; i < 3; i++) {
        const track = createLoopTrack(`scene-b-track-${i}`, 5 + i);
        track.sceneId = sceneBId;
        track.midiData = {
          notes: [{ pitch: 48 + i, velocity: 85, startTime: 0, duration: 0.5, channel: 0 }],
          hash: `sceneB-${i}`,
          generatedAt: new Date(),
          generationTime: 1000
        };
        project.currentLoop.tracks.push(track);
      }

      // Add 4 tracks to Scene C
      for (let i = 0; i < 4; i++) {
        const track = createLoopTrack(`scene-c-track-${i}`, 8 + i);
        track.sceneId = sceneCId;
        track.midiData = {
          notes: [{ pitch: 60 + i, velocity: 90, startTime: 0, duration: 0.25, channel: 0 }],
          hash: `sceneC-${i}`,
          generatedAt: new Date(),
          generationTime: 1000
        };
        project.currentLoop.tracks.push(track);
      }

      const context = builder.buildContext(project);

      // CRITICAL: Only 3 tracks from Scene B should be included (not 12 from all scenes!)
      expect(context.concurrentTracks).toHaveLength(3);

      // Verify all included tracks are from Scene B (check sceneId, not trackId which is a UUID)
      const sceneBTrackIds = project.currentLoop.tracks
        .filter(t => t.sceneId === sceneBId)
        .map(t => t.id);
      context.concurrentTracks.forEach(track => {
        expect(sceneBTrackIds).toContain(track.trackId);
      });
    });
  });

  describe('edge cases', () => {
    it('should handle empty project gracefully', () => {
      const project = createLoopProject('Empty Project');
      project.activeSceneId = null; // Disable scene filtering for legacy test
      project.currentLoop.tracks = [];

      const context = builder.buildContext(project);

      expect(context.concurrentTracks).toHaveLength(0);
      expect(context.chordProgression).toBeDefined();
    });

    it('should handle tracks with empty notes array', () => {
      const project = createLoopProject('Test Project');
      project.activeSceneId = null; // Disable scene filtering for legacy test

      const track = createLoopTrack('empty track', 0);
      track.midiData = {
        notes: [],
        hash: 'empty',
        generatedAt: new Date(),
        generationTime: 0
      };
      project.currentLoop.tracks.push(track);

      const context = builder.buildContext(project);

      expect(context.concurrentTracks).toHaveLength(1);
      context.concurrentTracks[0].notesByChord.forEach(segment => {
        expect(segment.notes).toHaveLength(0);
      });
    });

    it('should handle very dense MIDI data (100+ notes)', () => {
      const project = createLoopProject('Test Project');
      project.activeSceneId = null; // Disable scene filtering for legacy test

      const track = createLoopTrack('dense track', 0);
      const notes = [];
      for (let i = 0; i < 150; i++) {
        notes.push({
          pitch: 60 + (i % 12),
          velocity: 70 + (i % 20),
          startTime: i * 0.1,
          duration: 0.1,
          channel: 0
        });
      }
      track.midiData = {
        notes,
        hash: 'dense',
        generatedAt: new Date(),
        generationTime: 1000
      };
      project.currentLoop.tracks.push(track);

      const context = builder.buildContext(project);

      expect(context.concurrentTracks).toHaveLength(1);

      // Verify all notes are accounted for
      const totalNotes = context.concurrentTracks[0].notesByChord.reduce(
        (sum, segment) => sum + segment.notes.length,
        0
      );

      // Should have all notes that fall within the 16 beats (4 bars * 4 beats)
      const notesInRange = notes.filter(n => n.startTime < 16).length;
      expect(totalNotes).toBe(notesInRange);
    });
  });
});
