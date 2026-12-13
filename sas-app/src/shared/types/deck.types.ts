/**
 * Deck Types - Multi-Deck Audio System Type Definitions
 *
 * Defines TypeScript types for the multi-deck DJ system with
 * independent loop lengths and timing.
 */

import type { ChannelPair } from './audio-routing.types';

/**
 * Deck identifier - 2 loop decks
 */
export type DeckId = 'loop-a' | 'loop-b';

/**
 * Legacy deck identifier for UI (maps to engine IDs)
 */
export type UIDeckId = 'left' | 'right';

/**
 * Map UI deck IDs to engine deck IDs
 */
export function uiDeckIdToEngineId(uiDeckId: UIDeckId): DeckId {
  switch (uiDeckId) {
    case 'left':
      return 'loop-a';
    case 'right':
      return 'loop-b';
  }
}

/**
 * Map engine deck IDs to UI deck IDs
 */
export function engineIdToUIDeckId(engineId: DeckId): UIDeckId {
  switch (engineId) {
    case 'loop-a':
      return 'left';
    case 'loop-b':
      return 'right';
  }
}

/**
 * Deck type - Loop (continuous)
 */
export type DeckType = 'loop';

/**
 * Valid loop lengths in bars
 */
export type LoopBars = 2 | 4 | 8 | 16;

/**
 * Quantize mode for clip launching
 */
export type QuantizeMode = 'none' | 'beat' | 'bar' | '2bar' | '4bar';

/**
 * Phase information for a deck (position within current loop)
 */
export interface DeckPhase {
  /** Phase 0.0 to 1.0 within the loop */
  phase: number;
  /** Current bar within the loop (1-based) */
  currentBar: number;
  /** Current beat within the bar (1-based) */
  currentBeat: number;
  /** Number of completed loops */
  loopCount: number;
  /** Engine timestamp for sync verification */
  timestamp?: number;
}

/**
 * Deck state from the C++ engine
 */
export interface DeckState {
  /** BPM for this deck */
  bpm: number;
  /** Time signature numerator */
  timeSigNumerator: number;
  /** Time signature denominator */
  timeSigDenominator: number;
  /** Loop length in bars */
  loopBars: number;
  /** Loop length in seconds */
  loopLengthSeconds: number;
  /** Current phase 0.0 to 1.0 */
  phase: number;
  /** Whether deck is playing */
  isPlaying: boolean;
  /** Whether deck is muted */
  isMuted: boolean;
  /** Number of completed loops */
  loopCount: number;
  /** Current bar within loop */
  currentBar: number;
  /** Current beat within bar */
  currentBeat: number;
}

/**
 * Deck configuration for creating/updating a deck
 */
export interface DeckConfig {
  /** Unique deck identifier */
  id: DeckId;
  /** Deck type */
  type: DeckType;
  /** Display name */
  name: string;
  /** Output device ID (empty = default) */
  outputDeviceId: string | null;
  /** Loop length in bars */
  loopBars: LoopBars;
  /** Quantize mode for clip launching */
  quantizeMode: QuantizeMode;
  /** Output channel pair (for channel-pair routing) */
  outputChannelPair?: ChannelPair;
}

/**
 * Full deck info from C++ engine (includes state and track assignments)
 */
export interface DeckInfo {
  /** Deck ID */
  id: DeckId;
  /** Deck type */
  type: DeckType;
  /** Display name */
  name: string;
  /** Output device ID */
  outputDeviceId: string | null;
  /** Quantize mode */
  quantizeMode: QuantizeMode;
  /** Current state */
  state: DeckState;
  /** IDs of tracks assigned to this deck */
  trackIds: string[];
  /** Output channel pair (for channel-pair routing) */
  outputChannelPair?: ChannelPair;
}

/**
 * Deck loop boundary event from C++ engine
 */
export interface DeckLoopBoundaryEvent {
  /** Which deck fired the boundary */
  deckId: DeckId;
  /** Which loop just completed (0-based) */
  loopCount: number;
  /** Global transport time at boundary */
  boundaryTime: number;
  /** When next boundary occurs */
  nextBoundaryTime: number;
  /** Loop length in bars */
  loopBars: number;
  /** Current BPM */
  bpm: number;
  /**
   * Stream-time sample index produced by the audio device at the moment
   * the loop wrapped, captured in the audio thread. Pairs with
   * `boundaryHostTimeNs` so the recorder can split takes at the exact
   * recorder-sample that corresponds to this boundary. `-1` means the
   * audio-thread probe was unavailable (fallback to the 10ms timer
   * estimate; not sample-accurate).
   */
  boundaryAudioSamplePosition?: number;
  /**
   * Monotonic host-time (nanoseconds) at the audio block in which the
   * loop wrap was detected. Same clock as
   * the audio callback context's `hostTimeNs`. `-1` means the
   * audio-thread probe was unavailable.
   */
  boundaryHostTimeNs?: number;
}

/**
 * Deck phase update event (high-frequency for UI)
 */
export interface DeckPhaseUpdateEvent {
  /** Which deck */
  deckId: DeckId;
  /** Current phase 0.0 to 1.0 */
  phase: number;
  /** Current bar (1-based) */
  currentBar: number;
  /** Current beat (1-based) */
  currentBeat: number;
  /** Engine timestamp */
  timestamp: number;
}

/**
 * Result from deck list query
 */
export interface DeckListResult {
  /** All decks */
  decks: DeckInfo[];
  /** Global BPM */
  globalBPM: number;
}

/**
 * Default deck IDs as constants
 */
export const DECK_IDS = {
  LOOP_A: 'loop-a' as DeckId,
  LOOP_B: 'loop-b' as DeckId,
} as const;

/**
 * Default loop bars options
 */
export const LOOP_BARS_OPTIONS: readonly LoopBars[] = [2, 4, 8, 16] as const;

/**
 * Tuple form of LOOP_BARS_OPTIONS for use with z.enum / Zod literal validation.
 * Membership must equal LOOP_BARS_OPTIONS — keep them in sync.
 */
export const LOOP_BARS_TUPLE = [2, 4, 8, 16] as const;

/**
 * Default bar count for scene/transition rendering when not specified.
 * Used as fallback across rendering, performance playback, and MIDI generation.
 */
export const DEFAULT_BAR_COUNT: LoopBars = 4;

/**
 * Default quantize mode options
 */
export const QUANTIZE_MODE_OPTIONS: readonly QuantizeMode[] = [
  'none',
  'beat',
  'bar',
  '2bar',
  '4bar',
] as const;

// ============================================
// Clip Launcher Types (Native the legacy engine Clip Launcher)
// ============================================

/**
 * Launch quantization types for clip launcher (matches the legacy engine's LaunchQType)
 * More granular than QuantizeMode
 */
export type LaunchQuantisationType =
  | 'none'
  | 'bar'
  | 'twoBar'
  | 'fourBar'
  | 'eightBar'
  | 'beat'
  | 'half'
  | 'quarter'
  | 'eighth'
  | 'sixteenth'
  | 'thirtysecond';

/**
 * Default launch quantisation options
 */
export const LAUNCH_QUANTISATION_OPTIONS: readonly LaunchQuantisationType[] = [
  'none',
  'sixteenth',
  'eighth',
  'quarter',
  'half',
  'beat',
  'bar',
  'twoBar',
  'fourBar',
  'eightBar',
] as const;
