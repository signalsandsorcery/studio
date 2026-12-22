import type { CoreSceneContractView } from '../../shared/types/core-scene-contract';
/**
 * Loop Workstation Data Models
 *
 * These models represent the simplified Loop Workstation paradigm where:
 * - Each text prompt maps to one locked track
 * - All loops are fixed at 8 bars
 * - A global chord progression unifies all tracks
 */

import { v4 as uuidv4 } from 'uuid';
import type { MusicRole, InstrumentType } from '../constants/instrument-classification';
import { generateIntelligentKeyAndChords } from '../services/intelligent-key-selection';
import { tryParseTimeSignature } from '../../shared/utils/time-signature';
import type { AudioTrack } from '../../shared/types/audio-track.types';

// Re-export for backward compatibility
export type { MusicRole, InstrumentType };
// Re-export AudioTrack types (Migration 009)
export type { AudioTrack, AudioTrackUI, AudioTrackFile, AudioTrackEngineBinding } from '../../shared/types/audio-track.types';
export { createAudioTrack } from '../../shared/types/audio-track.types';

// Type definitions
// Note: MusicRole is now imported from instrument-classification.ts
// This maintains backward compatibility while using the centralized source

export type ChordSymbol = string; // 'C:maj7' | 'A:min9' | 'F:sus4' etc.

export interface Key {
  tonic: string; // 'C' | 'C#' | 'D' | ... | 'B'
  mode: 'major' | 'minor' | 'dorian' | 'phrygian' | 'lydian' | 'mixolydian' | 'aeolian' | 'locrian' | 'blues' | 'chromatic' | 'none';
}

export interface MidiNote {
  pitch: number;      // MIDI note number (0-127)
  velocity: number;   // 0-127
  startTime: number;  // In beats (0-32 for 8 bars)
  duration: number;   // In beats
  channel: number;    // MIDI channel (0-15)
}

export interface TimeSignature {
  numerator: number;   // e.g., 4
  denominator: number; // e.g., 4
}

/**
 * Generation status for a scene
 * - null: Not yet generated (default)
 * - 'success': Generation completed successfully
 * - 'failed': Generation failed (see generationError for details)
 * - 'in_progress': Generation currently in progress
 */
export type SceneGenerationStatus = 'success' | 'failed' | 'in_progress' | null;

/**
 * Scene (formerly "Loop Section")
 *
 * Represents a musical scene with its own chord progression and tracks.
 * Implemented as engine folder tracks for organization.
 * Migration 005: Multi-scene support activated
 * Migration 024: Added generation status tracking
 */
export interface Scene {
  id: string;                       // UUID (matches loop_sections.id in database)
  name: string;                     // Scene identifier (6-char UUID prefix, e.g., "76b0bf")
  displayName?: string;             // User-editable display name (Migration 017)
  position: number;                 // Order in UI (0-based)
  color: string;                    // UI color (hex format, e.g., "#3B82F6")

  // Harmonic foundation - each scene has independent chord progression
  chordProgression: {
    id?: string;                    // chord_progressions.id if persisted
    key: Key;
    chords: ChordSymbol[];
    barsPerChord: number;
    locked: boolean;
    seed?: number;                  // For reproducible generation
  };

  // Scene layout
  bars: number;                     // Scene length in bars (default 4)
  startBar: number;                 // Timeline position (always 0 for multi-scene mode)

  // Engine binding
  engineFolderId: string | null;    // Engine folder track ID
  collapsed: boolean;               // Folder UI state

  // Generation status (Migration 024)
  generationStatus?: SceneGenerationStatus;  // Status of scene generation
  generationError?: string | null;            // Error message if generation failed
  generationAttemptedAt?: Date | null;        // Timestamp of last generation attempt
  generationCompletedAt?: Date | null;        // Timestamp when generation completed

  // Genre (Migration 037)
  genre?: string | null;                      // Genre extracted from contract prompt (null if not set)

  // Contract prompt (Migration 043)
  coreContract?: CoreSceneContractView;
  contractPrompt?: string | null;             // Original user prompt text (e.g., "slow dark jazz")

