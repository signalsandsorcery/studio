/** The edits an open set aside because a file they need was missing, as `project_set_aside_list` tells them. */
export interface SetAsideEdit {
  /** The edit's number in its set. */
  seq: number;
  /** When it was made (ms). */
  at: number;
  /** What it did, in the words of Undo. */
  what: string;
  canRestore: boolean;
  /** Why it stays aside, as the engine's word and as a sentence; neither when it can come back. */
  why?: string;
  reason?: string;
  /** Edits of the same set it was built on: it comes back with them, or not at all. */
  needs: number[];
}

/** What one open set aside. */
export interface SetAsideSet {
  saved: string;
  edits: SetAsideEdit[];
  /** Edits so old that the history cannot tell any more whether they are aside. */
  forgotten: number;
}

export type SetAsideList = {
  sets: SetAsideSet[];
  /** Saved sets that could not be read. */
  unread: number;
  /** False: the project is read-only, so nothing can come back. */
  writable: boolean;
  /** How many edits can come back. */
  restorable: number;
};

export type SetAsideRestored = { restored: number[]; kept: Array<{ seq: number; why: string; reason: string }> };

/** `picked` with `seq` in it or out of it: an edit takes along what it was built on, and leaves with it. */
export function pickEdit(edits: readonly SetAsideEdit[], picked: ReadonlySet<number>, seq: number, on: boolean): Set<number> {
  const out = new Set(picked);
  const todo = [seq];
  const seen = new Set<number>();
  for (let at = todo.pop(); at !== undefined; at = todo.pop()) {
    if (seen.has(at)) continue;
    seen.add(at);
    if (on) out.add(at);
    else out.delete(at);
    for (const e of edits) {
      if (on && e.seq === at) todo.push(...e.needs);
      if (!on && e.needs.includes(at)) todo.push(e.seq);
    }
  }
  return out;
}
