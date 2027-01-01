/**
 * Writing one description's contract to a scene (#683 row 76): its key and chords, its genre and its prompt are
 * written whole or not at all. A scene never keeps a description's key without its genre and prompt.
 *
 * The Core takes the key, the chords and the genre as one batch (one undo step). The prompt is a data attachment, a
 * second write: when it is refused after the first step was taken, the first step is undone and the caller is told
 * once. Web saves the same two steps.
 */
export interface ContractWriteDoors {
  /**
   * The key and chords with the genre, or the genre alone when the scene keeps its chords: ONE undoable step.
   * Throws when it is refused. Answers whether anything was written (nothing written: nothing to undo).
   */
  music(): Promise<{ changed: boolean }>;
  /** The description's own text. */
  prompt(): Promise<{ success: boolean; error?: string } | undefined>;
  /** Undo of the last step, which is `music` when this runs. Answers whether it was undone. */
  undo(): Promise<boolean>;
  /** False once the request no longer owns the scene (the artist undid, the project is loading, the scene is gone). */
  current(): boolean;
}

export type ContractWriteResult =
  | { outcome: 'written' }
  /** The request stopped owning the scene on the way: it must not write, and it must not undo another's step. */
  | { outcome: 'superseded' }
  /** The prompt was refused. `undone` says the first step was taken back, so the scene holds no part of the contract. */
  | { outcome: 'refused'; error: string; undone: boolean };

export async function writeContractWhole(doors: ContractWriteDoors): Promise<ContractWriteResult> {
  const { changed } = await doors.music();
  if (!doors.current()) return { outcome: 'superseded' };
  let error: string;
  try {
    const saved = await doors.prompt();
    if (!doors.current()) return { outcome: 'superseded' };
    if (saved?.success === true) return { outcome: 'written' };
    error = saved?.error || 'The description of the scene was not saved.';
  } catch (refusal) {
    if (!doors.current()) return { outcome: 'superseded' };
    error = refusal instanceof Error ? refusal.message : String(refusal);
  }
  if (!changed) return { outcome: 'refused', error, undone: true };
  try {
    return { outcome: 'refused', error, undone: await doors.undo() };
  } catch {
    return { outcome: 'refused', error, undone: false };
  }
}
