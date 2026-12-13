/**
 * Type definitions for LLM-driven preset selection system
 *
 * This module defines the data structures for:
 * - Track preset state (what presets are loaded on a track)
 * - Preset slot state (individual FX slot details)
 * - Category selection (which categories to use)
 * - Request/Response types for the preset selection service
 */

/**
 * State of a single FX slot (synth, eq, distortion, delay, reverb, compression)
 */
export interface PresetSlotState {
  /** Category name (e.g., "Basses", "EQ", "Reverb") */
  category: string;

  /** Preset name (e.g., "Behemoth", "hiend") */
  preset_name: string;

  /** Relative path from SAS_Preset_Map (e.g., "Synths/SurgeXT-{version}/Basses/Behemoth.RfxChain") */
  rfxchain_path: string;

  /** Tags for semantic search (e.g., ["heavy", "sub", "dark", "aggressive"]) */
  tags: string[];

  /** How this preset was selected */
  selected_by: 'llm' | 'random' | 'user';

  /** Unix timestamp when this preset was loaded */
  timestamp: number;
}

/**
 * Complete state of all presets loaded on a track
 * Stored as JSON in database `tracks.preset_state` column
 *
 * IMPORTANT: Synth is ALWAYS required - FX without a synth is useless
 */
export interface TrackPresetState {
  /** Instrument/synth slot (physical index 0) - REQUIRED, never null */
  synth: PresetSlotState;

  /** EQ slot (physical index 1) - optional */
  eq: PresetSlotState | null;

  /** Distortion/saturation slot (physical index 2) - optional */
  distortion: PresetSlotState | null;

  /** Delay/echo slot (physical index 3) - optional */
  delay: PresetSlotState | null;

  /** Reverb/ambience slot (physical index 4) - optional */
  reverb: PresetSlotState | null;

  /** Compression/dynamics slot (physical index 5) - optional */
  compression: PresetSlotState | null;

  /** Most recent user prompt */
  last_prompt: string;

  /** History of all prompts for this track */
  prompt_history: string[];

  /** Version counter for undo support */
  version: number;

  /** Unix timestamp of last update */
  updated_at: number;
}

/**
 * Result of Phase 1 LLM call: Category selection for each slot
 *
 * IMPORTANT: Synth is ALWAYS required - FX without a synth is useless
 */
export interface CategorySelection {
  /** Synth category - REQUIRED, always populated */
  synth: string;

  /** EQ category or undefined to bypass */
  eq?: string;

  /** Distortion category or undefined to bypass */
  distortion?: string;

  /** Delay category or undefined to bypass */
  delay?: string;

  /** Reverb category or undefined to bypass */
  reverb?: string;

  /** Compression category or undefined to bypass */
  compression?: string;
}

/**
 * Request to select presets for a track
 */
export interface PresetSelectionRequest {
  /** User's natural language prompt */
  user_prompt: string;

  /** Database ID of the track */
  track_id: string;

  /** Current preset state for iterative changes (optional) */
  current_state?: TrackPresetState;
}

/**
 * Response from preset selection service
 */
export interface PresetSelectionResponse {
  /** New preset state after selection */
  new_state: TrackPresetState;

  /** List of changes made (for logging and UI feedback) */
  changes: Array<{
    slot: string;
    previous: PresetSlotState | null;
    new: PresetSlotState;
  }>;

  /** Token usage breakdown */
  token_usage: {
    phase1: number;  // Category selection
    phase2: number;  // Preset selection (all slots combined)
    total: number;   // Total tokens used
  };
}
