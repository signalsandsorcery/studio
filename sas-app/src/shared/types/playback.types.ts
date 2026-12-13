/**
 * Playback Rule Engine Type Definitions
 *
 * Types for the centralized playback rule engine that manages:
 * - Deck mutual exclusivity (both decks share one stereo output)
 * - Scene/transition mutual exclusivity per deck
 * - Solo/mute deck context gating
 */

import type { DeckId } from './deck.types';

/**
 * Type of content that can be active on a deck
 */
export type DeckContentType = 'scene' | 'transition' | 'none';

/**
 * Active content identifier for a deck.
 * Represents which scene or transition is currently "in focus" on this deck.
 */
export interface ActiveContent {
  /** Type of content */
  type: DeckContentType;
  /** Scene ID if type is 'scene', transition ID if type is 'transition', null if 'none' */
  contentId: string | null;
  /** Engine track IDs belonging to this content (for mute/unmute operations) */
  trackIds: string[];
}

/**
 * Per-deck playback state tracked by the rule engine
 */
export interface DeckPlaybackState {
  /** Engine deck ID */
  deckId: DeckId;
  /** Whether this deck is currently playing */
  isPlaying: boolean;
  /** Currently active content on this deck */
  activeContent: ActiveContent;
}

/**
 * Result of a playback operation (play/stop)
 */
export interface PlaybackOperationResult {
  /** Whether the operation succeeded */
  success: boolean;
  /** Error message if failed */
  error?: string;
  /** Decks that were stopped due to mutual exclusivity */
  stoppedDecks?: DeckId[];
  /** Track IDs that were muted as part of this operation */
  mutedTracks?: string[];
  /** Track IDs that were unmuted as part of this operation */
  unmutedTracks?: string[];
}

/**
 * Result of a track control operation (mute/solo)
 */
export interface TrackControlResult {
  /** Whether the operation succeeded */
  success: boolean;
  /** Error message if failed */
  error?: string;
  /** Whether the operation was blocked due to deck context rules */
  blocked?: boolean;
  /** Reason for blocking (user-friendly message) */
  blockReason?: string;
}

/**
 * The deck that plays the project's own scenes (activated in place via
 * `activateScene`). loop-b plays a baked clone through SimpleLoopPlayer, so
 * scene activation only ever applies to this deck. Both decks share the one
 * stereo output and are always mutually exclusive.
 */
export const LIVE_SCENE_DECK: DeckId = 'loop-a';

/**
 * Create an empty active content object
 */
export function createEmptyActiveContent(): ActiveContent {
  return {
    type: 'none',
    contentId: null,
    trackIds: [],
  };
}

/**
 * Create a default deck playback state
 */
export function createDefaultDeckState(deckId: DeckId): DeckPlaybackState {
  return {
    deckId,
    isPlaying: false,
    activeContent: createEmptyActiveContent(),
  };
}
