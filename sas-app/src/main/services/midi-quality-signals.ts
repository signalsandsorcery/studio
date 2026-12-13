/**
 * MIDI quality signals — derived metrics that let an agent decide
 * whether to iterate on a generated MIDI clip without listening.
 *
 * Pure functions; no I/O. Inputs are notes + role; outputs are
 * coarse-grained classes the agent can pattern-match on.
 *
 * Pulls together:
 *   - density_class: how busy is the part?
 *   - pitch_class_set: what scale degrees were used (coherence + key check)
 *   - coherence_warning: role/pitch mismatches (drums with melodic notes,
 *     bass above C5, etc.)
 *
 * These are heuristics, not ground truth. Agents should treat warnings
 * as nudges, not blockers.
 */

import type { Note } from '../../shared/types/midi-types';
import type { InstrumentType } from '../../music-engine/constants/instrument-classification';

// ---------------------------------------------------------------------------
// Density
// ---------------------------------------------------------------------------

export type DensityClass = 'silent' | 'sparse' | 'moderate' | 'busy' | 'dense';

/**
 * Coarse-grained "how busy is this part" classifier. Buckets are tuned
 * for typical 4-bar generation outputs:
 *   - silent:   0 notes per bar
 *   - sparse:   <2.0 notes/bar (long sustained notes, ambient pads)
 *   - moderate: 2.0-4.5 notes/bar (typical bass / lead / chord part)
 *   - busy:     4.5-9.0 notes/bar (active rhythm or arp)
 *   - dense:    >9.0 notes/bar (drum kit / fast arp / texture)
 *
 * Drums skew the buckets: a typical drum pattern is ~10-16 notes/bar.
 * Use `densityClass(noteCount, bars, role)` for role-aware buckets.
 */
export function densityClass(
  noteCount: number,
  bars: number,
  role?: InstrumentType
): DensityClass {
  if (bars <= 0 || noteCount === 0) return noteCount === 0 ? 'silent' : 'sparse';
  const notesPerBar = noteCount / bars;

  // Drums + percussion tolerate higher density before "dense" kicks in.
  const isPercussive = role === 'drums' || role === 'kicks' || role === 'snares' ||
    role === 'hats' || role === '808s' || role === 'perc' || role === 'cymbals';
  if (isPercussive) {
    if (notesPerBar < 2.0) return 'sparse';
    if (notesPerBar < 6.0) return 'moderate';
    if (notesPerBar < 16.0) return 'busy';
    return 'dense';
  }

  if (notesPerBar < 2.0) return 'sparse';
  if (notesPerBar < 4.5) return 'moderate';
  if (notesPerBar < 9.0) return 'busy';
  return 'dense';
}

// ---------------------------------------------------------------------------
// Pitch-class set
// ---------------------------------------------------------------------------

/**
 * Returns the unique set of pitch classes (0-11) used by the notes,
 * sorted. Useful for agent self-check: "is this in the requested key?"
 *
 * Drum-kit channel (chan 9) is excluded — those pitches are sample
 * triggers, not melodic information. The caller can decide whether to
 * include them by passing `{ includeDrumChannel: true }`.
 */
export function pitchClassSet(
  notes: ReadonlyArray<Note>,
  opts: { includeDrumChannel?: boolean } = {}
): number[] {
  const includeDrums = opts.includeDrumChannel ?? false;
  const set = new Set<number>();
  for (const n of notes) {
    if (!includeDrums && n.chan === 9) continue;
    if (typeof n.pitch !== 'number' || !Number.isFinite(n.pitch)) continue;
    set.add(((n.pitch % 12) + 12) % 12);
  }
  return Array.from(set).sort((a, b) => a - b);
}

// ---------------------------------------------------------------------------
// Coherence warnings
// ---------------------------------------------------------------------------

/**
 * Standard MIDI drum-map range (kick @ 35 → splash @ 81).
 * Pitches outside this range on a drum role suggest the model
 * hallucinated melodic notes onto a drum track.
 */
const GM_DRUM_PITCH_MIN = 35;
const GM_DRUM_PITCH_MAX = 81;

/**
 * Pitch ceiling for a bass role. Bass parts above C5 (MIDI 72) usually
 * indicate the LLM mis-routed a melody onto the bass track.
 */
const BASS_PITCH_CEILING = 72;

/**
 * Returns a one-line, agent-readable warning string when the notes
 * appear to mismatch the role. Returns `undefined` when nothing's wrong.
 *
 * Rules (start small, grow from real-world data):
 *   - drums + non-drum-mapped pitches (outside GM 35-81)
 *   - bass + pitches above C5
 *   - empty pitch_class_set with notes_generated > 0 (all on drum chan)
 *     when role isn't percussive — likely the wrong channel was used
 */
export function coherenceWarning(
  role: InstrumentType,
  notes: ReadonlyArray<Note>
): string | undefined {
  if (notes.length === 0) return undefined;

  const isDrumRole = role === 'drums' || role === 'kicks' || role === 'snares' ||
    role === 'hats' || role === '808s' || role === 'perc' || role === 'cymbals';

  if (isDrumRole) {
    const offMap = notes.filter(
      (n) => n.pitch < GM_DRUM_PITCH_MIN || n.pitch > GM_DRUM_PITCH_MAX
    ).length;
    if (offMap > notes.length / 4) {
      return `Drum role '${role}' has ${offMap}/${notes.length} notes outside GM drum map (35-81). Verify role assignment.`;
    }
    return undefined;
  }

  if (role === 'bass') {
    const tooHigh = notes.filter((n) => n.pitch > BASS_PITCH_CEILING).length;
    if (tooHigh > notes.length / 2) {
      return `Bass role has ${tooHigh}/${notes.length} notes above C5 (MIDI ${BASS_PITCH_CEILING}). May indicate a melody was generated onto the bass track.`;
    }
  }

  // All notes on drum channel but role isn't percussive
  const allOnDrumChan = notes.every((n) => n.chan === 9);
  if (allOnDrumChan) {
    return `Role '${role}' is melodic but every note is on drum channel 9. Likely a channel mis-routing.`;
  }

  return undefined;
}

// ---------------------------------------------------------------------------
// Aggregate
// ---------------------------------------------------------------------------

/**
 * Output shape — mirrors the `quality` field on `OperationResult.changes`.
 * See `src/shared/types/tool-result.ts`.
 */
export interface MidiQualityOutput {
  notes_generated: number;
  density_class: DensityClass;
  pitch_class_set: number[];
  repair_attempts: number;
  coherence_warning?: string;
}

export interface MidiQualityInput {
  notes: ReadonlyArray<Note>;
  bars: number;
  role: InstrumentType;
  /** Forwarded as-is — already counted upstream by `validateAndRepairClipSpec`. */
  repairAttempts: number;
}

/**
 * Aggregate every quality signal into the standard envelope shape.
 * Drop straight into `result.changes.quality`.
 */
export function midiQuality(input: MidiQualityInput): MidiQualityOutput {
  const out: MidiQualityOutput = {
    notes_generated: input.notes.length,
    density_class: densityClass(input.notes.length, input.bars, input.role),
    pitch_class_set: pitchClassSet(input.notes),
    repair_attempts: input.repairAttempts,
  };
  const warning = coherenceWarning(input.role, input.notes);
  if (warning) out.coherence_warning = warning;
  return out;
}
