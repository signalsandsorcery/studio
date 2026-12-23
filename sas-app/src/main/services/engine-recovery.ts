/**
 * S-182 — what the app does once the audio engine came back after a restart it didn't ask for
 * (a crash, a failed health check, a deadlocked message thread).
 *
 * yapyap (10-02): a health-check auto-restart brought the engine back with an EMPTY Edit and the app
 * never reloaded the project — the scenes were "not in the engine" and every arrangement Play said
 * "Nothing is built" until the user restarted the app. Now every auto-restart takes this path:
 *   - one calm toast ("Audio engine restarted — reopening <project>…"), then one when it's back;
 *   - no auto-save may write the fresh, empty Edit over the project before the reload (the guard
 *     clears itself on the clean load);
 *   - the bound project reopens through the user's own open path (switchToProjectById — which lets
 *     the arrangement go first, S-182 part 1); playback does NOT resume by itself;
 *   - S-591C: arrange mode no longer comes back here: the legacy arrangement runtime that held it is gone (it could
 *     never be built once the music DB was retired), and a core project keeps no arrange mode across a restart.
 * Pure over its deps (the caller wires the real ones), so it is tested without an engine.
 */
export interface EngineRecoveryToast {
  type: 'info' | 'success' | 'error';
  title: string;
  message: string;
  duration?: number;
}

export interface EngineRecoveryDeps {
  /** The bound project, or null. */
  currentProject(): { id: string; name: string } | null;
  /** Reset the renderer-facing "loaded into the engine" state before a reload. */
  resetLoadToEngineState(): void;
  /** The user's own open path (it releases the arrangement first, then loads). */
  switchToProject(projectId: string): Promise<{ success: boolean; error?: string }>;
  /** Suppress no-path auto-saves until the next clean load (engine-save-guard). */
  suppressSaves(projectId: string, reason: string): void;
  /** Read before the reload; the answer puts the arrange editor back on the reopened project. */
  arrangeAgain(): () => Promise<void>;
  toast(t: EngineRecoveryToast): void;
}

export type EngineRecoveryOutcome = 'no-project' | 'reopened' | 'failed';

export async function recoverAfterEngineRestart(deps: EngineRecoveryDeps): Promise<EngineRecoveryOutcome> {
  const current = deps.currentProject();
  if (!current) {
    console.log('[EngineRecovery] The audio engine restarted; no project is bound — nothing to reopen');
    return 'no-project';
  }
  console.log(`[EngineRecovery] The audio engine restarted — reopening "${current.name}"`);
  deps.toast({
    type: 'info',
    title: 'Audio engine restarted',
    message: `Reopening "${current.name}"… Playback stopped; press Play again once it's back.`,
    duration: 8000,
  });
  // The fresh engine holds an EMPTY Edit: nothing may save it over the project before the reload.
  deps.suppressSaves(current.id, 'the audio engine restarted (reloading)');
  const arrangeAgain = deps.arrangeAgain();
  let result: { success: boolean; error?: string };
  try {
    deps.resetLoadToEngineState();
    result = await deps.switchToProject(current.id);
  } catch (err) {
    result = { success: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (!result.success) {
    console.warn(`[EngineRecovery] reopening "${current.name}" failed: ${result.error ?? 'unknown error'}`);
    deps.toast({
      type: 'error',
      title: `Couldn't reopen "${current.name}"`,
      message: 'The audio engine restarted but the project did not load again. Open it from Projects to continue — nothing on disk was changed.',
      duration: 12000,
    });
    return 'failed';
  }
  console.log(`[EngineRecovery] "${current.name}" reopened`);
  try {
    await arrangeAgain();
  } catch (err) {
    console.warn(`[EngineRecovery] the arrangement was not cued again: ${err instanceof Error ? err.message : String(err)}`);
  }
  deps.toast({
    type: 'success',
    title: `"${current.name}" is back`,
    message: 'Press Play to continue.',
    duration: 6000,
  });
  return 'reopened';
}
