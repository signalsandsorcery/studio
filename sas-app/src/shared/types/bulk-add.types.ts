/**
 * Bulk Add Types
 *
 * Type definitions for the bulk track generation feature that creates
 * 4-12 genre-appropriate tracks with presets and MIDI in one operation.
 */

/**
 * A single track planned by the LLM for bulk generation
 */
export interface BulkAddTrackPlan {
  /** Instrument role (bass, keys, lead, kicks, etc.) */
  role: string;
  /** Colorful genre-appropriate description for MIDI generation */
  description: string;
  /** Creation order (rhythm first, then harmony, then melody) */
  priority: number;
}

/**
 * Request to bulk-generate tracks for a scene
 */
export interface BulkAddRequest {
  /** Target scene ID */
  sceneId: string;
  /** Original user prompt text (e.g., "slow dark jazz") */
  contractPrompt: string;
  /** Genre extracted from contract prompt */
  genre: string | null;
  /** Musical key */
  key: { tonic: string; mode: string };
  /** Beat-level chord symbols (e.g., 16 entries for 4 bars) */
  chords: string[];
  /** Tempo in BPM */
  bpm: number;
  /** Scene length in bars */
  bars: number;
}

/**
 * Progress update during bulk generation
 */
export interface BulkAddProgress {
  /** Current phase of generation */
  phase: 'planning' | 'creating' | 'complete' | 'error';
  /** Index of current track being created (1-based) */
  currentTrack: number;
  /** Total number of tracks to create */
  totalTracks: number;
  /** Description of the track currently being created */
  currentTrackDescription: string;
  /** Human-readable status message */
  message: string;
  /** Scene this progress belongs to (for per-scene isolation) */
  sceneId: string;
}

/** Sent after LLM planning completes — renderer creates placeholder tracks */
export interface BulkAddPlannedEvent {
  plans: BulkAddTrackPlan[];
  /** Scene this event belongs to (for per-scene isolation) */
  sceneId: string;
}

/** Sent per-track as it progresses through creation + MIDI generation */
export interface BulkAddTrackUpdateEvent {
  /** Index in the plans array (0-based) */
  planIndex: number;
  /** Current status */
  status: 'creating' | 'completed' | 'failed';
  /** Populated on 'completed' — the real track data */
  trackData?: {
    trackId: string;
    trackGuid: string;
    trackName: string;
    role: string;
    prompt: string;
    /** Database UUID — used by renderer to enable per-track controls */
    dbTrackId?: string;
  };
  /** Error message on 'failed' */
  error?: string;
  /** Scene this event belongs to (for per-scene isolation) */
  sceneId: string;
}

/**
 * Result of bulk generation
 */
export interface BulkAddResult {
  /** Whether the overall operation succeeded */
  success: boolean;
  /** Number of tracks successfully created */
  tracksCreated: number;
  /** Number of tracks that failed */
  tracksFailed: number;
  /** Error messages for failed tracks */
  errors: string[];
}
