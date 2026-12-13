/**
 * S-255 (Steve, D-104) — the freeze-operation busy state, as main broadcasts it
 * (`freeze:operation`) and every Play surface reads it. One wording for the
 * Play button, the arranger's Play, the refusal toast and the tools' refusal.
 */

/** The machine code every refused Play carries while a freeze operation runs. */
export const FREEZE_IN_PROGRESS = 'FREEZE_IN_PROGRESS' as const;

/** One open operation's progress: item `current` of `total` is being worked on. */
export interface FreezeOperationProgress {
  /** What the operation freezes: a scene name, a track name, or "Freeze all". */
  label: string;
  /** 1-based index of the item in progress (0 before the first starts). */
  current: number;
  total: number;
  /** The item in progress (a track name, or a scene name for Freeze all). */
  item: string | null;
}

export interface FreezeOperationSnapshot {
  busy: boolean;
  /** The innermost open operation (a scene batch's tracks). */
  progress: FreezeOperationProgress | null;
  /** The outermost one when they nest (Freeze all: scene n of m); null otherwise. */
  outer: FreezeOperationProgress | null;
}

export const IDLE_FREEZE_OPERATION: FreezeOperationSnapshot = { busy: false, progress: null, outer: null };

/** "Freezing 2/3…" — with the scene count when Freeze all runs ("Freezing 2/3 (scene 1/4)…"). */
export function describeFreezeOperation(snapshot: FreezeOperationSnapshot): string {
  const p = snapshot.progress;
  if (!p || p.total <= 0) return 'Freezing…';
  const of = `${Math.max(1, Math.min(p.current, p.total))}/${p.total}`;
  const o = snapshot.outer;
  const scenes = o && o.total > 1 ? ` (scene ${Math.max(1, Math.min(o.current, o.total))}/${o.total})` : '';
  return `Freezing ${of}${scenes}…`;
}

/** The refused Play, in plain words: what is happening and when Play works again. */
export function freezePlayRefusalMessage(snapshot: FreezeOperationSnapshot): string {
  return `${describeFreezeOperation(snapshot)} Play is blocked until the freeze completes or fails.`;
}
