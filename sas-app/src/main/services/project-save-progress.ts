/**
 * Project-save progress — in-flight tracking for portable `.sas` document
 * writes (`exportProject`).
 *
 * Why this exists: an explicit Save runs a multi-second export (engine flush →
 * DB snapshot → ZIP build → atomic rename) while the UI shows nothing. The
 * renderer's blocking "Saving Project…" modal is driven by the broadcasts from
 * this module, and the quit / project-switch gates use `whenProjectDocumentSavesIdle()`
 * so they never race a write that is still landing.
 *
 * Wiring mirrors the transition render-lock: `main/index.ts` configures a
 * broadcaster that forwards events to the main window over the
 * `project:save-progress` channel; with no broadcaster configured (tests,
 * headless) everything is a no-op.
 */

export interface ProjectSaveProgressEvent {
  /** True while at least one document write is in flight. */
  active: boolean;
  projectId?: string;
  filePath?: string;
}

type ProjectSaveProgressBroadcaster = (event: ProjectSaveProgressEvent) => void;

let broadcaster: ProjectSaveProgressBroadcaster | null = null;
let activeCount = 0;
let idleWaiters: Array<() => void> = [];

export function configureProjectSaveProgressBroadcaster(
  fn: ProjectSaveProgressBroadcaster | null
): void {
  broadcaster = fn;
}

function broadcast(event: ProjectSaveProgressEvent): void {
  try {
    broadcaster?.(event);
  } catch (err) {
    // Progress display must never break the save itself.
    console.warn('[projectSaveProgress] Broadcast failed:', err);
  }
}

/**
 * Mark a document write as started. Returns an idempotent `end()` — call it in
 * a `finally` so the active count can never leak on a failed export.
 */
export function beginProjectDocumentSave(info: {
  projectId: string;
  filePath: string;
}): () => void {
  activeCount++;
  if (activeCount === 1) {
    broadcast({ active: true, projectId: info.projectId, filePath: info.filePath });
  }
  let ended = false;
  return function endProjectDocumentSave(): void {
    if (ended) return;
    ended = true;
    activeCount--;
    if (activeCount === 0) {
      broadcast({ active: false, projectId: info.projectId, filePath: info.filePath });
      const waiters = idleWaiters;
      idleWaiters = [];
      for (const resolve of waiters) resolve();
    }
  };
}

export function isProjectDocumentSaveInFlight(): boolean {
  return activeCount > 0;
}

/**
 * Resolves once no document write is in flight AND the write's caller has had
 * a chance to run its post-save bookkeeping (markDocumentClean, project:saved
 * emission). That bookkeeping runs in microtasks queued when the export
 * promise resolves; the macrotask hop below is guaranteed to run after all of
 * them, so callers checking `isDocumentDirty()` next see the settled state.
 */
export async function whenProjectDocumentSavesIdle(): Promise<void> {
  while (activeCount > 0) {
    await new Promise<void>((resolve) => {
      idleWaiters.push(resolve);
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

/** Test-only: reset internal state between cases. */
export function __resetProjectSaveProgressForTesting(): void {
  broadcaster = null;
  activeCount = 0;
  const waiters = idleWaiters;
  idleWaiters = [];
  for (const resolve of waiters) resolve();
}
