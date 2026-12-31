
import { coreStepLabel } from './core-step-labels';
import { projectBindingService } from '../../music-engine/services/project-binding-service';
// S-487 (L5 S4, doc 12 §2.4): on a core project this stack is OFF; undo/redo are the core's intent.undo / intent.redo.
import { isCoreProjectOpen } from './core-project-state';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type UndoOp = 'track.remove' | 'track.clear' | 'scene.delete' | 'midi.generate';

/** Identifiers the engine applier needs to target a surgical resync. */
export interface UndoCtx {
  trackId?: string;
  sceneId?: string;
  /** Human label fragment, e.g. the track or scene display name. */
  name?: string;
}

/** A row-group within a delete-op subtree, parent-first for re-insert. */
interface RowGroup {
  table: string;
  idColumn: string;
  rows: Array<Record<string, unknown>>;
}

/** What to apply to the DB to reach a target (before- or after-) state. */
type RestoreAction =
  | {
      kind: 'modify';
      table: string;
      idColumn: string;
      id: unknown;
      values: Record<string, unknown>;
    }
  | {
      // Make a deleted subtree PRESENT again (undo of a delete).
      kind: 'present';
      groups: RowGroup[];
    }
  | {
      // Make a subtree ABSENT again (redo of a delete). Delete parents;
      // FK ON DELETE CASCADE removes children.
      kind: 'absent';
      deletes: Array<{ table: string; idColumn: string; ids: unknown[] }>;
    };

export interface UndoEntry {
  id: string;
  project_id: string;
  seq: number;
  op: UndoOp;
  label: string;
  affectedIds: UndoCtx;
  created_at: string;
  expires_at: string;
}

/** Opaque handle returned by `captureBefore`, passed to `finalize`/`abort`. */
export interface PendingUndo {
  token: string;
  op: UndoOp;
  ctx: UndoCtx;
  before: RestoreAction;
  /** Columns to re-read for the `after` snapshot of a modify op. */
  modifyColumns?: string[];
}

export interface UndoResult {
  ok: boolean;
  /** The label of the entry that was undone/redone, for toast/UI. */
  label?: string;
  canUndo: boolean;
  canRedo: boolean;
  affectedIds?: UndoCtx;
  op?: UndoOp;
  error?: string;
  /** What the musician reads when the history was cut: why the older steps are gone. */
  notice?: string;
}

// ---------------------------------------------------------------------------
// Engine applier seam (injected; default is a no-op so the DB layer is
// usable/testable standalone). The real surgical applier is registered at
// app boot — see undo-engine-applier.ts.
// ---------------------------------------------------------------------------

export interface UndoEngineApplier {
  /** Bring the live engine in sync after a DB undo/redo, surgically. */
  resync(direction: 'undo' | 'redo', op: UndoOp, ctx: UndoCtx): Promise<void>;
}

export function setUndoEngineApplier(_applier: UndoEngineApplier): void {
  // The applier ran after a DB undo/redo of the retired music DB (D-672), which no longer happens: nothing reads it.
}

// ---------------------------------------------------------------------------
// In-memory pending captures (between captureBefore and finalize). Keyed by
// token so the flow survives the IPC round-trip for renderer-driven ops.
// ---------------------------------------------------------------------------

const pending = new Map<string, PendingUndo>();

// ---------------------------------------------------------------------------
// Public API — capture
// ---------------------------------------------------------------------------

/**
 * Snapshot the pre-mutation state of an undoable op. Call immediately
 * BEFORE performing the mutation; pass the returned handle to `finalize`
 * after the mutation succeeds, or `abort` if it no-ops/fails.
 *
 * Returns null when no project is bound (nothing to undo against).
 */
export function captureBefore(_op: UndoOp, _ctx: UndoCtx): PendingUndo | null {
  if (isCoreProjectOpen()) return null; // S-487: the core's own log is the undo of a core project
  const project = projectBindingService.getCurrentProject();
  if (!project) return null;

  // Best-effort: a snapshot failure must NEVER break the mutation it guards.
  // On any error we return null (no undo entry) and the caller proceeds.
  try {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('undo-service: the music DB rows');
  } catch (err) {
    console.warn('[undo] captureBefore failed — proceeding without undo:', err);
    return null;
  }
}

/** Drop a pending capture without recording an entry (op no-op / failed). */
export function abort(handle: PendingUndo | null | undefined): void {
  if (handle) pending.delete(handle.token);
}

/**
 * Commit a pending capture into a new undo entry. Call AFTER the mutation
 * has applied (so the `after` state can be read). Truncates any redo tail,
 * appends at cursor+1, advances the cursor, and evicts.
 */
export function finalize(handle: PendingUndo | null | undefined): UndoEntry | null {
  if (!handle) return null;
  // Already aborted (or finalized) — do nothing.
  if (!pending.has(handle.token)) return null;
  pending.delete(handle.token);

  const project = projectBindingService.getCurrentProject();
  if (!project) return null;

  // Best-effort: the guarded mutation already succeeded by the time we get
  // here, so a failure to record the undo entry must not throw back to the
  // caller — it just means this action won't be undoable.
  try {
  // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
  throw new LegacyDatabaseRetiredError('undo-service: the music DB rows');
  } catch (err) {
    console.warn('[undo] finalize failed — action will not be undoable:', err);
    return null;
  }
}

