/**
 * Engine save guard — preserve the engine working file when a load fails.
 *
 * Background: opening a project calls `engine.projectLoad(path)`, which loads
 * the hidden engine working file (`<userData>/projects/<uuid>.sasproj`, or
 * `<sanitized name>-<project id>.sasproj` for an imported project) into
 * the C++ audio engine. That file is the ONLY home of some state that is not
 * mirrored in the SQLite DB — most importantly raw third-party VST3 plugin
 * patch state (Diva, Serum, etc.).
 *
 * `engine.projectLoad()` returns `{ ok, error }` and does NOT throw on a
 * degraded/partial load. If a load fails, the project still "opens" from the
 * DB, and the renderer's normal post-open reload rebuilds tracks from the DB
 * and ends with a no-path `engine.projectSave()` — which would overwrite the
 * (still-intact-on-disk) working file with the rebuilt-from-DB state, dropping
 * the engine-only data the failed load never restored.
 *
 * The fix: when a load fails, SUPPRESS the no-path auto-saves (the ones that
 * target the engine's currently-loaded working file). The good file stays on
 * disk untouched, so the user can simply reopen the project to retry.
 * S-591C: the clean-load clear (`markEngineLoadSucceeded`) went with the
 * legacy switch body, its only caller.
 *
 * Granularity: a single global flag is correct — there is exactly one engine
 * working file loaded at a time. A clean load of ANY project means the engine
 * file is now in a known-good state, so saving it is safe again.
 *
 * Which saves are gated: only the NO-PATH `engine.projectSave()` auto-saves
 * (track reload, debounced save, quit, pre-switch, MIDI-gen). Path-explicit
 * saves (Save / Save As / export / import) target a user-chosen file and must
 * NEVER be suppressed.
 */

let suppressed = false;
let suppressedProjectId: string | null = null;
let lastReason: string | null = null;

/**
 * Read whether engine auto-saves are currently suppressed because the most
 * recent project load failed/degraded. Every no-path `engine.projectSave()`
 * site checks this before saving.
 */
export function isEngineSaveSuppressed(): boolean {
  return suppressed;
}

/**
 * Mark that a project load FAILED or was degraded. Suppresses subsequent
 * no-path engine auto-saves so the good working file on disk is preserved.
 *
 * @param projectId The project whose load failed (for diagnostics).
 * @param reason The load error string (for diagnostics).
 */
export function markEngineLoadFailed(projectId: string, reason: string): void {
  suppressed = true;
  suppressedProjectId = projectId;
  lastReason = reason;
  console.warn(
    `[engineSaveGuard] Auto-save SUPPRESSED — load failed for project ${projectId}: ${reason}. ` +
      'The engine working file is preserved; reopen the project to retry.'
  );
}

/**
 * Snapshot of the guard state (diagnostics and tests).
 */
export function getEngineSaveGuardState(): {
  suppressed: boolean;
  projectId: string | null;
  reason: string | null;
} {
  return { suppressed, projectId: suppressedProjectId, reason: lastReason };
}

/**
 * Test-only: reset internal state. Used by unit tests to isolate cases.
 */
export function __resetEngineSaveGuardForTesting(): void {
  suppressed = false;
  suppressedProjectId = null;
  lastReason = null;
}
