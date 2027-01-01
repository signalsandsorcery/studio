/**
 * MIDI Clip Specification Schema
 * Defines the structure for MIDI generation requests and responses
 */

import { z } from 'zod';
import { LLM_PROMPT_ROLES_TUPLE } from '../../../music-engine/constants/instrument-classification';

// Individual note definition
export const NoteSchema = z.object({
  start_qn: z.number().nonnegative().describe('Start position in quarter notes'),
  dur_qn: z.number().positive().describe('Duration in quarter notes'),
  pitch: z.number().int().min(0).max(127).describe('MIDI pitch (0-127)'),
  vel: z.number().int().min(1).max(127).default(96).describe('Velocity (1-127)'),
  chan: z.number().int().min(0).max(15).default(0).describe('MIDI channel (0-15)'),
  slide: z.boolean().optional().describe('303-style slide: let this note overlap into the next (mono/portamento glide); overlap-removal preserves it')
});

// Control Change event
export const CCSchema = z.object({
  start_qn: z.number().nonnegative().describe('Position in quarter notes'),
  cc: z.number().int().min(0).max(127).describe('CC number'),
  val: z.number().int().min(0).max(127).describe('CC value'),
  chan: z.number().int().min(0).max(15).default(0).describe('MIDI channel')
});

// Pitch Bend event
export const PitchBendSchema = z.object({
  start_qn: z.number().nonnegative().describe('Position in quarter notes'),
  val: z.number().int().min(0).max(16383).describe('Pitch bend value (8192=center)'),
  chan: z.number().int().min(0).max(15).default(0).describe('MIDI channel')
});

// Program Change event
export const ProgramChangeSchema = z.object({
  prog: z.number().int().min(0).max(127).describe('Program number'),
  bank_msb: z.number().int().min(0).max(127).default(0).describe('Bank MSB'),
  bank_lsb: z.number().int().min(0).max(127).default(0).describe('Bank LSB'),
  chan: z.number().int().min(0).max(15).default(0).describe('MIDI channel')
}).nullable().optional();

// Key names
export const KeySchema = z.enum([
  'C', 'C#', 'Db', 'D', 'D#', 'Eb', 'E', 'F', 
  'F#', 'Gb', 'G', 'G#', 'Ab', 'A', 'A#', 'Bb', 'B'
]);

// Mode types
export const ModeSchema = z.enum([
  'major', 'minor', 'dorian', 'phrygian', 'lydian', 
  'mixolydian', 'aeolian', 'locrian', 'harmonic_minor', 
  'melodic_minor', 'blues', 'pentatonic_major', 'pentatonic_minor'
]);

// Quantization grid values
export const QuantizeGridSchema = z.enum([
  '1/1', '1/2', '1/4', '1/8', '1/12', '1/16', '1/24', '1/32', '1/64',
  '1/4T', '1/8T', '1/16T', '1/32T' // Triplet values
]);

// Musical role — canonical InstrumentType taxonomy minus the 'unclassified'
// sentinel. See src/music-engine/constants/instrument-classification.ts (single
// source of truth). Legacy values melody/harmony/arpeggio/ostinato/pad/percussion
// are mapped to canonical by callers before parse; see Role in midi-types.ts.
export const RoleSchema = z.enum(LLM_PROMPT_ROLES_TUPLE);

// Complete MIDI Clip Specification
export const ClipSpecSchema = z.object({
  meta: z.object({
    role: RoleSchema.describe('Musical role of the clip'),
    key: KeySchema.describe('Musical key'),
    mode: ModeSchema.describe('Musical mode or scale'),
    bars: z.number().int().positive().describe('Length in bars'),
    time_signature: z.literal('from_project').default('from_project'),
    swing: z.number().min(0).max(100).default(0).describe('Swing percentage'),
    seed: z.number().optional().describe('Random seed for reproducibility')
  }),
  
  constraints: z.object({
    register: z.tuple([z.number().int().min(0).max(127), z.number().int().min(0).max(127)])
      .optional()
      .describe('MIDI pitch range [min, max]'),
    density: z.number().int().min(1).max(5).default(3).describe('Note density (1=sparse, 5=busy)'),
    allow_nondiatonic: z.boolean().default(false).describe('Allow notes outside the scale'),
    quantize_grid: QuantizeGridSchema.default('1/16').describe('Quantization grid'),
    humanize: z.number().min(0).max(100).default(10).describe('Humanization amount (0-100%)')
  // Written out: zod 4 takes a default as it is and does not fill in the ones inside.
  }).default({ density: 3, allow_nondiatonic: false, quantize_grid: '1/16', humanize: 10 }),
  
  notes: z.array(NoteSchema).default([]).describe('Note events'),
  cc: z.array(CCSchema).optional().describe('Control change events'),
  pitch_bend: z.array(PitchBendSchema).optional().describe('Pitch bend events'),
  program_change: ProgramChangeSchema.describe('Program change event'),
  
  // Additional metadata for tracking
  generation_metadata: z.object({
    timestamp: z.number().describe('Generation timestamp'),
    model: z.string().optional().describe('Model used for generation'),
    prompt: z.string().optional().describe('Original prompt'),
    revision: z.number().default(0).describe('Revision number')
  }).optional()
});

// Type exports
export type Note = z.infer<typeof NoteSchema>;
export type CC = z.infer<typeof CCSchema>;
export type PitchBend = z.infer<typeof PitchBendSchema>;
export type ProgramChange = z.infer<typeof ProgramChangeSchema>;
export type ClipSpec = z.infer<typeof ClipSpecSchema>;
export type Key = z.infer<typeof KeySchema>;
export type Mode = z.infer<typeof ModeSchema>;
export type Role = z.infer<typeof RoleSchema>;
export type QuantizeGrid = z.infer<typeof QuantizeGridSchema>;

// Validation utilities
export function validateClipSpec(spec: unknown): { 
  valid: boolean; 
  data?: ClipSpec; 
  errors?: z.ZodError 
} {
  try {
    const data = ClipSpecSchema.parse(spec);
    return { valid: true, data };
  } catch (error) {
    if (error instanceof z.ZodError) {
      return { valid: false, errors: error };
    }
    throw error;
  }
}

// Helper to get human-readable validation errors
export function getValidationErrors(errors: z.ZodError): string[] {
  return errors.issues.map(err => {
    const path = err.path.join('.');
    return `${path}: ${err.message}`;
  });
}