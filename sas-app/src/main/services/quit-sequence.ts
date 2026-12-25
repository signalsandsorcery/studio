/**
 * S-244 (10-04): the quit cleanup, in an order a test can pin.
 *
 * database.ts used to close the DB from its own `before-quit` listener — synchronously, in the same
 * dispatch where index.ts's handler only STARTED its async cleanup. So every awaited step ran on a
 * closed DB: the instrument / FX capture failed ("Database not initialized") at every quit since
 * 07-04, and a quit cancelled at the save prompt left the app running with no DB. Now the DB closes
 * here, LAST, after the engine save and the engine stop; a cancelled quit never closes it. (S-591C: the instrument / FX
 * capture into the music DB is gone with the retired DB, D-672: no legacy project is ever bound, so it never ran.)
 *
 * Order: save prompt (Cancel aborts) → close plugin windows → flush the pending save → arrangement
 * sync flush → uploader → [unless saves are suppressed] engine save → engine stop →
 * the rest of the shutdown → DB close. Every step is isolated: a failure is logged and the quit goes on.
 *
 * With a core project open (`isCoreProject()`), the prompt asks only when changes could not be saved (leaving would
 * lose them; "Quit without" answers 'discarded'), and there is no pending-save flush
 * and no engine save: `closeCoreProject()` (project.close, which commits, bounded by the caller) runs
 * instead, then the engine stops and the DB still closes last (its machine tables). Without the core deps, or with
 * no core project open, the sequence is exactly the legacy one.
 */

export interface QuitSequenceDeps {
  /** The unsaved-changes prompt: 'cancelled' aborts the quit. */
  promptSaveIfDirty(): Promise<string>;
  closePluginEditors(): Promise<void>;
  flushPendingSave(): Promise<void>;
  disposeUploader(): void | Promise<void>;
  /** True after a degraded load: the working file must not be overwritten. */
  isSaveSuppressed(): boolean;
  engineSave(): Promise<{ ok: boolean; error?: string }>;
  stopEngine(): Promise<void>;
  /** MCP / native servers / connection managers. */
  stopServices(): Promise<void>;
  closeDatabase(): void | Promise<void>;
  /** S-483: true while a core project is open (the core quit path). Absent = legacy only. */
  isCoreProject?(): boolean;
  /** S-483: `project.close` for the open core project, bounded by the implementation (10 s). */
  closeCoreProject?(): Promise<{ success: boolean; error?: string; saved?: boolean; message?: string; warnings?: readonly unknown[] }>;
  log?(message: string): void;
  warn?(message: string, err?: unknown): void;
}

export type QuitSequenceOutcome = 'cancelled' | 'done';

export async function runQuitSequence(deps: QuitSequenceDeps): Promise<QuitSequenceOutcome> {
  return (await runQuitSequenceWithReport(deps)).outcome;
}

/** Cleanup continues on failure. A plugin restart needs affirmative save and teardown results. */
export async function runQuitSequenceWithReport(
  deps: QuitSequenceDeps,
): Promise<{ outcome: QuitSequenceOutcome; canRestart: boolean }> {
  let complete = true;
  let confirmed = false;
  const log = deps.log ?? ((m: string): void => console.log(m));
  const warn = deps.warn ?? ((m: string, e?: unknown): void => console.warn(m, e ?? ''));
  const step = async (name: string, run: () => Promise<unknown> | unknown): Promise<void> => {
    try {
      await run();
    } catch (err) {
      if (name !== 'uploader') complete = false;
      warn(`[Main] Quit step "${name}" failed (the quit continues):`, err);
    }
  };

  let core = false;
  try {
    core = deps.isCoreProject?.() === true && typeof deps.closeCoreProject === 'function';
  } catch (err) {
    complete = false;
    warn('[Main] Core-project check failed on quit; using the legacy quit:', err);
  }
  // Runs FIRST so Cancel can abort the quit entirely (nothing has been closed yet).
  let without = false;
  try {
    const answer = await deps.promptSaveIfDirty();
    if (answer === 'cancelled') {
      log('[Main] Quit cancelled by user (unsaved-changes prompt)');
      return { outcome: 'cancelled', canRestart: false };
    }
    without = answer === 'discarded';
  } catch (err) {
    complete = false;
    warn('[Main] Save-changes prompt failed on quit; proceeding:', err);
  }

  if (core) {
    log('[Main] Quitting with a core project open: the core commits on close');
    await step('close plugin editors', () => deps.closePluginEditors());
    await step('uploader', () => deps.disposeUploader());
    await step('close core project', async () => {
      const closed = await deps.closeCoreProject!();
      confirmed = closed.success === true && (without || (closed.saved === true && !closed.warnings?.length));
      // S-614 (S-588 S8): a close whose commit did not land is never logged as a clean save.
      if (closed.success && closed.saved === false) warn(`[Main] Core project closed UNSAVED before shutdown: ${closed.message ?? 'its last changes did not land'}`);
      else if (confirmed) log('[Main] Core project closed (committed) before shutdown');
      else if (closed.success) warn('[Main] Core project closed without confirmation of all edits');
      else warn(`[Main] Core project close on quit FAILED: ${closed.error ?? 'unknown error'} (its log replays at the next open)`);
    });
    await step('stop engine', () => deps.stopEngine());
    await step('stop services', () => deps.stopServices());
    await step('close database', () => deps.closeDatabase());
    return { outcome: 'done', canRestart: complete && confirmed };
  }

  await step('close plugin editors', () => deps.closePluginEditors());
  await step('flush pending save', () => deps.flushPendingSave());
  await step('uploader', () => deps.disposeUploader());
  await step('save', async () => {
    if (deps.isSaveSuppressed()) {
      warn('[Main] Skipping save on quit: last engine load degraded, preserving working file');
      return;
    }
    const saved = await deps.engineSave();
    confirmed = saved.ok === true;
    if (saved.ok) log('[Main] Saved project file before shutdown');
    else warn(`[Main] Save on quit FAILED: ${saved.error ?? 'unknown error'}`);
  });
  await step('stop engine', () => deps.stopEngine());
  await step('stop services', () => deps.stopServices());
  await step('close database', () => deps.closeDatabase());
  return { outcome: 'done', canRestart: complete && confirmed };
}