  // Extracted BPM (Migration 038)
  extractedBpm?: string | null;               // LLM-extracted BPM before global tempo override

  // Transition-as-scene (Migration 073)
  sceneType?: 'scene' | 'transition';         // 'transition' = a bridge scene (defaults to 'scene')
  transitionFromSceneId?: string | null;      // source scene id (when sceneType === 'transition')
  transitionToSceneId?: string | null;        // target scene id (when sceneType === 'transition')

  // Per-scene time signature (Migration 078)
  timeSignature?: string;                     // "N/D" (e.g. '4/4', '3/4', '6/8'); absent = '4/4'

  createdAt: Date;
}

// Main models

export interface LoopProject {
  id: string;          // UUID
  name: string;        // User-defined or auto
  createdAt: Date;
  updatedAt: Date;

  // Global musical context
  tempo: number;       // BPM (e.g., 120)
  timeSignature: TimeSignature;

  // Multi-scene support (Migration 005)
  // Each scene has independent chord progression and tracks
  scenes: Scene[];                   // All scenes in project
  activeSceneId: string | null;      // Currently active scene (for UI filtering and engine mute/unmute)

  // Migration 016: Target scene for right deck
  targetSceneId: string | null;      // Persisted target scene for right deck

  // Audio tracks for generated audio textures (Migration 009)
  audioTracks: AudioTrack[];         // Audio tracks with generated audio content

  // DEPRECATED: currentLoop is replaced by scenes array
  // MIGRATION 005: Still REQUIRED during migration period for backward compatibility
  // Will be removed in future migration when all code is updated to use scenes
  currentLoop: {
    chordProgression: {
      key: Key;
      chords: ChordSymbol[];
      barsPerChord: number;
      locked: boolean;
      seed?: number;
    };
    tracks: LoopTrack[];
    bars: number;
    startBar: number;
    bpm: number;
    timeSignature: TimeSignature;
  };


  // Version history
  snapshots: ProjectSnapshot[];
}

export interface LoopTrack {
  id: string;                    // UUID
  name?: string;                 // Track display name (optional, defaults to role)
  index: number;                 // Order in UI (0-based)
  sceneId?: string;              // Scene this track belongs to (Migration 005)
  transitionId?: string;         // Transition this track belongs to (Migration 013) - mutually exclusive with sceneId
  parentFolderGuid?: string;     // engine folder GUID containing this track (Migration 006)
  trackType?: 'synth' | 'audio'; // Track type: 'synth' for MIDI/synth, 'audio' for audio texture (Migration 010)

  // Timestamps
  createdAt?: Date;
  updatedAt?: Date;

  // Generation inputs
  prompt: string;                // "funky bass line with slap"
  role?: InstrumentType;          // Inferred instrument type: 'bass' | 'kicks' | 'lead' | etc.
  seed: number;                  // For reproducible generation

  // Generation parameters
  params: {
    bars: 8;                     // Fixed for MVP
    density: number;             // 0-1 (sparse to busy)
    humanize: number;            // 0-1 (rigid to loose)
    velocity: number;            // 0-1 (soft to hard)
    swing?: number;              // 0-1 (straight to swung)
  };

  // Current state - NOW VERSIONED
  // DEPRECATED: midiData is now stored in generation_versions table
  // This field remains for backward compatibility but should not be used for new code
  midiData?: {
    notes: MidiNote[];           // Generated MIDI
    hash: string;                // For change detection
    generatedAt: Date;
    generationTime: number;      // ms
  };

  // Generation versioning (NEW)
  currentGenerationVersion?: number;  // Current active version number
  presetCategory?: string;            // Surge XT preset category used for this track

  // Engine binding
  engineTrack?: {
    trackIndex: number;          // 0-based track position
    trackGuid: string | null;    // engine track GUID (null if not assigned yet)
    trackName: string;           // "[SAS] Bass"
    itemGuid?: string;           // Current MIDI item GUID
    trackPtr?: string;           // Track pointer for API calls
    locked: true;                // Always locked
  };