/**
 * Main-side convenience wrapper: snapshot → run mutation → finalize (or
 * abort if the mutation throws or returns a falsy "no-op" result).
 * Use for operations that run entirely in the main process (scene.delete).
 */
export async function withUndo<T>(
  op: UndoOp,
  ctx: UndoCtx,
  fn: () => Promise<T>
): Promise<T> {
  const handle = captureBefore(op, ctx);
  try {
    const result = await fn();
    // Treat `false`/`null`/`undefined` as a no-op (e.g. last-scene guard) —
    // don't pollute the stack with a phantom step.
    if (result === false || result === null || result === undefined) {
      abort(handle);
    } else {
      finalize(handle);
    }
    return result;
  } catch (err) {
    abort(handle);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Public API — undo / redo / query
// ---------------------------------------------------------------------------

/** S-487: undo/redo on a core project: one `intent.undo` / `intent.redo` step (actor `app` from the UI). */
async function coreStep(undoing: boolean): Promise<UndoResult> {
  const [{ stepCore }, { activeCoreDocument }, { coreAppDataSendWaiting }] = await Promise.all([
    import('./core-write-context'), import('./core-document-runtime'), import('./core-app-data'),
  ]);
  // A panel's change that is still on its way is the newest one: without it, the step before it would be taken back.
  await coreAppDataSendWaiting();
  const before = activeCoreDocument()?.doc.undo ?? { depth: 0, redoDepth: 0 };
  const r = await stepCore(undoing);
  // N10: the store's depths once it shows the step; until then, derived from the depths before it.
  const doc = !r.ok || r.data.caughtUp ? activeCoreDocument()?.doc : undefined;
  const derived = undoing
    ? { canUndo: before.depth > 1, canRedo: true }
    : { canUndo: true, canRedo: before.redoDepth > 1 };
  const canUndoNow = doc ? doc.undo.depth > 0 : derived.canUndo;
  const canRedoNow = doc ? doc.undo.redoDepth > 0 : derived.canRedo;
  if (!r.ok) {
    const error =
      r.errorCode === 'NOTHING_TO_UNDO' ? 'nothing_to_undo' : r.errorCode === 'NOTHING_TO_REDO' ? 'nothing_to_redo' : `${r.errorCode}: ${r.error}`;
    // "Nothing to undo; the older steps are no longer kept[: why]"
    const older = r.errorCode === 'NOTHING_TO_UNDO' ? /; (the older steps .+)$/.exec(r.error)?.[1] : undefined;
    return { ok: false, canUndo: canUndoNow, canRedo: canRedoNow, error, ...(older ? { notice: `${older[0]!.toUpperCase()}${older.slice(1)}.` } : {}) };
  }
  const label = coreStepLabel(r.data);
  return { ok: true, label, canUndo: canUndoNow, canRedo: canRedoNow };
}

function coreCan(which: 'depth' | 'redoDepth'): boolean {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { activeCoreDocument } = require('./core-document-runtime') as typeof import('./core-document-runtime');
  return (activeCoreDocument()?.doc.undo[which] ?? 0) > 0;
}

export async function undo(): Promise<UndoResult> {
  if (isCoreProjectOpen()) return coreStep(true);
  const project = projectBindingService.getCurrentProject();
  if (!project) return { ok: false, canUndo: false, canRedo: false, error: 'no_project' };
  // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
  throw new LegacyDatabaseRetiredError('undo-service: the music DB rows');
}

export async function redo(): Promise<UndoResult> {
  if (isCoreProjectOpen()) return coreStep(false);
  const project = projectBindingService.getCurrentProject();
  if (!project) return { ok: false, canUndo: false, canRedo: false, error: 'no_project' };
  // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
  throw new LegacyDatabaseRetiredError('undo-service: the music DB rows');
}

/**
 * Why there is no step to take back, when the history once had more: the words that an Undo in vain gives too. Null: it
 * never had more, or it is not known. A read, nothing is changed.
 */
export async function olderStepsGone(): Promise<string | null> {
  if (!isCoreProjectOpen() || coreCan('depth')) return null;
  const { coreIntentClient } = await import('./core-intents');
  const r = await coreIntentClient().history(1);
  if (!r.ok || r.data.undoDepth > 0 || (r.data.firstSeq ?? 1) <= 1) return null;
  return `The older steps are no longer kept${r.data.cut === 'bytes' ? ': the plug-in sounds they held took too much room' : ''}.`;
}

export function canUndo(): boolean {
  if (isCoreProjectOpen()) return coreCan('depth');
  const project = projectBindingService.getCurrentProject();
  if (!project) return false;
  // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
  throw new LegacyDatabaseRetiredError('undo-service: the music DB rows');
}

export function canRedo(): boolean {
  if (isCoreProjectOpen()) return coreCan('redoDepth');
  const project = projectBindingService.getCurrentProject();
  if (!project) return false;
  // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
  throw new LegacyDatabaseRetiredError('undo-service: the music DB rows');
}

/** Drop expired undo entries. Safe to call on startup. */
export function pruneExpiredUndo(_opts: { now?: Date } = {}): { removed: number } {
  // The undo entries were the retired music DB's (D-672): there are none to prune. Answered quietly at boot.
  return { removed: 0 };
}
