/**
 * Generation Version Models
 *
 * Type definitions for the generation versioning system that tracks
 * all MIDI generations with complete context and metadata.
 */

import { ClipSpec, Note } from '../../shared/types/midi-types';
import { Key, ChordSymbol } from './LoopProject';

// Re-export types from midi-types for convenience
export type { ClipSpec, Note };

/**
 * Parameters used for MIDI generation
 */
export interface GenerationParams {
  bars: number;                  // Number of bars (always 4 for MVP)
  density: number;               // 0-1 (sparse to busy)
  humanize: number;              // 0-1 (rigid to loose)
  velocity: number;              // 0-1 (soft to hard)
  swing?: number;                // 0-1 (straight to swung)
}

/**
 * Chord with timing information for context building
 */
export interface ChordWithTiming {
  symbol: ChordSymbol;           // e.g., "C:maj7"
  startQn: number;               // Start time in quarter notes
  endQn: number;                 // End time in quarter notes
}

/**
 * Chord progression with explicit timing
 */
export interface ChordProgressionWithTiming {
  key: Key;
  chordsWithTiming: ChordWithTiming[];
  /** Genre of the scene (null if not set or undetermined) */
  genre?: string | null;
}

/**
 * Notes grouped by chord for context
 */
export interface ChordSegment {
  chord: ChordSymbol;            // e.g., "C:maj7"
  chordRangeQn: [number, number]; // [startQn, endQn]
  notes: Note[];                 // All notes occurring during this chord
}

/**
 * Information about a concurrent track for generation context
 */
export interface ConcurrentTrackInfo {
  trackId: string;
  role: string | undefined;      // 'bass' | 'drums' | 'lead' | etc.
  presetCategory: string | null; // Surge XT preset category used
  notesByChord: ChordSegment[];  // Notes organized by chord
}

/**
 * Complete context provided to LLM for generation
 */
export interface GenerationContext {
  concurrentTracks: ConcurrentTrackInfo[];
  chordProgression: ChordProgressionWithTiming;
}

/**
 * A complete generation version with all metadata
 */
export interface GenerationVersion {
  id: string;                    // UUID
  trackId: string;               // Parent track ID
  versionNumber: number;         // 1-indexed version number

  // Generation inputs
  prompt: string;                // User's text prompt
  generationParams: GenerationParams;

  // Generation outputs
  midiData: ClipSpec;            // Complete MIDI as JSON ClipSpec
  midiHash: string;              // Hash for change detection

  // Plugin state at generation time
  presetCategory: string | null; // Selected Surge XT category
  rfxchainPath: string | null;   // RFX chain file path

  // Generation context
  generationContext: GenerationContext;

  // Metadata
  createdAt: Date;
  isCurrent: boolean;            // True for the currently active version
}

/**
 * Minimal version info for UI display
 */
export interface GenerationVersionSummary {
  id: string;
  versionNumber: number;
  prompt: string;
  presetCategory: string | null;
  createdAt: Date;
  isCurrent: boolean;
  noteCount: number;             // Derived from midiData.notes.length
}

/**
 * Request to tweak an existing generation
 */
export interface TweakGenerationRequest {
  trackId: string;
  currentVersionNumber: number;
  modificationRequest: string;   // "make it busier", "remove notes in bar 2", etc.
}

/**
 * Type guard to validate ClipSpec
 */
export function isValidClipSpec(data: unknown): data is ClipSpec {
  if (typeof data !== 'object' || data === null) {
    return false;
  }

  const spec = data as ClipSpec;

  return (
    spec.meta !== undefined &&
    typeof spec.meta === 'object' &&
    Array.isArray(spec.notes) &&
    spec.notes.every(note =>
      typeof note.start_qn === 'number' &&
      typeof note.dur_qn === 'number' &&
      typeof note.pitch === 'number' &&
      typeof note.vel === 'number'
    )
  );
}

/**
 * Type guard to validate GenerationContext
 */
export function isValidGenerationContext(data: unknown): data is GenerationContext {
  if (typeof data !== 'object' || data === null) {
    return false;
  }

  const context = data as GenerationContext;

  return (
    Array.isArray(context.concurrentTracks) &&
    context.chordProgression !== undefined &&
    typeof context.chordProgression === 'object'
  );
}

/**
 * Validation result
 */
export type ValidationResult<T, E = string> =
  | { ok: true; value: T }
  | { ok: false; error: E };

/**
 * Validate and parse generation version from database row
 */
export function parseGenerationVersion(row: {
  id: string;
  track_id: string;
  version_number: number;
  prompt: string;
  generation_params: string;
  midi_data: string;
  midi_hash: string;
  preset_category: string | null;
  rfxchain_path: string | null;
  generation_context: string;
  created_at: string;
  is_current: number;
}): ValidationResult<GenerationVersion> {
  try {
    // Parse JSON fields
    const generationParams: GenerationParams = JSON.parse(row.generation_params || '{}');
    const midiData: ClipSpec = JSON.parse(row.midi_data);
    const generationContext: GenerationContext = JSON.parse(row.generation_context || '{"concurrentTracks":[],"chordProgression":{"key":{"tonic":"C","mode":"major"},"chordsWithTiming":[]}}');

    // Validate required fields
    if (!isValidClipSpec(midiData)) {
      return { ok: false, error: 'Invalid MIDI data in generation version' };
    }

    if (!isValidGenerationContext(generationContext)) {
      return { ok: false, error: 'Invalid generation context' };
    }

    const version: GenerationVersion = {
      id: row.id,
      trackId: row.track_id,
      versionNumber: row.version_number,
      prompt: row.prompt,
      generationParams,
      midiData,
      midiHash: row.midi_hash,
      presetCategory: row.preset_category,
      rfxchainPath: row.rfxchain_path,
      generationContext,
      createdAt: new Date(row.created_at),
      isCurrent: row.is_current === 1
    };

    return { ok: true, value: version };
  } catch (error) {
    return {
      ok: false,
      error: `Failed to parse generation version: ${error instanceof Error ? error.message : String(error)}`
    };
  }
}