  // Plugin binding
  plugin: {
    type: 'surge-xt';            // Fixed for MVP
    preset?: string;             // Preset name
    piid?: string;               // Plugin instance ID for broker
    parameters?: Record<string, number>;
  };

  // Preset information (also stored at track level for easy access)
  presetName?: string;           // Current preset name

  // UI state
  ui: {
    color: string;               // Track color
    muted: boolean;
    soloed: boolean;
    volume: number;              // 0-1
    pan: number;                 // -1 to 1
    expanded: boolean;           // Show details
    generating: boolean;         // Show spinner
    generationProgress?: number; // 0-100, progress percentage during generation (persists across scene switches)
    error?: string;              // Error message if generation failed
    engineUnavailable?: boolean; // Track not found in engine - controls won't work
  };
}

export interface ProjectSnapshot {
  id: string;
  timestamp: Date;
  label?: string;                // "Before chord change"
  rppPath: string;               // Saved .RPP file location
  projectState: LoopProject;    // JSON snapshot
}

// Factory functions

/**
 * Generate a random BPM within a musically sensible range
 * Range: 70-140 BPM (covers most common tempos)
 * Weighted toward common tempos: 80-120 BPM
 */
function generateRandomBPM(): number {
  // Use weighted distribution favoring common tempos
  const roll = Math.random();

  if (roll < 0.6) {
    // 60% chance: Common range 85-115 BPM
    return Math.floor(85 + Math.random() * 30);
  } else if (roll < 0.85) {
    // 25% chance: Moderate range 70-85 or 115-130 BPM
    return Math.random() < 0.5
      ? Math.floor(70 + Math.random() * 15)
      : Math.floor(115 + Math.random() * 15);
  } else {
    // 15% chance: Extended range 60-70 or 130-150 BPM
    return Math.random() < 0.5
      ? Math.floor(60 + Math.random() * 10)
      : Math.floor(130 + Math.random() * 20);
  }
}

/**
 * Generate random key and chord progression for new projects.
 *
 * The chord array is the dense SLOT grid: 4 chords × one bar each, with
 * `slotsPerBar` (= the meter's numerator; 4 in 4/4) repeated entries per
 * bar. For 4/4 this emits the IDENTICAL 16-entry array the hand-unrolled
 * version always produced (pinned by test); 6/8 emits 24 entries.
 */
function generateRandomKeyAndChords(slotsPerBar: number = 4): { key: Key; chords: ChordSymbol[] } {
  const tonics = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const modes: Array<'major' | 'minor'> = ['major', 'minor'];

  // Pick random tonic and mode
  const tonic = tonics[Math.floor(Math.random() * tonics.length)];
  const mode = modes[Math.floor(Math.random() * modes.length)];

  // Generate appropriate chord progression based on key: pick a 4-chord
  // pattern, map degrees onto the scale, then repeat each chord across its
  // bar's slots.
  let barChords: ChordSymbol[];

  if (mode === 'major') {
    // Common major progressions with explicit scale degree mappings
    const progressionPatterns = [
      { qualities: ['maj7', 'min7', 'maj7', '7'], degrees: [0, 5, 3, 4] },      // I-vi-IV-V
      { qualities: ['maj7', 'maj7', '7', 'maj7'], degrees: [0, 3, 4, 3] },      // I-IV-V-IV
      { qualities: ['maj7', '7', 'min7', 'maj7'], degrees: [0, 4, 5, 3] },      // I-V-vi-IV
      { qualities: ['maj7', 'min7', 'min7', 'maj7'], degrees: [0, 5, 1, 4] },   // I-vi-ii-V
    ];
    const pattern = progressionPatterns[Math.floor(Math.random() * progressionPatterns.length)];

    // Map to actual chords based on tonic
    const majorScale = getMajorScaleChords(tonic);
    barChords = pattern.degrees.map(
      (degree, i) => `${majorScale[degree]}:${pattern.qualities[i]}`
    );
  } else {
    // Common minor progressions with explicit scale degree mappings
    const progressionPatterns = [
      { qualities: ['min7', 'maj7', 'maj7', 'maj7'], degrees: [0, 5, 2, 6] },   // i-VI-III-VII
      { qualities: ['min7', 'min7', 'maj7', 'maj7'], degrees: [0, 3, 6, 2] },   // i-iv-VII-III
      { qualities: ['min7', 'maj7', 'min7', '7'], degrees: [0, 5, 3, 4] },      // i-VI-iv-V
      { qualities: ['min7', 'maj7', 'maj7', 'min7'], degrees: [0, 5, 6, 3] },   // i-VI-VII-iv
    ];
    const pattern = progressionPatterns[Math.floor(Math.random() * progressionPatterns.length)];

    // Map to actual chords based on tonic
    const minorScale = getMinorScaleChords(tonic);
    barChords = pattern.degrees.map(
      (degree, i) => `${minorScale[degree]}:${pattern.qualities[i]}`
    );
  }

  const chords: ChordSymbol[] = barChords.flatMap((chord) =>
    Array(Math.max(1, slotsPerBar)).fill(chord) as ChordSymbol[]
  );

  return {
    key: { tonic, mode },
    chords
  };
}

