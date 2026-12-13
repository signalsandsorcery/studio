/**
 * Pure decision helpers for the main-window lifecycle.
 *
 * Extracted so the black-screen regression can be locked without booting the
 * Electron main entry (index.ts). Background:
 *
 * On macOS, closing the window does NOT quit the app. The old close handler
 * destroyed the window (and stopped the audio engine); reopening via the dock
 * then re-ran createWindow(), which re-runs process-global one-time init —
 * `protocol.handle('sas-plugin')` and the `ipcMain.handle(...)` registrations.
 * Those throw on a second call ("Failed to register protocol", "Attempted to
 * register a second handler for 'settings:get'"). The second throw was an
 * unhandled rejection that aborted createWindow() before the renderer loaded —
 * a black screen that never recovered — while the engine sat dead in an endless
 * ECONNREFUSED reconnect loop.
 *
 * The fix keeps a single window alive: hide it on close and re-show it on
 * reactivation, so createWindow() (and its one-time init) runs exactly once.
 * These two predicates are that policy; if either regresses, the black screen
 * (or an un-quittable app) comes back — see window-reinit-idempotency.test.ts.
 */

/** Minimal shape of the parts of a BrowserWindow this policy inspects. */
export interface WindowLike {
  isDestroyed(): boolean;
}

/**
 * Should closing the window HIDE it (keep it + the audio engine alive) instead
 * of destroying it?
 *
 * True only on macOS and only when a real quit is not underway. During an actual
 * quit (`isQuitting`) the window must be allowed to close so the app can exit.
 * On non-darwin platforms the window closes normally (`window-all-closed` quits).
 */
export function shouldHideWindowOnClose(
  platform: NodeJS.Platform,
  isQuitting: boolean,
): boolean {
  return platform === 'darwin' && !isQuitting;
}

/**
 * On reactivation (macOS dock click), should the existing window be re-shown
 * rather than a fresh one created? True whenever a non-destroyed window still
 * exists — reusing it avoids re-running createWindow()'s one-time global init.
 */
export function shouldReuseExistingWindow(
  win: WindowLike | null | undefined,
): boolean {
  return !!win && !win.isDestroyed();
}
