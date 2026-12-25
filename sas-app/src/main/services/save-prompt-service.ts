/**
 * Save-changes gate before a user-initiated action that would leave the current document: app quit, or opening /
 * creating / switching to a different project.
 *
 * One question only: when a write failed, the last changes are in the engine's memory and leaving loses them
 * (unsaved-changes-prompt.ts). Else no dialog is ever shown. A core (.sasproject) project commits itself (S-483: the core commits within its
 * debounce, and project.close commits the rest), and the legacy prompt for the bound legacy project could not show:
 * the Rust-only app never binds one (D-672). The gate keeps its shape (callers abort on 'cancelled') and its answers:
 * 'skipped' with no window, 'clean' otherwise.
 *
 * Scope discipline: fired only from USER-initiated IPC gestures (⌘Q, File▸Open, File▸New, clicking another project).
 * Agent/CLI project switches and the engine/scanner-driven binding changes must NOT call this — blocking those would
 * violate the non-blocking-project-binding rule (see sas-app/CLAUDE.md).
 */

import type { BrowserWindow } from 'electron';
import { isCoreProjectOpen } from './core-project-state';
import { whenProjectDocumentSavesIdle } from './project-save-progress';

export type SaveGateReason = 'quit' | 'switch' | 'open' | 'new' | 'restart';

/**
 * Outcome of the gate. Callers PROCEED with the transition for every value
 * except `cancelled`, which means ABORT (keep the current project open).
 */
export type SaveGateResult =
  | 'clean' // nothing to save — proceed
  | 'skipped' // headless / no window — proceed (engine auto-save still ran)
  | 'saved' // user chose Save and it succeeded — proceed
  | 'discarded' // user chose Don't Save — proceed
  | 'cancelled'; // user chose Cancel (or backed out of Save As) — abort

let inFlight: { reason: SaveGateReason; answer: Promise<SaveGateResult> } | null = null;

async function runPrompt(mainWindow: BrowserWindow | null | undefined, reason: SaveGateReason): Promise<SaveGateResult> {
  // Headless / no window (tests, CI, build scripts) — can't prompt; proceed.
  if (!mainWindow || mainWindow.isDestroyed()) return 'skipped';
  // S-483 (doc 12 §2.2, §6 Q8): no prompt for a core project: the core commits within its debounce, and
  // project.close commits the rest.
  if (isCoreProjectOpen()) return (await import('./unsaved-changes-prompt')).askAboutUnsaved(mainWindow, reason);
  // The wait for an in-flight legacy `.sas` write is kept as it was (the gate's timing is unchanged); with the legacy
  // export gone nothing begins one, so it resolves after one macrotask hop.
  await whenProjectDocumentSavesIdle();
  // S-591C: nothing else is ever left to save. The legacy prompt (Save / Don't Save / Cancel) asked only for the bound
  // legacy project (projectBindingService.getCurrentProject()), which the Rust-only app never sets (the binding store
  // is retired, D-672): it always answered 'clean' here, dirty or not. Its Save, the legacy `.sas` export
  // (project-document-save.ts), threw at its first getDatabase(); both are gone.
  return 'clean';
}

/**
 * Show the Save-changes prompt if the current document is dirty. Single-slot:
 * a concurrent call coalesces onto the in-flight prompt so two dialogs can
 * never stack. "Without the last change" was said for one door: another one that waited stays shut.
 */
export function promptSaveIfDirty(
  mainWindow: BrowserWindow | null | undefined,
  reason: SaveGateReason
): Promise<SaveGateResult> {
  if (inFlight) {
    return inFlight.reason === reason ? inFlight.answer
      : inFlight.answer.then((answer) => (answer === 'discarded' ? 'cancelled' : answer));
  }
  const answer = runPrompt(mainWindow, reason).finally(() => {
    inFlight = null;
  });
  inFlight = { reason, answer };
  return answer;
}

/** Test-only: clear the in-flight slot. */
export function __resetSavePromptForTesting(): void {
  inFlight = null;
}