/**
 * Get major scale chord roots
 */
function getMajorScaleChords(tonic: string): string[] {
  const notes = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const majorIntervals = [0, 2, 4, 5, 7, 9, 11]; // Major scale intervals
  const tonicIndex = notes.indexOf(tonic);
  return majorIntervals.map(interval => notes[(tonicIndex + interval) % 12]);
}

/**
 * Get minor scale chord roots
 */
function getMinorScaleChords(tonic: string): string[] {
  const notes = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const minorIntervals = [0, 2, 3, 5, 7, 8, 10]; // Natural minor scale intervals
  const tonicIndex = notes.indexOf(tonic);
  return minorIntervals.map(interval => notes[(tonicIndex + interval) % 12]);
}

/**
 * Create a new Scene with default properties
 *
 * @param name Scene name (e.g., "Intro", "Verse", "Chorus")
 * @param position Scene position in the project (0-based index)
 * @param projectId UUID of the parent project
 * @param previousScenes Optional array of previous scenes for intelligent key selection
 * @returns New Scene with intelligent key selection based on previous scenes
 *
 * Key Selection Logic:
 * - First scene (no previousScenes): Random key selection
 * - Subsequent scenes: Intelligent key selection based on musical relationships
 *   - 45% Same key as most recent scene
 *   - 30% Relative major/minor (most common key change in popular music)
 *   - 12% Dominant/Subdominant (circle of 5ths)
 *   - 5% Parallel major/minor
 *   - 5% Step modulation (half-step or whole-step up)
 *   - 3% Chromatic/distant relationships
 */
export function createScene(
  name: string,
  position: number,
  projectId: string,
  previousScenes?: Scene[],
  timeSignature: string = '4/4'
): Scene {
  const meter = tryParseTimeSignature(timeSignature);
  const effectiveTimeSignature = meter ? timeSignature : '4/4';
  const slotsPerBar = meter?.slotsPerBar ?? 4;

  // Intelligent key selection when previous scenes exist. Both paths honor
  // the scene meter's slot count (Migration 078, P6): the intelligent path
  // threads the meter through generateIntelligentKeyAndChords (default
  // 4 bars, default style), the random path takes slotsPerBar directly.
  // Identical output for 4/4 either way.
  // A scene an agent made has no key until it is described: only scenes with a key guide the choice. (Reading the
  // key of every previous scene threw on such a scene, and Add Scene then did nothing.)
  const keyed = (previousScenes ?? []).filter(scene => scene.chordProgression?.key);
  const { key, chords } = keyed.length > 0
    ? generateIntelligentKeyAndChords(keyed, 4, 'pop', effectiveTimeSignature)
    : generateRandomKeyAndChords(slotsPerBar);

  // Scene colors (cycling through a palette)
  const colors = ['#3B82F6', '#10B981', '#F59E0B', '#EF4444', '#8B5CF6', '#EC4899'];
  const color = colors[position % colors.length];

  return {
    id: uuidv4(),
    name,
    position,
    color,
    chordProgression: {
      key,
      chords,
      barsPerChord: 1,
      locked: false,
    },
    bars: 4,
    startBar: 0,
    // Meter (Migration 078): callers that know the ACTIVE scene (scene-chord
    // mixin / main-process createScene) pass its meter for inheritance —
    // this factory has no notion of "active", so the default stays '4/4'.
    timeSignature: effectiveTimeSignature,
    engineFolderId: null,
    collapsed: false,
    createdAt: new Date(),
  };
}

