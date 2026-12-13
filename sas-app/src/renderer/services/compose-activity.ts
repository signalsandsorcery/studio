/**
 * S-222 (D-094): what Compose's background work may skip. While the ARRANGEMENT owns playback, the
 * composition Edit is gated silent (CompositionOutputGate) — its per-track meters can only read the
 * floor, so the panels' ~30 Hz meter polls are pure IPC + engine work. The arrangement editor reports
 * its playing state here; the renderer plugin host answers the polls locally while it plays.
 */
let arrangementPlaying = false;
const arrangementPlayingListeners = new Set<(playing: boolean) => void>();

/** The arrangement editor: the arrangement owns playback (true) or not (false). */
export function setArrangementPlaying(playing: boolean): void {
  if (arrangementPlaying === playing) return;
  arrangementPlaying = playing;
  for (const listener of arrangementPlayingListeners) listener(playing);
}

/** S-228: does the arrangement own playback now? */
export function isArrangementPlaying(): boolean {
  return arrangementPlaying;
}

/** S-228: told on every change of `isArrangementPlaying()` (the master meter's cadence). Returns the unsubscribe. */
export function onArrangementPlayingChange(listener: (playing: boolean) => void): () => void {
  arrangementPlayingListeners.add(listener);
  return (): void => {
    arrangementPlayingListeners.delete(listener);
  };
}

/** Compose is gated silent: its meters read the floor without asking the engine. */
export function composeMetersPaused(): boolean {
  return arrangementPlaying;
}

/**
 * Coalesce a global read every panel asks at once (e.g. "is any track soloed?" after each
 * trackStateChanged — one engine track list per panel per event, S-219): one call in flight, its
 * answer reused for `reuseMs` after it lands.
 */
export function coalesced<T>(read: () => Promise<T>, reuseMs: number, now: () => number = Date.now): () => Promise<T> {
  let inFlight: Promise<T> | null = null;
  let last: { at: number; value: T } | null = null;
  return (): Promise<T> => {
    if (last && now() - last.at < reuseMs) return Promise.resolve(last.value);
    if (inFlight) return inFlight;
    inFlight = read()
      .then((value) => {
        last = { at: now(), value };
        return value;
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  };
}
