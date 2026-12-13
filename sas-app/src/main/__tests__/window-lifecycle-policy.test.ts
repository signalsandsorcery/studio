/**
 * Regression: the macOS window close/reopen cycle must not re-run createWindow()'s
 * one-time process-global init.
 *
 * Field crash (output.log 37763-38344): on macOS, closing the window did not quit
 * the app; reopening re-ran createWindow(), which re-registered the sas-plugin://
 * protocol and the ipcMain handlers. The second registration threw "Attempted to
 * register a second handler for 'settings:get'" — an unhandled rejection that
 * aborted createWindow() before the renderer loaded (black screen that never
 * recovered), while the audio engine sat dead in an endless ECONNREFUSED loop.
 *
 * The fix keeps ONE window alive: hide it on close, re-show it on reactivation,
 * so createWindow() (and its one-time init) runs exactly once. These tests lock
 * the two decision points of that policy — if either regresses to the old
 * destroy-and-recreate behaviour, the black screen returns.
 */

import { describe, it, expect } from '@jest/globals';
import {
  shouldHideWindowOnClose,
  shouldReuseExistingWindow,
} from '../window-lifecycle-policy';

describe('window lifecycle policy (black-screen regression)', () => {
  describe('shouldHideWindowOnClose', () => {
    it('hides (keeps window + engine alive) on macOS when not quitting', () => {
      // The load-bearing case: a plain window close on macOS must NOT destroy the
      // window, or reopening re-runs createWindow() and crashes.
      expect(shouldHideWindowOnClose('darwin', false)).toBe(true);
    });

    it('allows the window to close on macOS during a real quit', () => {
      // Cmd-Q / before-quit sets isQuitting — the window must actually close so
      // the app can exit (otherwise the app becomes un-quittable).
      expect(shouldHideWindowOnClose('darwin', true)).toBe(false);
    });

    it('never hides on non-macOS platforms (window-all-closed quits there)', () => {
      expect(shouldHideWindowOnClose('win32', false)).toBe(false);
      expect(shouldHideWindowOnClose('linux', false)).toBe(false);
    });
  });

  describe('shouldReuseExistingWindow', () => {
    it('reuses a live window instead of creating a second one', () => {
      const liveWindow = { isDestroyed: () => false };
      // Reuse (re-show) — must NOT fall through to createWindow() again.
      expect(shouldReuseExistingWindow(liveWindow)).toBe(true);
    });

    it('does not reuse a destroyed window', () => {
      const destroyedWindow = { isDestroyed: () => true };
      expect(shouldReuseExistingWindow(destroyedWindow)).toBe(false);
    });

    it('does not reuse when there is no window', () => {
      expect(shouldReuseExistingWindow(null)).toBe(false);
      expect(shouldReuseExistingWindow(undefined)).toBe(false);
    });
  });
});
