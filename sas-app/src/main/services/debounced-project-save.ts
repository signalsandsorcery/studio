/**
 * Debounced project save.
 *
 * Background: `engine.projectSave()` calls into the C++ audio engine over
 * JSON-RPC, which runs the actual save synchronously on the engine's IPC
 * thread. While that save is running, the engine cannot service other
 * requests, so the renderer's polling (`performanceDeck.getState`,
 * `transport.getState`, etc.) starts timing out and the
 * `PlaybackWatchdog` may detect a stalled deck — the user perceives this
 * as the engine "disconnecting" for a few seconds.
 *
 * Most auto-saves are triggered by frequent state changes (mute, solo,
 * volume, pan, FX toggle, scene mute during scene switches). These bursts
 * naturally collapse if we wait a short window before saving — and the
 * user doesn't care whether the .sas file is updated 50ms or 500ms after
 * a mute click.
 *
 * This helper provides:
 *   - `scheduleProjectSave(engine)` — schedule a save after a debounce
 *     window. Resets the timer on every call. Fire-and-forget; the caller
 *     does NOT wait for the save to complete.
 *   - `flushPendingProjectSave()` — synchronously flush any pending save
 *     and wait for it to complete. Used on app shutdown, project close,
 *     and any path where we MUST guarantee the .sas file is up-to-date
 *     before continuing (e.g., before loading a different project).
 *
 * Coalescing rule: if a save is requested while one is already running,
 * the request is remembered and a follow-up save runs after the current
 * one finishes. This collapses N rapid mutations into at most 2 saves.
 *
 * For paths that need synchronous, immediate save (Save dialog, Save As,
 * project export), keep calling `engine.projectSave()` directly — those
 * are user-initiated and the user expects to wait.
 */

import type { EngineClient } from '../../audio-engine/engine-client';
import { isCoreProjectOpen } from './core-project-state';
import { SAVE_NOTHING_TO_SAVE, describeEngineSave, engineSaveVerdict, type EngineSaveVerdict } from './engine-save-verdict';
import { quietPeriodReason, quietPeriodRemainingMs, waitForQuietPeriod } from '../../audio-engine/plugin-quiet-period';
import { isEngineSaveSuppressed } from './engine-save-guard';

const DEBOUNCE_MS = 500;

// Deck-operation deferral (2026-07-26 audit): play-start mutations schedule a
// save, so the debounce used to land project.save on the engine message
// thread ~500ms after EVERY play — exactly when the sandboxed synths are
// busiest, stalling the engine for seconds (observed 5.0s) and inflating the
// play operation itself. While a deck operation is in a transitional state
// (preparing/starting/stopping) the save is re-armed in small steps instead.
// Bounded: after MAX_DECK_OP_DEFER_MS the save runs regardless — durability
// beats latency once the defer window is exhausted. flushPendingProjectSave()
// (quit/close/switch) bypasses the deferral entirely.
const DECK_OP_RECHECK_MS = 250;
const MAX_DECK_OP_DEFER_MS = 4000;

// Auto-save rate limit (2026-07-26 live session): a continuous mutation
// stream (bus mute/solo sweeps, freeze batches) legally chained full saves
// back-to-back — ~20 saves/min, each occupying the engine message thread for
// its whole duration. Auto-saves now keep a minimum spacing between
// COMPLETIONS; explicit flushes (quit/close/switch) bypass it entirely.
const MIN_AUTO_SAVE_SPACING_MS = 5000;

// S-154: a save deferred by the plugin quiet period re-arms just past its end.
const QUIET_EPSILON_MS = 50;
/** S-154: how long a save that cannot be deferred (quit, switch, close, export, import) waits out the quiet period. */
export const QUIET_WAIT_MAX_MS = 45_000;

/**
 * S-154: wait out the plugin quiet period before a save that can't simply be deferred (a quit, a
 * project switch / close / new project, an export, an import): a plugin (re)created in the last
 * 30 s may still report its INIT patch. Bounded — past it the save goes ahead, with a warning (a
 * quit must end). Tells the user what the wait is.
 */
