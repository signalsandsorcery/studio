/**
 * MIDI Type Definitions (shared)
 *
 * Used by both main process tools and services.
 */

// Basic MIDI note structure
export interface Note {
  start_qn: number;      // Start time in quarter notes
  dur_qn: number;        // Duration in quarter notes
  pitch: number;         // MIDI pitch (0-127)
  vel: number;           // Velocity (1-127)
  chan?: number;         // MIDI channel (0-15)
  /**
   * 303-style slide: this note deliberately rings into the NEXT note
   * (legato overlap → mono/portamento synths glide between the pitches).
   * Generation-pipeline metadata only: overlap-removal passes preserve the
   * overlap instead of trimming it, and the OVERLAP ITSELF is the wire
   * representation — the engine/persistence layers never see this flag.
   */
  slide?: boolean;
}

// Control Change event
export interface CC {
  start_qn: number;      // Position in quarter notes
  chan?: number;         // MIDI channel
  cc: number;            // CC number (0-127)
  val: number;           // CC value (0-127)
}

// Pitch Bend event
export interface PitchBend {
  start_qn: number;      // Position in quarter notes
  val: number;           // Pitch bend value (0-16383, 8192=center)
  chan?: number;         // MIDI channel
}

// Musical role — alias for the canonical InstrumentType taxonomy minus the
// `unclassified` sentinel. Narrowed here (SDK 2.0.0) from a legacy union that
// included `melody`, `harmony`, `arpeggio`, `ostinato`. Those values are now
// canonicalized per this mapping (applied at call sites): melody → lead,
// harmony → keys, arpeggio → arp, ostinato → arp, pad → pads, percussion → perc.
// See src/music-engine/constants/instrument-classification.ts for the single
// source of truth.
import type { InstrumentType } from '../../music-engine/constants/instrument-classification';
export type Role = Exclude<InstrumentType, 'unclassified'>;

// Key names
export type Key = 'C' | 'C#' | 'Db' | 'D' | 'D#' | 'Eb' | 'E' | 'F' |
                  'F#' | 'Gb' | 'G' | 'G#' | 'Ab' | 'A' | 'A#' | 'Bb' | 'B';

// Mode types
export type Mode = 'major' | 'minor' | 'dorian' | 'phrygian' | 'lydian' |
                   'mixolydian' | 'aeolian' | 'locrian' | 'harmonic_minor' |
                   'melodic_minor' | 'blues' | 'pentatonic_major' | 'pentatonic_minor';

// Quantization grid values
export type QuantizeGrid = '1/1' | '1/2' | '1/4' | '1/8' | '1/12' | '1/16' |
                           '1/24' | '1/32' | '1/64' | '1/4T' | '1/8T' |
                           '1/16T' | '1/32T';

// Complete MIDI clip specification
export interface ClipSpec {
  meta: {
    role: Role;
    key: Key;
    mode: Mode;
    bars: number;
    time_signature: string;
    swing: number;
    seed?: number;
  };
  constraints?: {
    register?: [number, number];
    density?: number;
    allow_nondiatonic?: boolean;
    quantize_grid?: QuantizeGrid;
    humanize?: number;
  };
  notes: Note[];
  cc?: CC[];
  pitch_bend?: PitchBend[];
  generation_metadata?: {
    timestamp: number;
    model?: string;
    prompt?: string;
    revision?: number;
  };
}

// Generation request structure
export interface GenerationRequest {
  role: Role | string;
  key?: Key;
  mode?: Mode;
  bars?: number;
  density?: number;
  register?: [number, number];
  swing?: number;
  quantizeGrid?: string;
  humanize?: number;
  allowNondiatonic?: boolean;
  style?: string;
  context?: string;
  /**
   * Scene meter "N/D" (Migration 078). Resolved by the caller (explicit
   * param if parse-legal, else the scene's stored meter, else '4/4');
   * absent → 4/4 everywhere downstream.
   */
  timeSignature?: string;
}

// Generation result structure
export interface GenerationResult {
  success: boolean;
  spec?: ClipSpec;
  plan?: string;
  errors?: string[];
  repairAttempts?: number;
  /** Why the AI service refused, when it did; `errors` holds the words. */
  refused?: import('./ai-refusal.types').AiRefusal;
}
