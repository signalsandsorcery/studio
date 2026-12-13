/**
 * Playhead position as a subscription store, OUTSIDE React state. The
 * transport writes it once per animation frame; consumers that need
 * frame-rate updates (waveform playhead, grid overlay) subscribe and paint
 * imperatively. React re-renders only for coarse derivatives — the m:ss
 * readout, the playing-section chip. A 60 Hz setState here reconciled the
 * entire Player tree every frame, which is what made playback feel broken
 * on phones.
 */
export interface PlaybackPositionStore {
  get(): number;
  /** Set + notify. Equal values are swallowed — callers may write per frame. */
  set(seconds: number): void;
  subscribe(listener: (seconds: number) => void): () => void;
}

export function createPlaybackPositionStore(initial = 0): PlaybackPositionStore {
  let current = initial;
  const listeners = new Set<(seconds: number) => void>();
  return {
    get: () => current,
    set: (seconds) => {
      if (seconds === current) return;
      current = seconds;
      for (const listener of listeners) listener(seconds);
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
