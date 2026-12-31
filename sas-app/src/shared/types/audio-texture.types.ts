/**
 * Types for Audio Texture generation feature
 * Used for Lyria 3 music generation via sas-gateway
 */

import type { AiRefusal } from './ai-refusal.types';
import type { CuePoints } from './audio-cue-points.types';

/**
 * Request payload for audio texture generation
 */
export interface AudioTextureRequest {
  bpm: number;
  key: string;
  chords: string[];
  description: string;
  bar_count?: number;
  time_sig?: string;
  /** @deprecated Lyria 3 ignores negative prompts; forwarded for Lyria 4 / compatibility. */
  negative_prompt?: string;
  generation?: 'clip' | 'song';
  instrumental?: boolean;
  chord_timeline?: Array<{ symbol: string; start_qn: number; end_qn: number }>;
  sections?: Array<{ label: string; bars: number }>;
}

/**
 * Audio usage tracking info returned with generation response
 */
export interface AudioUsageInfo {
  tier: string;
  tier_display_name: string;
  daily_used: number;
  daily_limit: number;
  daily_remaining: number;
  monthly_used: number;
  monthly_limit: number;
  monthly_remaining: number;
  daily_songs_used?: number | null;
  daily_song_limit?: number | null;
}

/**
 * Response from Lyria 3 / Lyria 4 audio generation endpoint
 */
export interface AudioTextureResponse {
  audio_content: string;       // base64-encoded WAV
  mime_type: string;           // "audio/wav"
  duration_seconds: number;
  sample_rate: number;
  prompt_used: string;
  audio_usage_info: AudioUsageInfo;
  generation?: 'clip' | 'song';
  model?: string | null;
  song_plan?: string | null;
  measured_seconds?: number | null;
  requested_seconds?: number | null;
}

/**
 * Result returned to renderer after generation and file save
 */
export interface AudioTextureResult {
  success: boolean;
  rawFilePath?: string;        // Path to raw_audio/ folder
  processedFilePath?: string;  // Path to processed_audio/ folder
  fileName?: string;
  error?: string;
  /** Why the AI service refused, when it did; `error` holds the words. */
  refused?: AiRefusal;
  audio_usage_info?: AudioUsageInfo;
  generation?: 'clip' | 'song';
  model?: string | null;
  songPlan?: string | null;
  promptUsed?: string | null;
  durationSeconds?: number;
  /**
   * Cue points sidecar from the audio tool `trim` command. Beats are
   * sample positions inside the **processed** WAV (the file at
   * `processedFilePath`). Null when processing was skipped or trim emitted
   * no usable detection data.
   */
  cuePoints?: CuePoints | null;
  /**
   * Same beats but in **raw**-file sample coordinates (the file at
   * `rawFilePath`). Used by the stems trim editor to render snap
   * targets across the un-trimmed waveform. Null on older processor
   * binaries that don't surface `input_beats`.
   */
  rawCuePoints?: CuePoints | null;
  /**
   * Sample offset of the auto-detected downbeat inside the raw file —
   * the start of the initial trim window. Null when detection was skipped.
   */
  inputStartSample?: number | null;
}
