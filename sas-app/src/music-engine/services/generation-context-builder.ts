/**
 * Generation Context Builder
 *
 * Builds generation context from current project state, organizing
 * concurrent track MIDI data by chord to help the LLM make better
 * harmonic decisions.
 */

import {
  GenerationContext,
  ConcurrentTrackInfo,
  ChordSegment,
  ChordProgressionWithTiming,
  ChordWithTiming
} from '../models/GenerationVersion';
import { LoopProject, ChordSymbol } from '../models/LoopProject';
import { Note } from '../../shared/types/midi-types';
import { collapseSlotRuns } from '../../shared/utils/chord-grid';
import { barsToQn } from '../../shared/utils/time-signature';

export class GenerationContextBuilder {
  /**
   * Build complete generation context from project state
   *
   * NOTE: This uses the CURRENT MIDI data from each track (track.midiData).
   * Version history in the database is separate and used only for rollback/undo.
   * When generating new MIDI, the LLM only needs to know what's currently playing
   * on concurrent tracks, not the entire version history.
   *
   * IMPORTANT: When activeSceneId is set, this method ONLY includes:
   * - Tracks belonging to the active scene (track.sceneId === activeSceneId)
   * - Chord progression from the active scene (not currentLoop)
   * This is critical for performance - including tracks from other scenes wastes LLM tokens.
   *
   * @param currentProject - The current loop project
   * @param excludeTrackId - Optional track ID to exclude (for regeneration)
   * @returns Complete generation context for LLM
   */
  buildContext(
    currentProject: LoopProject,
    excludeTrackId?: string
  ): GenerationContext {
    // Determine which chord progression and bars to use
    // If activeSceneId is set, use the active scene's data; fall back to currentLoop.
    const activeSceneId = currentProject.activeSceneId;
    const activeScene = activeSceneId
      ? currentProject.scenes.find(s => s.id === activeSceneId)
      : null;

    const chordProgressionSource = activeScene ? activeScene.chordProgression : currentProject.currentLoop.chordProgression;
    const barsSource = activeScene ? activeScene.bars : currentProject.currentLoop.bars;

    // Build chord timing information from the correct source
    const chordProgression = this.buildChordTiming(
      chordProgressionSource,
      barsSource
    );

    // Add genre from active scene if available
    if (activeScene?.genre) {
      chordProgression.genre = activeScene.genre;
    }

    // Build concurrent track information using CURRENT version only
    const concurrentTracks: ConcurrentTrackInfo[] = [];

    for (const track of currentProject.currentLoop.tracks) {
      // Skip excluded track (for regeneration)
      if (excludeTrackId && track.id === excludeTrackId) {
        continue;
      }

      // SCENE FILTERING: When activeSceneId is set, only include tracks from that scene
      // This is critical for performance - we don't want to send tracks from other scenes to the LLM
      if (activeSceneId) {
        if (track.sceneId !== activeSceneId) {
          continue;
        }
      }

      // Skip tracks without MIDI data, but allow empty notes array (still include in context)
      // NOTE: track.midiData represents the CURRENT active version
      if (!track.midiData || !track.midiData.notes) {
        continue;
      }

      // Convert MidiNote format to Note format
      const notes: Note[] = track.midiData.notes.map(midiNote => ({
        start_qn: midiNote.startTime,
        dur_qn: midiNote.duration,
        pitch: midiNote.pitch,
        vel: midiNote.velocity,
        chan: midiNote.channel
      }));

      // Segment notes by chord
      const notesByChord = this.segmentNotesByChords(notes, chordProgression);

      concurrentTracks.push({
        trackId: track.id,
        role: track.role,
        presetCategory: track.presetCategory || null,
        notesByChord
      });
    }

    return {
      concurrentTracks,
      chordProgression
    };
  }

  /**
   * Create timing information for chord progression
   *
   * Converts the chord array with barsPerChord into explicit timing
   * with startQn and endQn for each chord.
   *
   * @param chordProgression - The project's chord progression
   * @param totalBars - Total number of bars in the loop
   * @returns Chord progression with explicit timing
   */
  buildChordTiming(
    chordProgression: LoopProject['currentLoop']['chordProgression'],
    totalBars: number
  ): ChordProgressionWithTiming {
    const barsPerChord = chordProgression.barsPerChord || 1;
    const totalBeats = barsToQn(totalBars);

    // Log for debugging (barsPerChord is persisted but deliberately NOT used
    // for timing — the per-beat array is the single source of truth)
    console.log(`[ChordTiming] Building for ${totalBars} bars (barsPerChord: ${barsPerChord})`);

    // The chords array in LoopProject has one entry PER BEAT (the array index
    // IS the beat), e.g. 4 bars = 16 beats = ["C:maj7", "C:maj7", ...].
    // Group consecutive identical symbols through the shared chord-grid
    // collapse so every reader agrees on segmentation — a sub-bar change is
    // just a run boundary at a non-multiple-of-4 beat.
    const chordsWithTiming: ChordWithTiming[] = collapseSlotRuns<ChordSymbol>(
      totalBeats,
      (beat) => chordProgression.chords[beat],
    )
      // Exact parity with the legacy scan: a literal null slot (malformed
      // legacy blob) produced no segment, while undefined (array shorter than
      // totalBeats) did. Keep both quirks so callers see identical output.
      .filter((run) => (run.value as ChordSymbol | null) !== null)
      .map((run) => ({
        symbol: run.value,
        startQn: run.startQn,
        endQn: run.endQn,
      }));

    return {
      key: chordProgression.key,
      chordsWithTiming,
      // Genre will be added by the caller who has access to the full scene
    };
  }

  /**
   * Segment notes by chord timing
   *
   * Groups notes into chord segments based on when they start.
   * A note belongs to a chord if its start_qn is within that chord's time range.
   *
   * @param notes - Array of MIDI notes
   * @param chordProgression - Chord progression with timing
   * @returns Array of chord segments with associated notes
   */
  segmentNotesByChords(
    notes: Note[],
    chordProgression: ChordProgressionWithTiming
  ): ChordSegment[] {
    const segments: ChordSegment[] = [];

    for (const chordTiming of chordProgression.chordsWithTiming) {
      // Find all notes that start during this chord's time range
      const chordNotes = notes.filter(note =>
        note.start_qn >= chordTiming.startQn &&
        note.start_qn < chordTiming.endQn
      );

      segments.push({
        chord: chordTiming.symbol,
        chordRangeQn: [chordTiming.startQn, chordTiming.endQn],
        notes: chordNotes
      });
    }

    return segments;
  }
}