export async function waitOutPluginQuietPeriod(label: string, maxWaitMs: number = QUIET_WAIT_MAX_MS): Promise<'clear' | 'timeout'> {
  const outcome = await waitForQuietPeriod({
    maxWaitMs,
    notify: (remainingMs: number): void => {
      console.log(`[debouncedProjectSave] ${label}: waiting ${Math.ceil(remainingMs / 1000)} s for plugins to finish loading (${quietPeriodReason()})`);
      try {
        const { showToast } = require('../toast-helper') as typeof import('../toast-helper');
        showToast({ type: 'info', title: 'Finishing loading plugins…', message: `Saving ${label} in a moment, once every plugin has finished loading its sound.`, duration: 4000 });
      } catch {
        /* headless (tests, CI) */
      }
    },
  });
  if (outcome === 'timeout') {
    console.warn(`[debouncedProjectSave] ${label}: saving although plugins were still loading after ${Math.round(maxWaitMs / 1000)} s (${quietPeriodReason()})`);
  }
  return outcome;
}

let pendingTimer: NodeJS.Timeout | null = null;
let pendingEngine: EngineClient | null = null;
let pendingFilePath: string | undefined = undefined;

let saveInFlight = false;
let resaveRequested = false;
let deferStartedAtMs: number | null = null;
let lastDeferredMs = 0;
let lastSaveCompletedAtMs = 0;

const saveCompletedListeners = new Set<() => void>();

/** Called after every debounced / flushed project save finishes (S-065: the sync checkpoints on save). */
export function onProjectSaveCompleted(listener: () => void): () => void {
  saveCompletedListeners.add(listener);
  return (): void => {
    saveCompletedListeners.delete(listener);
  };
}

// Save-batch suppression: a batch operation (scene freeze re-rendering N
// tracks) schedules one save per item; each save costs a full plugin-state
// flush, so N-item batches produced N chained saves (observed 2026-07-26).
// Inside begin/endProjectSaveBatch, scheduled saves collapse into ONE save
// armed at batch end. flushPendingProjectSave still saves immediately.
let saveBatchDepth = 0;
let batchSavePending = false;

function armDebounceTimer(delayMs: number = DEBOUNCE_MS): void {
  if (pendingTimer) {
    clearTimeout(pendingTimer);
  }
  pendingTimer = setTimeout(onDebounceTimerFired, delayMs);
  // Allow the process to exit even if a debounce timer is pending.
  pendingTimer.unref?.();
}

function isDeckOperationInFlight(): boolean {
  try {
    // Lazy require to avoid a module-load cycle (mirrors metrics-logger).
    const { getDeckOperationManager } =
      require('./deck-operation-manager') as typeof import('./deck-operation-manager');
    return getDeckOperationManager().isAnyDeckBusy();
  } catch {
    return false; // never let deferral plumbing block a save
  }
}

function onDebounceTimerFired(): void {
  pendingTimer = null;
  // S-154: inside the plugin quiet period (a fresh instance may still report its INIT patch) the
  // save waits for its end — re-armed, so it coalesces with any later request; never dropped.
  const quietMs = quietPeriodRemainingMs();
  if (quietMs > 0) {
    armDebounceTimer(quietMs + QUIET_EPSILON_MS);
    return;
  }
  const sinceLastSaveMs = Date.now() - lastSaveCompletedAtMs;
  if (lastSaveCompletedAtMs > 0 && sinceLastSaveMs < MIN_AUTO_SAVE_SPACING_MS) {
    armDebounceTimer(MIN_AUTO_SAVE_SPACING_MS - sinceLastSaveMs);
    return;
  }
  if (isDeckOperationInFlight()) {
    if (deferStartedAtMs === null) {
      deferStartedAtMs = Date.now();
    }
    if (Date.now() - deferStartedAtMs < MAX_DECK_OP_DEFER_MS) {
      armDebounceTimer(DECK_OP_RECHECK_MS);
      return;
    }
    // Defer cap exhausted — save anyway so a stuck/churning deck state can
    // never starve durability.
  }
  lastDeferredMs = deferStartedAtMs !== null ? Date.now() - deferStartedAtMs : 0;
  deferStartedAtMs = null;
  void runPendingSave();
}

/**
 * S-289: an autosave's failure is told once per kind, never retried here (the next edit schedules
 * the next save anyway). SAVE_NOTHING_TO_SAVE (an untitled project) is quiet; a write failure — or
 * an older engine's `success: false` with no code — warns once until a save succeeds again.
 */
const warnedAutosaveFailures = new Set<string>();
function noteAutosaveVerdict(verdict: EngineSaveVerdict): void {
  if (verdict.ok) {
    warnedAutosaveFailures.clear();
    return;
  }
  if (verdict.errorCode === SAVE_NOTHING_TO_SAVE) return;
  if (warnedAutosaveFailures.has(verdict.errorCode)) return;
  warnedAutosaveFailures.add(verdict.errorCode);
  console.warn(`[debouncedProjectSave] Save ${describeEngineSave(verdict)} — told once; the next edit's save tries again`);
}

