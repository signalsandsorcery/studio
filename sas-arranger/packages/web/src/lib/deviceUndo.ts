/**
 * Undo per device (S-197, D-081 point 7): this device undoes only ITS OWN
 * edits — an undo is the batch's inverse sent as new ops, never a rewind of
 * the shared history. Edits from the other device (remote batches) are not
 * undo entries here; they make an older entry skip any field they changed
 * since, so undoing your edit never clobbers your phone's (or the desktop's)
 * later change to the same field (`opFieldKeys`). Each entry holds the ops to
 * SEND for its step; once a step applies, its own inverse goes on the other
 * stack, so a redo reverses exactly what the undo did. Pure, tested.
 */
import { fieldKeysOverlap, opFieldKeys, type Op } from '@signalsandsorcery/arranger-contract';

interface Entry {
  label: string;
  send: Op[];
  /** Field keys other devices wrote AFTER this entry ("*" = unknown: everything). */
  later: string[];
}

/** One step to apply and push: the ops (already filtered), its labels, and how many ops were skipped. */
export interface UndoStep {
  /** The edit's own label ("Delete kick1"), for the opposite stack. */
  label: string;
  /** What the history shows ("Undo Delete kick1"). */
  title: string;
  ops: Op[];
  skipped: number;
}

const MAX_ENTRIES = 100;

export class DeviceUndo {
  private undos: Entry[] = [];
  private redos: Entry[] = [];

  /** This device made an edit (its exact inverse): the newest undo; redo clears. */
  record(label: string, inverse: Op[]): void {
    if (inverse.length === 0) return;
    this.undos.push({ label, send: inverse, later: [] });
    if (this.undos.length > MAX_ENTRIES) this.undos.shift();
    this.redos = [];
  }

  /**
   * Another device's batch arrived (null: it did, but its ops are unknown —
   * every field counts as changed). Entries keep their place; their steps
   * will skip those fields.
   */
  remote(ops: Op[] | null): void {
    const keys = ops === null ? ['*'] : ops.flatMap(opFieldKeys);
    if (keys.length === 0) return;
    for (const entry of [...this.undos, ...this.redos]) entry.later.push(...keys);
  }

  canUndo(): boolean {
    return this.undos.length > 0;
  }

  canRedo(): boolean {
    return this.redos.length > 0;
  }

  /** The next undo step (taken off the stack); hand back its inverse with `undone`. */
  undo(): UndoStep | null {
    const entry = this.undos.pop();
    return entry ? step(entry, 'Undo') : null;
  }

  /** The undo applied: its inverse is the next redo. */
  undone(label: string, inverse: Op[]): void {
    if (inverse.length > 0) this.redos.push({ label, send: inverse, later: [] });
  }

  /** The next redo step (taken off the stack); hand back its inverse with `redone`. */
  redo(): UndoStep | null {
    const entry = this.redos.pop();
    return entry ? step(entry, 'Redo') : null;
  }

  /** The redo applied: its inverse is the next undo (redo history stays). */
  redone(label: string, inverse: Op[]): void {
    if (inverse.length > 0) this.undos.push({ label, send: inverse, later: [] });
  }
}

function step(entry: Entry, verb: 'Undo' | 'Redo'): UndoStep {
  const ops = entry.later.length === 0 ? entry.send : entry.send.filter((op) => !fieldKeysOverlap(opFieldKeys(op), entry.later));
  return { label: entry.label, title: `${verb} ${entry.label}`, ops, skipped: entry.send.length - ops.length };
}
