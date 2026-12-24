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
  /** @deprecated Lyria 3 does not natively support negative prompts; gateway may ignore this field */
  negative_prompt?: string;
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
}

/**
 * Response from Lyria 3 audio generation endpoint
 */
export interface AudioTextureResponse {
  audio_content: string;       // base64-encoded WAV
  mime_type: string;           // "audio/wav"
  duration_seconds: number;
  sample_rate: number;
  prompt_used: string;
  audio_usage_info: AudioUsageInfo;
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
