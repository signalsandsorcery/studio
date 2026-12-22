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

/** Select the workstation and keep the explicit installer smoke-test opt-in independent. */
export function rendererLaunchPolicy(isPackaged: boolean, env: Readonly<NodeJS.ProcessEnv>) {
  const explicitTestServer = env.ENABLE_TEST_SERVER === 'true';
  if (isPackaged) return { developmentUrl: null, startTestServer: explicitTestServer };

  const developmentUrl = env.VITE_DEV_SERVER_URL ||
    (env.NODE_ENV === 'production' ? null : 'http://localhost:5173');
  return { developmentUrl, startTestServer: developmentUrl !== null || explicitTestServer };
}

/** One local document per window. Only its load promise may authorize recovery. */
export function localRendererRecovery(port: {
  live(): boolean;
  visible(): boolean;
  load(): Promise<void>;
  report(stage: 'load' | 'dialog'): void;
  prompt(retry: boolean): Promise<boolean>;
  quit(): void;
}) {
  let phase: 'idle' | 'loading' | 'deferred' | 'dialog' | 'quitting' | 'done' = 'idle';
  let visibility = 0;
  let retried = false;

  async function present(): Promise<void> {
    if (phase !== 'deferred' || !port.live() || !port.visible()) return;
    phase = 'dialog';
    const epoch = visibility;
    let retry = false;
    try { retry = await port.prompt(!retried); }
    catch { port.report('dialog'); }
    if (!port.live()) return;
    if (epoch !== visibility || !port.visible()) {
      phase = 'deferred';
      return present();
    }
    if (retry && !retried) {
      retried = true;
      phase = 'idle';
      return start();
    }
    phase = 'quitting';
    port.quit();
  }

  async function start(): Promise<void> {
    if (phase !== 'idle' || !port.live()) return;
    phase = 'loading';
    try {
      await port.load();
      phase = 'done';
    } catch (error) {
      phase = 'done';
      const failure = error as { code?: string; errno?: number } | null;
      if (!port.live() || failure?.code === 'ERR_ABORTED' || failure?.errno === -3) return;
      port.report('load');
      phase = 'deferred';
      return present();
    }
  }

  function quitCancelled() {
    if (phase === 'quitting') phase = 'deferred';
    return present();
  }

  return { start, present, quitCancelled, hidden: () => { visibility++; } };
}

type CaptureState = ReturnType<typeof import('./services/core-recording-store').recordingControl.read>;

/** A window close is never permission to finalize a take. Explicit Stop keeps the window open. */
export function recordingCloseGuard(
  read: () => CaptureState,
  choose: (phase: CaptureState['phase']) => Promise<boolean>,
  warn: () => void,
): () => boolean {
  let showing = false;
  return () => {
    if (showing) return true;
    const state = read();
    if (state.phase === 'idle') return false;
    showing = true;
    void (async () => {
      try {
        const stop = await choose(state.phase);
        if (stop && state.phase === 'live') {
          // The store reserves Stop synchronously. Release the dialog guard so
          // another close can show its pending status without sending again.
          void state.stop().then(result => { if (!result.ok) warn(); }, warn);
        }
      } catch { warn(); }
      finally { showing = false; }
    })();
    return true;
  };
}

/** Keep the actual window available to the existing save prompt until quit is committed. */
export function routeWindowClose(
  event: { preventDefault(): void }, platform: NodeJS.Platform, quitting: boolean,
  hold: () => boolean, hide: () => void, quit: () => void,
): void {
  event.preventDefault();
  if (quitting || hold()) return;
  if (shouldHideWindowOnClose(platform, false)) hide();
  else quit();
}

type RestartReply = { success: boolean; message?: string };

/** One restart attempt owns one cleanup decision. Ordinary Quit cannot inherit a cancelled intent. */
export function makeRestartRequest(prepare: () => Promise<boolean>, commit: () => void) {
  let pending: Promise<RestartReply> | undefined;
  let terminal = false;
  return (): Promise<RestartReply> => {
    if (pending) return pending;
    if (terminal) return Promise.resolve({ success: false, message: 'Exit already committed.' });
    pending = Promise.resolve().then(prepare).then(approved => {
      if (!approved) return { success: false, message: 'Restart cancelled. Choose Restart Now to try again.' };
      terminal = true;
      commit();
      return { success: true };
    }).catch(() => ({ success: false, message: 'Studio could not restart.' }))
      .finally(() => { pending = undefined; });
    return pending;
  };
}
