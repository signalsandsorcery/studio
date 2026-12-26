/**
 * Deterministic conditional & probabilistic performance primitives (SAS-080).
 *
 * Allows generator plugins and playback hosts to express per-pass note
 * probabilities (`0..1`), Elektron-style `A:B` cycle triggers, and pass modes
 * (`'always' | 'first-pass' | 'on-exit-fill'`) without mutating `Math.random`.
 */
import type { PluginMidiNote } from '../types/plugin-sdk.types';

export type NoteTriggerMode = 'always' | 'first-pass' | 'on-exit-fill';

export interface PerformanceCycleCondition {
  /** 1-indexed pass within each cycle of `of` passes (`1..=of`). */
  pass: number;
  /** Total passes in the cycle (must be a positive integer). */
  of: number;
  /** When true, fires on every cycle pass except `pass`. */
  invert?: boolean;
}

export interface PassEvaluationContext {
  /** 0-based loop pass counter (0 = first pass). */
  loopPassIndex: number;
  /** True when the current pass is an exit/transition fill pass. */
  isExitFillPass?: boolean;
  /** Deterministic seed for probability rolls (default `0`). */
  seed?: number;
}

/** Deterministic 32-bit FNV/mix hash mapped to `[0, 1)`. */
function deterministicRoll(
  seed: number,
  loopPassIndex: number,
  noteIndex: number,
  pitch: number,
  startBeat: number,
): number {
  let h = 0x811c9dc5 ^ (seed | 0);
  const mix = (v: number): void => {
    h ^= v | 0;
    h = Math.imul(h, 0x01000193);
  };
  mix(loopPassIndex);
  mix(noteIndex);
  mix(pitch);
  mix(Math.round(startBeat * 960));
  // Final avalanche (Murmur3 fmix32)
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/**
 * Decide whether `note` should trigger on the loop pass described by `ctx`.
 */
export function shouldTriggerNote(
  note: PluginMidiNote,
  ctx: PassEvaluationContext,
  noteIndex = 0,
): boolean {
  const passIndex = Math.max(0, Math.floor(ctx.loopPassIndex));
  const mode: NoteTriggerMode = note.triggerMode ?? 'always';
  if (mode === 'first-pass' && passIndex !== 0) return false;
  if (mode === 'on-exit-fill' && !ctx.isExitFillPass) return false;

  if (note.cycleCondition) {
    const { pass, of, invert } = note.cycleCondition;
    if (Number.isInteger(of) && of > 0 && Number.isInteger(pass) && pass >= 1 && pass <= of) {
      const matches = (passIndex % of) + 1 === pass;
      if (invert ? matches : !matches) return false;
    }
  }

  if (note.probability !== undefined) {
    const p = Math.max(0, Math.min(1, note.probability));
    if (p <= 0) return false;
    if (p < 1) {
      const roll = deterministicRoll(ctx.seed ?? 0, passIndex, noteIndex, note.pitch, note.startBeat);
      if (roll >= p) return false;
    }
  }

  return true;
}

/**
 * Filter a note list to the notes that trigger on `ctx`'s loop pass.
 */
export function evaluateNotesForPass(
  notes: readonly PluginMidiNote[],
  ctx: PassEvaluationContext,
): PluginMidiNote[] {
  const out: PluginMidiNote[] = [];
  for (let i = 0; i < notes.length; i += 1) {
    const note = notes[i];
    if (shouldTriggerNote(note, ctx, i)) {
      out.push(note);
    }
  }
  return out;
}
