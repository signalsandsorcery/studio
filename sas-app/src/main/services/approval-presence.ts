/**
 * S-645 (D-499 headless): is an approval consumer attached?
 *
 * The approval gate (`approval-gate.ts`) may WAIT for an answer only while
 * the app's window can show the question and someone can see it. Attached
 * means all of:
 *   - a main window exists and is not destroyed,
 *   - its renderer is alive (webContents not destroyed, not crashed),
 *   - it is visible, or minimised to the dock, or the whole app is hidden
 *     (Cmd-H; `isAppHidden`) — the user is one click away in each case.
 *     A window on another Space still reports visible (not verified live).
 * A window that was closed (macOS hides it and keeps the app resident) or
 * never shown is NOT attached: a request answers at once. The in-chat card
 * additionally needs a live chat turn (the renderer's event listener is
 * registered only during one); `ipc-chat-plugin.ts` checks that itself.
 *
 * `watchDetach` lets a pending card / modal answer when the window goes away
 * mid-prompt instead of hanging: `closed`, a destroyed or gone renderer fire
 * at once; `hide` and `close` only re-check (on a 0 ms timer, after the
 * close-to-dock handler has hidden the window), so Cmd-H — which hides
 * windows too — does not detach.
 */

import type { BrowserWindow } from 'electron';
import type { ApprovalPresence } from './approval-gate';

type RecheckEvent = 'hide' | 'close';
type ContentsEvent = 'render-process-gone' | 'destroyed';

/** The window is on the screen or one click away: in the Dock, or the whole app is hidden (Cmd-H). */
export const canBeSeen = (win: Pick<BrowserWindow, 'isVisible' | 'isMinimized'>, isAppHidden: () => boolean): boolean =>
  win.isVisible() || win.isMinimized() || isAppHidden();

/** Each probe guarded: a method that is missing or throws reads as "not attached". */
function attached(win: BrowserWindow | null, isAppHidden: () => boolean): boolean {
  if (!win) return false;
  try {
    if (win.isDestroyed()) return false;
    const contents = win.webContents;
    if (!contents || contents.isDestroyed() || contents.isCrashed()) return false;
    return canBeSeen(win, isAppHidden);
  } catch {
    return false;
  }
}

/**
 * @param getMainWindow the app's main window (null before it exists / after it is gone).
 * @param isAppHidden `app.isHidden()` on macOS (Cmd-H); default: never hidden.
 */
export function windowApprovalPresence(
  getMainWindow: () => BrowserWindow | null,
  isAppHidden: () => boolean = (): boolean => false,
): ApprovalPresence {
  return {
    isAttached: () => attached(getMainWindow(), isAppHidden),
    watchDetach(onDetach: () => void): () => void {
      const win = getMainWindow();
      if (!attached(win, isAppHidden) || !win) {
        onDetach();
        return () => undefined;
      }
      const contents = win.webContents;
      let done = false;
      const remove = (): void => {
        for (const e of RECHECK_EVENTS) safely(() => win.removeListener(e as 'hide', recheck));
        safely(() => win.removeListener('closed', fire));
        for (const e of CONTENTS_EVENTS) safely(() => contents.removeListener(e as 'destroyed', fire));
      };
      const fire = (): void => {
        if (done) return;
        done = true;
        remove();
        onDetach();
      };
      // Re-read after the event's own handlers ran (the close-to-dock hide happens in a 'close' listener).
      const recheck = (): void => {
        setTimeout(() => {
          if (!done && !attached(getMainWindow(), isAppHidden)) fire();
        }, 0);
      };
      for (const e of RECHECK_EVENTS) win.on(e as 'hide', recheck);
      win.on('closed', fire);
      for (const e of CONTENTS_EVENTS) contents.on(e as 'destroyed', fire);
      return () => {
        if (done) return;
        done = true;
        remove();
      };
    },
  };
}

const RECHECK_EVENTS: readonly RecheckEvent[] = ['hide', 'close'];
const CONTENTS_EVENTS: readonly ContentsEvent[] = ['render-process-gone', 'destroyed'];

function safely(fn: () => void): void {
  try {
    fn();
  } catch {
    // A destroyed emitter: nothing left to unsubscribe from.
  }
}