/**
 * Schedule a project save with debounce. Multiple calls within the
 * debounce window collapse into a single save. Fire-and-forget.
 *
 * @param engine The EngineClient instance to save through.
 * @param filePath Optional explicit file path. If omitted, the engine
 *   uses the currently loaded project's path.
 */
export function scheduleProjectSave(engine: EngineClient, filePath?: string): void {
  // S-483 (doc 12 §2.2): a core project autosaves itself (the core's debounced commit). The 22 callers stay as
  // they are; nothing is armed while a core project is open.
  if (isCoreProjectOpen()) return;
  if (isEngineSaveSuppressed()) {
    // A degraded load is active — don't arm a save that would overwrite the
    // preserved engine working file. Saving resumes after the next clean load.
    return;
  }
  pendingEngine = engine;
  if (filePath !== undefined) {
    pendingFilePath = filePath;
  }
  if (saveBatchDepth > 0) {
    batchSavePending = true;
    return;
  }
  armDebounceTimer();
}

/**
 * Suppress per-item auto-saves for the duration of a batch operation (e.g. a
 * scene freeze re-rendering N tracks). Scheduled saves inside the batch
 * collapse into a single save armed at batch end. Nestable; must be paired
 * with endProjectSaveBatch (use try/finally). flushPendingProjectSave is
 * unaffected — an explicit flush still saves immediately.
 */
export function beginProjectSaveBatch(): void {
  saveBatchDepth++;
}

export function endProjectSaveBatch(): void {
  if (saveBatchDepth > 0) {
    saveBatchDepth--;
  }
  if (saveBatchDepth === 0 && batchSavePending) {
    batchSavePending = false;
    if (pendingEngine) {
      armDebounceTimer();
    }
  }
}

/**
 * Cancel any pending debounced save without running it. Use this in
 * paths that are about to do their own synchronous `engine.projectSave()`
 * call (e.g. Save As dialog, project switch) — without this, a debounced
 * save scheduled before the switch could fire AFTER the switch and
 * incorrectly target the newly-loaded project.
 *
 * Safe to call when nothing is pending.
 */
export function cancelPendingProjectSave(): void {
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
  }
  pendingEngine = null;
  pendingFilePath = undefined;
  resaveRequested = false;
}

/**
 * Flush any pending save immediately and wait for it to complete.
 * Safe to call when no save is pending — resolves immediately.
 *
 * Use this on app shutdown, project close, or before any operation
 * that depends on the .sas file being current on disk.
 */
export async function flushPendingProjectSave(): Promise<void> {
  // S-154: every flush is followed by a save that matters (quit, switch, close, new project, export):
  // never inside the plugin quiet period.
  await waitOutPluginQuietPeriod('the project');
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
  }
  // Run the pending save (if any) and wait for it.
  if (pendingEngine) {
    await runPendingSave();
  }
  // If a re-save was requested while the previous save was running, run it now.
  if (resaveRequested) {
    resaveRequested = false;
    if (pendingEngine) {
      await runPendingSave();
    }
  }
  // Drain anything the just-finished save re-armed through the debounce/
  // spacing gates (runPendingSave's finally arms a timer rather than
  // re-running inline) — explicit flush callers need the file current NOW.
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
  }
  if (pendingEngine && !saveInFlight) {
    await runPendingSave();
  }
}

/**
 * As flushPendingProjectSave, at a quit. Without an open project there is nothing that a loading plugin could spoil: then
 * the quit does not wait for the plugins (the empty track pool's own load counts as one, for 30 s after each start).
 * A save that was asked for is made as ever.
 */
export async function flushProjectSaveForQuit(projectOpen: () => boolean): Promise<void> {
  if (!pendingEngine && !saveInFlight && !projectOpen()) return;
  await flushPendingProjectSave();
}

/**
 * Internal: run the actual save. If a save is already in flight, mark
 * `resaveRequested` so the running save will trigger a follow-up.
 */
