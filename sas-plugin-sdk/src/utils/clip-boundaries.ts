/**
 * Non-rectangular clip boundary helpers (SAS-078).
 *
 * Allows plugins and generators to represent pre-entry pickups (`startBeat < 0`)
 * and post-exit ringing tails (`startBeat + durationBeats > loopBeats` or
 * `startBeat >= loopBeats`) without breaking rectangular `[0, loopBeats]` callers.
 */
import type { PluginMidiNote } from '../types/plugin-sdk.types';

export type ClipBoundaryRole = 'cold' | 'entry' | 'cyclic' | 'exit-tail';

export interface ClipBoundaryWindow {
  /** Allowed pickup duration before beat 0, in quarter-note beats (>= 0). */
  preEntryBeats: number;
  /** Allowed ringing tail duration past `loopBeats`, in quarter-note beats (>= 0). */
  postExitTailBeats: number;
  /** Optional semantic role for transition-aware clip consumers. */
  boundaryRole?: ClipBoundaryRole;
}

export interface PartitionedClipNotes<T extends PluginMidiNote = PluginMidiNote> {
  /** Notes that begin before beat 0 (pickups / anacruses). */
  preEntry: T[];
  /** Notes that begin inside `[0, loopBeats)`. */
  body: T[];
  /** Notes that begin at or after `loopBeats` (post-exit tails). */
  postExitTail: T[];
}

function normalizeNonNegative(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return value;
}

/**
 * Partition clip notes into pre-entry pickups, core body notes, and post-exit tails
 * relative to `[0, loopBeats)`. Non-finite or negative `loopBeats` is treated as `0`.
 */
export function splitClipBoundaries<T extends PluginMidiNote>(
  notes: readonly T[],
  loopBeats: number,
): PartitionedClipNotes<T> {
  const safeLoop = normalizeNonNegative(loopBeats);
  const preEntry: T[] = [];
  const body: T[] = [];
  const postExitTail: T[] = [];

  for (const note of notes) {
    if (note.startBeat < 0) {
      preEntry.push(note);
    } else if (note.startBeat < safeLoop) {
      body.push(note);
    } else {
      postExitTail.push(note);
    }
  }

  return { preEntry, body, postExitTail };
}

/**
 * Clamp notes to `[-preEntryBeats, loopBeats + postExitTailBeats]`, dropping notes
 * that start outside the window or have non-positive duration, and trimming
 * `durationBeats` only at the upper boundary (`loopBeats + postExitTailBeats`).
 *
 * When `window` is omitted (or `{ preEntryBeats: 0, postExitTailBeats: 0 }`),
 * this preserves standard rectangular `[0, loopBeats]` clamping.
 */
export function clampNotesWithBoundary<T extends PluginMidiNote>(
  notes: readonly T[],
  loopBeats: number,
  window?: Partial<ClipBoundaryWindow>,
): T[] {
  const safeLoop = normalizeNonNegative(loopBeats);
  const preEntry = normalizeNonNegative(window?.preEntryBeats);
  const postExit = normalizeNonNegative(window?.postExitTailBeats);
  const minStart = -preEntry;
  const maxEnd = safeLoop + postExit;
  const out: T[] = [];

  for (const note of notes) {
    if (!Number.isFinite(note.startBeat) || !Number.isFinite(note.durationBeats)) {
      continue;
    }
    if (note.durationBeats <= 0) {
      continue;
    }
    if (note.startBeat < minStart || note.startBeat >= maxEnd) {
      continue;
    }
    const clampedDuration = Math.min(note.durationBeats, maxEnd - note.startBeat);
    if (clampedDuration <= 0) {
      continue;
    }
    out.push(
      clampedDuration === note.durationBeats
        ? note
        : { ...note, durationBeats: clampedDuration },
    );
  }

  return out;
}
