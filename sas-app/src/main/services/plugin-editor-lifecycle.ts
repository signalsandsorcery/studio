/**
 * plugin-editor-lifecycle: native plugin/FX editor windows close with the
 * S&S window and with the project (S-046, D-031).
 *
 * Steve: "When I add a plugin, fx or synth, close the app, the plugin or fx
 * GUI remains open. [...] Also switch projects should kill the GUIs right?"
 *
 * The editor windows belong to the engine (in-process plugins, the sandboxed
 * plugin-host child, the master monitor chain), so hiding the S&S window on
 * macOS, switching projects or quitting left them floating. One helper asks
 * the engine to close them all (`plugin.closeAllEditors`) from:
 *   - window hide (macOS close = hide): fire-and-forget, never holds the hide;
 *   - project switch / open / new / import: awaited BEFORE the engine unloads
 *     the outgoing project (the engine also closes them on unload; this is
 *     belt-and-braces);
 *   - real quit: awaited, with a tighter bound, before the save and the
 *     engine stop.
 *
 * Every call is wall-clock BOUNDED and NEVER throws. A wedged message thread,
 * a missing engine, or an engine binary that predates the RPC (reported as
 * 'unsupported' from the structured METHOD_NOT_FOUND code, logged once by the
 * engine client) must never hold up a hide, a switch or a quit.
 *
 * Nothing app-side records which editors are open, so nothing re-opens them
 * on 'activate' or carries them into the next project.
 */

import type { CloseAllEditorsOutcome } from '../../audio-engine/bridge-interface';

export type EditorCloseReason = 'window-hide' | 'project-switch' | 'project-import' | 'quit';

/** Wall-clock bound for hide and project switch: engine acquisition + the RPC. */
export const CLOSE_EDITORS_BOUND_MS = 3000;

/** Tighter bound on quit: the engine stop that follows ends the editors anyway. */
export const CLOSE_EDITORS_QUIT_BOUND_MS = 2000;

/** The engine's outcome, or why the helper never got one. */
export type BoundedCloseOutcome = CloseAllEditorsOutcome | { status: 'no-engine'; error: string };

/** The one engine-client capability this helper needs. Test mocks may lack it. */
export interface EditorCloser {
  closeAllPluginEditors?: (timeoutMs?: number) => Promise<CloseAllEditorsOutcome>;
}

export interface CloseEditorsDeps {
  /** Engine acquisition; defaults to the shared EngineClient. */
  getEngine?: () => Promise<EditorCloser | null | undefined>;
}

const OUTCOME_STATUSES: ReadonlySet<string> = new Set(['closed', 'unsupported', 'timeout', 'failed']);

function isCloseAllEditorsOutcome(value: unknown): value is CloseAllEditorsOutcome {
  if (typeof value !== 'object' || value === null) return false;
  const status = (value as { status?: unknown }).status;
  return typeof status === 'string' && OUTCOME_STATUSES.has(status);
}

async function loadSharedEditorEngine(): Promise<EditorCloser> {
  const { getSharedEngine } = await import('../../audio-engine/engine-client');
  return getSharedEngine();
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function attemptClose(
  getEngine: () => Promise<EditorCloser | null | undefined>,
  rpcTimeoutMs: number
): Promise<BoundedCloseOutcome> {
  let engine: EditorCloser | null | undefined;
  try {
    engine = await getEngine();
  } catch (err: unknown) {
    return { status: 'no-engine', error: errorText(err) };
  }
  if (!engine || typeof engine.closeAllPluginEditors !== 'function') {
    return { status: 'no-engine', error: 'the engine client has no closeAllPluginEditors' };
  }
  try {
    const outcome: unknown = await engine.closeAllPluginEditors(rpcTimeoutMs);
    return isCloseAllEditorsOutcome(outcome)
      ? outcome
      : { status: 'failed', error: 'closeAllPluginEditors returned no outcome' };
  } catch (err: unknown) {
    return { status: 'failed', error: errorText(err) };
  }
}

function logOutcome(reason: EditorCloseReason, boundMs: number, outcome: BoundedCloseOutcome): void {
  switch (outcome.status) {
    case 'closed':
      if (outcome.closed > 0) {
        console.log(`[PluginEditors] Closed ${outcome.closed} plugin editor window(s) on ${reason}`);
      }
      return;
    case 'unsupported':
      // The engine client already logged this once; stay quiet on every call.
      return;
    case 'timeout':
      console.warn(`[PluginEditors] No reply to plugin.closeAllEditors within ${boundMs}ms on ${reason}; carrying on`);
      return;
    case 'failed':
      console.warn(`[PluginEditors] plugin.closeAllEditors failed on ${reason}: ${outcome.error}`);
      return;
    case 'no-engine':
      console.warn(`[PluginEditors] Editors not closed on ${reason}: no engine (${outcome.error})`);
      return;
  }
}

/**
 * Ask the engine to close every open plugin/FX editor window, waiting at most
 * `boundMs` (engine acquisition included). Resolves with what happened;
 * never rejects.
 */
export async function closeAllPluginEditorsBounded(
  reason: EditorCloseReason,
  boundMs: number = CLOSE_EDITORS_BOUND_MS,
  deps: CloseEditorsDeps = {}
): Promise<BoundedCloseOutcome> {
  const getEngine = deps.getEngine ?? loadSharedEditorEngine;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<BoundedCloseOutcome>((resolve) => {
    timer = setTimeout(() => resolve({ status: 'timeout' }), boundMs);
  });
  let outcome: BoundedCloseOutcome;
  try {
    outcome = await Promise.race([attemptClose(getEngine, boundMs), bound]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  logOutcome(reason, boundMs, outcome);
  return outcome;
}