async function runPendingSave(): Promise<void> {
  // S-483 (red team N8): a save armed before a core project opened must never reach the core as a legacy save.
  if (isCoreProjectOpen()) {
    pendingEngine = null;
    pendingFilePath = undefined;
    return;
  }
  if (isEngineSaveSuppressed()) {
    // Suppression turned on (degraded load) after this timer was armed — drop
    // the pending save so we don't overwrite the preserved working file.
    pendingEngine = null;
    pendingFilePath = undefined;
    resaveRequested = false;
    return;
  }
  if (saveInFlight) {
    resaveRequested = true;
    return;
  }
  if (!pendingEngine) {
    return;
  }
  saveInFlight = true;
  batchSavePending = false; // this save covers anything a batch remembered
  const engine = pendingEngine;
  const filePath = pendingFilePath;
  pendingEngine = null;
  pendingFilePath = undefined;
  try {
    // NOTE: custom-instrument DB blobs are re-captured at the explicit freeze
    // points (project switch + quit), NOT here — this debounced path fires on
    // every mute/solo/volume change and adding per-track engine reads would
    // reintroduce the stalls the debounce exists to avoid. Intra-session
    // staleness between freezes is covered by the load-time stale-preset guard
    // (see stale-preset-guard.ts), which makes the .sasproj win over a stale
    // blob. Together: bounded staleness + the file always wins. (riff-daddy fix)
    const saveStartedAtMs = Date.now();
    const result = await engine.projectSave(filePath);
    // S-289: the engine reports a failed save as a RESULT { success: false } — read the real verdict.
    const verdict = engineSaveVerdict(result);
    noteAutosaveVerdict(verdict);
    // project:save MetricsEvent — save runs synchronously on the engine
    // message thread, so durationMs here IS an engine-unresponsiveness
    // window. Phase fields come from the engine (ProjectManager::SaveTimings);
    // deferredMs records how long the deck-op deferral held this save back.
    try {
      const { logMetricsEvent } =
        require('./metrics-logger') as typeof import('./metrics-logger');
      logMetricsEvent('project:save', {
        ok: verdict.ok,
        ...(verdict.ok ? {} : { errorCode: verdict.errorCode }),
        durationMs: Date.now() - saveStartedAtMs,
        deferredMs: lastDeferredMs,
        flushMs: result.data?.flushMs,
        xmlMs: result.data?.xmlMs,
        writeMs: result.data?.writeMs,
        pluginsFlushed: result.data?.pluginsFlushed,
      });
    } catch {
      // Metrics must never break the save path.
    }
    lastDeferredMs = 0;
    // Durable FX blobs follow the edit file (S-023): re-capture the plugins
    // whose native editors were opened this session. Fire-and-forget; the
    // leaf check keeps the FX services unloaded until something registered.
    if (verdict.ok) {
      try {
        const { hasPostSaveBlobRefreshes, runPostSaveBlobRefreshes } =
          require('./post-save-blob-refresh') as typeof import('./post-save-blob-refresh');
        if (hasPostSaveBlobRefreshes()) {
          const { projectBindingService } =
            require('../../music-engine/services/project-binding-service') as typeof import('../../music-engine/services/project-binding-service');
          void runPostSaveBlobRefreshes(projectBindingService.getCurrentProject()?.id ?? null);
        }
      } catch {
        // Blob refresh must never break the save path.
      }
    }
  } catch (error: unknown) {
    console.warn('[debouncedProjectSave] Save threw:', error);
  } finally {
    saveInFlight = false;
    lastSaveCompletedAtMs = Date.now();
    for (const listener of saveCompletedListeners) {
      try {
        listener();
      } catch {
        // a listener never breaks the save path
      }
    }
    // If somebody requested another save while this one was running,
    // re-enter through the debounce + spacing gates instead of re-running
    // immediately — the immediate re-run is what chained saves back-to-back
    // under a continuous mutation stream (2026-07-26). Explicit flush callers
    // drain this armed state synchronously in flushPendingProjectSave().
    if (resaveRequested) {
      resaveRequested = false;
      if (pendingEngine) {
        armDebounceTimer();
      }
    }
  }
}

/**
 * Test-only: reset internal state. Used by unit tests to isolate cases.
 * Not exported from the main process barrel.
 */
export function __resetDebouncedProjectSaveForTesting(): void {
  if (pendingTimer) {
    clearTimeout(pendingTimer);
  }
  pendingTimer = null;
  pendingEngine = null;
  pendingFilePath = undefined;
  saveInFlight = false;
  resaveRequested = false;
  deferStartedAtMs = null;
  lastDeferredMs = 0;
  warnedAutosaveFailures.clear();
  lastSaveCompletedAtMs = 0;
  saveBatchDepth = 0;
  batchSavePending = false;
}
