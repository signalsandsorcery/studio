/**
 * Contract Prompt Types
 *
 * Type definitions for the AI-powered contract prompt feature that allows users
 * to describe musical characteristics and have the LLM generate appropriate
 * BPM, key, and chord progression settings.
 */

import type { AiRefusal } from './ai-refusal.types';

/**
 * Valid musical styles that the chord generator supports
 */
export type ContractStyle =
  // Original styles
  | 'pop' | 'jazz' | 'blues' | 'electronic' | 'minimal'
  // Classical/Orchestral
  | 'classical' | 'impressionist' | 'modal'
  // Ethnic/World Music
  | 'flamenco' | 'bossanova' | 'reggae' | 'afrobeat' | 'arabic' | 'celtic' | 'balkan'
  // Electronic Sub-genres
  | 'dnb' | 'dubstep' | 'synthwave' | 'lofi' | 'psytrance' | 'deephouse' | 'industrial' | 'proghouse'
  // Other Western Genres
  | 'funk' | 'soul' | 'gospel' | 'country' | 'folk' | 'metal' | 'punk' | 'grunge' | 'disco';

/**
 * Valid note tonics for musical keys
 */
export type NoteTonic = 'C' | 'C#' | 'D' | 'D#' | 'E' | 'F' | 'F#' | 'G' | 'G#' | 'A' | 'A#' | 'B' | 'Db' | 'Eb' | 'Gb' | 'Ab' | 'Bb';

/**
 * Valid modes for musical keys
 */
export type KeyMode = 'major' | 'minor';

/**
 * Musical key structure
 */
export interface MusicalKey {
  tonic: NoteTonic;
  mode: KeyMode;
}

/**
 * Raw response structure from the LLM
 * The LLM is expected to return JSON matching this structure
 */
export interface ContractPromptLLMResponse {
  /** BPM between 60-180 */
  bpm: number;
  /** Key with tonic and mode, or null if undetermined */
  key: {
    tonic: string;
    mode: string;
  } | null;
  /** Musical style */
  style: string;
  /** Genre extracted from prompt (null if not confident) */
  genre: string | null;
}

/**
 * Validated parameters after processing LLM response
 */
export interface ContractParameters {
  /** BPM clamped to 60-180 range */
  bpm: number;
  /** Key (always present - random if LLM couldn't determine) */
  key: MusicalKey;
  /** Style defaulting to 'pop' if invalid */
  style: ContractStyle;
  /** Genre extracted from prompt (null if LLM was not confident) */
  genre: string | null;
  /** Chord progression as Roman numerals (e.g., ['I', 'V', 'vi', 'IV']) */
  progression?: string[];
  /** Raw extracted values for debugging/audit trail */
  extracted?: {
    key: string | null;
    progression: string | null;
    bpm: string | null;
    genre: string | null;
  };
}

/**
 * Request parameters for contract prompt generation
 */
export interface ContractPromptRequest {
  /** The user's natural language description of the desired music */
  prompt: string;
}

/**
 * Result of contract prompt generation
 */
export interface ContractPromptResult {
  /** Whether the operation succeeded */
  success: boolean;
  /** Error message if success is false */
  error?: string;
  /** Why the AI service refused, when it did; `error` holds the words. */
  refused?: AiRefusal;
  /** True when the LLM extraction failed and random defaults were used */
  usedDefaults?: boolean;
  /** The extracted/generated parameters */
  parameters?: ContractParameters;
  /** The generated chord progression (effectiveBars × 4 chords; one per beat) */
  chords?: string[];
  /** Genre extracted from prompt (null if LLM was not confident) */
  genre?: string | null;
  /**
   * Bar count actually used to size the chord progression.
   * Equals the LLM-extracted `bars` when present, otherwise the caller's
   * `bars` argument. Callers compare this against the scene's current bars
   * to decide whether to update `length_bars`.
   */
  effectiveBars?: 2 | 4 | 8 | 16;
  /**
   * Time signature the chord grid was expanded in (Migration 078) — the
   * LLM-extracted meter when the prompt TEXT named one and `meterAuthority`
   * allowed it (`'prompt'` + the promptMentionsTimeSignature gate),
   * otherwise the caller's meter. Callers compare this against the scene's
   * stored meter: differs + scene track-free → apply via
   * setSceneTimeSignature (BEFORE persisting the progression); differs +
   * scene locked → refuse with a validation_failed envelope naming both.
   */
  effectiveTimeSignature?: string;
}
