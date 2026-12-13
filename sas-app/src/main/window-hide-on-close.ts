/**
 * What a macOS window close does once the policy says HIDE
 * (`shouldHideWindowOnClose`, see window-lifecycle-policy.ts).
 *
 * The window hides FIRST and synchronously. The engine-side effects then run
 * without being awaited: stop all playback (no audio with no window to control
 * it), and close every native plugin/FX editor window (S-046, D-031: Steve saw
 * plugin GUIs stay open after closing the app). A slow, wedged or older engine
 * must never hold the hide, so a throw or a rejection is logged and dropped.
 *
 * The engine PROCESS stays alive (instant reopen, no re-init crash path), and
 * the editors stay closed when the window is shown again: nothing app-side
 * records which editors were open, so 'activate' only re-shows the window.
 */

/** The part of a BrowserWindow this needs. */
export interface HideableWindow {
  hide(): void;
}

export interface HideOnCloseEffects {
  /** Stop the transport and every deck. Expected to be bounded or quick. */
  stopAllPlayback: () => Promise<void>;
  /** Close every native plugin/FX editor window. Bounded; never awaited here. */
  closeAllPluginEditors: () => Promise<unknown>;
}

function fireAndForget(label: string, effect: () => Promise<unknown>): void {
  try {
    void effect().catch((err: unknown) => {
      console.warn(`[Main] Window hide: ${label} failed:`, err);
    });
  } catch (err: unknown) {
    console.warn(`[Main] Window hide: ${label} failed:`, err);
  }
}

export function hideWindowOnClose(
  win: HideableWindow | null | undefined,
  effects: HideOnCloseEffects
): void {
  win?.hide();
  fireAndForget('stop playback', effects.stopAllPlayback);
  fireAndForget('close plugin editors', effects.closeAllPluginEditors);
}
