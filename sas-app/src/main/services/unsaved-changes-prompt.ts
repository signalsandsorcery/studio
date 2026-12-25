/**
 * The question before a person leaves a project whose last changes could not be saved (the disk is full, or its folder
 * can't be written): they are in the engine's memory only and would be gone. Asked by the window's own doors; commands
 * and tools get the refusal `OUTGOING_UNSAVED` instead.
 */
import { dialog, type BrowserWindow, type MessageBoxOptions } from 'electron';
import { isServerMode } from '../server-mode';
import { onCoreWriteResumed } from './core-project-state';
import { keepUnsavedAdvice, unsavedInMemoryMessage, type UnsavedInMemory } from './core-project-notices';
import type { SaveGateReason, SaveGateResult } from './save-prompt-service';

const WITHOUT: Record<SaveGateReason, (what: string, them: string) => string> = {
  quit: (_what, them) => `Quit without ${them}`,
  restart: (_what, them) => `Restart without ${them}`,
  open: (what) => `Open without the ${what}`,
  switch: (what) => `Open without the ${what}`,
  new: (what) => `New project without the ${what}`,
};

export function unsavedQuestion(left: UnsavedInMemory, reason: SaveGateReason): MessageBoxOptions {
  const [what, them] = left.changes === 1 ? ['last change', 'it'] : [`last ${left.changes} changes`, 'them'];
  return {
    type: 'warning',
    message: left.changes === 1 ? 'Your last change is not saved' : `Your last ${left.changes} changes are not saved`,
    detail: `${unsavedInMemoryMessage(left)}\n\n${keepUnsavedAdvice(left)}`,
    buttons: ['Save As…', WITHOUT[reason](what, them), 'Cancel'],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  };
}

let shutDown: (() => void) | null = null;

/** The computer shuts down or signs the user out: a question that stands open must not hold it up. */
export function endUnsavedQuestion(): void {
  shutDown?.();
}

export async function askAboutUnsaved(mainWindow: BrowserWindow, reason: SaveGateReason): Promise<SaveGateResult> {
  const { unsavedInMemory } = await import('./core-project-session');
  let ending = false;
  let close = new AbortController();
  shutDown = () => { ending = true; close.abort(); };
  // Everything is saved after all while the question stands: it goes away, and the door opens.
  const offSaved = onCoreWriteResumed(() => close.abort());
  /** The button that was pressed, or null when the question went away by itself. */
  const ask = async (options: MessageBoxOptions): Promise<number | null> => {
    const { signal } = (close = new AbortController());
    const all = { ...options, signal };
    // macOS closes only a question that hangs on a window by itself, so the wait ends here in any case.
    const gone = new Promise<null>((resolve) => signal.addEventListener('abort', () => resolve(null)));
    // A window that is hidden shows no sheet: the question stands alone then.
    const answer = mainWindow.isVisible() ? dialog.showMessageBox(mainWindow, all) : dialog.showMessageBox(all);
    return Promise.race([answer.then(({ response }) => (signal.aborted ? null : response)), gone]);
  };
  try {
    for (;;) {
      const left = await unsavedInMemory();
      if (!left) return 'clean';
      // Nobody looks at a server without a window: it quits as it is told, and its next start says what was not saved.
      if (ending || (isServerMode() && !mainWindow.isVisible())) return 'skipped';
      const pressed = await ask(unsavedQuestion(left, reason));
      if (pressed === null) continue;
      if (pressed === 1) return 'discarded';
      if (pressed !== 0) return 'cancelled';
      const { saveOpenProjectAs } = await import('../ipc-handlers/project-lifecycle');
      const saved = await saveOpenProjectAs(mainWindow);
      if (saved.success) return 'saved';
      // Back at the file window, or a copy that did not work: the question again, never a way on.
      if (!saved.cancelled) await ask({ type: 'error', message: 'Save As did not work', detail: saved.error, buttons: ['OK'] });
    }
  } finally {
    offSaved();
    shutDown = null;
  }
}
