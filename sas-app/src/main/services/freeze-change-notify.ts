/**
 * S-124 — the per-track freeze push. The freeze/unfreeze primitives call this
 * right after a track's freeze state COMMITS (the DB row flipped), so the
 * renderer's ❄ counts (scene tab n/m, the project "Freeze ALL" n/m, the row
 * badges) tick once per track — 0/7 → 1/7 → … — in step with the per-track
 * "Freezing track" toast, instead of jumping when a whole batch resolves.
 * One push for every entry point: the scene ❄, Freeze ALL, the agent tools.
 *
 * Best-effort, like the auto-unfreeze poke: headless (tests, CI) has no window.
 */

export const FREEZE_TRACK_CHANGED_CHANNEL = 'freeze:track-changed';

export interface FreezeTrackChangedPayload {
  /** The ENGINE track id whose freeze state just changed. */
  trackId: string;
  /** Its state now: true = frozen, false = live. */
  frozen: boolean;
}

/** D-089 phase 2: main-process listeners (the stem trickle looks for new stems after a freeze). */
const listeners = new Set<(payload: FreezeTrackChangedPayload) => void>();

/** Listen for freeze / unfreeze commits in the main process. Returns the unsubscribe. */
export function onFreezeTrackChanged(listener: (payload: FreezeTrackChangedPayload) => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

export async function notifyFreezeTrackChanged(payload: FreezeTrackChangedPayload): Promise<void> {
  for (const listener of listeners) {
    try {
      listener(payload);
    } catch {
      /* a listener's failure never blocks the freeze */
    }
  }
  try {
    const { BrowserWindow } = await import('electron');
    for (const win of BrowserWindow.getAllWindows()) {
      win.webContents.send(FREEZE_TRACK_CHANGED_CHANNEL, payload);
    }
  } catch {
    /* headless (tests, CI) — no window to poke */
  }
}