export function createLoopProject(name?: string): LoopProject {
  const projectId = uuidv4();
  const { key, chords } = generateRandomKeyAndChords();
  const randomBPM = generateRandomBPM();

  // Create default Scene 1 (Migration 005: Multi-scene support)
  const scene1Id = uuidv4();
  const scene1: Scene = {
    id: scene1Id,
    name: scene1Id, // Use full ID as scene name for engine consistency
    position: 0,
    color: '#3B82F6', // Blue
    chordProgression: {
      key,
      chords,
      barsPerChord: 1,
      locked: false,
    },
    bars: 4,
    startBar: 0,
    engineFolderId: null,
    collapsed: false,
    createdAt: new Date(),
  };

  return {
    id: projectId,
    name: name || `Loop Project ${new Date().toLocaleDateString()}`,
    createdAt: new Date(),
    updatedAt: new Date(),
    tempo: randomBPM,
    timeSignature: { numerator: 4, denominator: 4 },
    scenes: [scene1],
    activeSceneId: scene1.id,
    targetSceneId: null, // Migration 016: Target scene for right deck
    audioTracks: [], // Migration 009: Audio tracks
    // DEPRECATED: currentLoop for backward compatibility during migration
    // Initialize from scene1 to support legacy code
    currentLoop: {
      chordProgression: {
        key: scene1.chordProgression.key,
        chords: scene1.chordProgression.chords,
        barsPerChord: scene1.chordProgression.barsPerChord,
        locked: scene1.chordProgression.locked,
        seed: scene1.chordProgression.seed,
      },
      tracks: [],
      bars: 4,
      startBar: 0,
      bpm: randomBPM,
      timeSignature: { numerator: 4, denominator: 4 },
    },
    snapshots: [],
  };
}

export function createLoopTrack(prompt: string, index: number): LoopTrack {
  return {
    id: uuidv4(),
    index,
    prompt,
    seed: Math.floor(Math.random() * 1000000),
    params: {
      bars: 8,
      density: 0.5,
      humanize: 0.3,
      velocity: 0.7,
    },
    plugin: {
      type: 'surge-xt',
    },
    ui: {
      color: getTrackColor(index),
      muted: false,
      soloed: false,
      volume: 0.75,
      pan: 0,
      expanded: false,
      generating: false,
    },
  };
}

function getTrackColor(index: number): string {
  const colors = [
    '#FF6B6B', // Red
    '#4ECDC4', // Teal
    '#45B7D1', // Blue
    '#FFA07A', // Light Salmon
    '#98D8C8', // Mint
    '#F7DC6F', // Yellow
    '#BB8FCE', // Purple
    '#85C1E2', // Light Blue
  ];
  return colors[index % colors.length];
}

// Validation functions

export function validateLoopProject(project: any): project is LoopProject {
  return !!(
    project !== null &&
    project !== undefined &&
    typeof project === 'object' &&
    typeof project.id === 'string' &&
    typeof project.name === 'string' &&
    typeof project.tempo === 'number' &&
    Array.isArray(project.scenes) &&
    (project.activeSceneId === null || typeof project.activeSceneId === 'string')
  );
}

export function validateLoopTrack(track: any): track is LoopTrack {
  return !!(
    track !== null &&
    track !== undefined &&
    typeof track === 'object' &&
    typeof track.id === 'string' &&
    typeof track.prompt === 'string' &&
    typeof track.index === 'number'
  );
}