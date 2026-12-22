/**
 * Browser-mode deck phase snapshot & listener controller for `deck.onPhaseUpdate`.
 */

export interface BrowserDeckPhaseSnapshot {
  deckId: string;
  phase: number;
  currentBar: number;
  currentBeat: number;
  playing: boolean;
}

export interface BrowserAudioPhaseSource {
  getState(): {
    playing: boolean;
    bpm: number;
    beatsPerBar: number;
    positionBeats: number;
  };
  onStateChanged(
    cb: (state: { playing: boolean; bpm: number; positionBeats: number }) => void,
  ): () => void;
}

export function computeDeckPhaseSnapshot(opts: {
  deckId: string;
  positionBeats: number;
  beatsPerBar: number;
  loopBars: number;
  playing: boolean;
}): BrowserDeckPhaseSnapshot {
  const safeBeatsPerBar = Number.isFinite(opts.beatsPerBar) && opts.beatsPerBar >= 1 ? opts.beatsPerBar : 4;
  const safeLoopBars = Number.isFinite(opts.loopBars) && opts.loopBars >= 1 ? opts.loopBars : 4;
  const safePos = Number.isFinite(opts.positionBeats) && opts.positionBeats >= 0 ? opts.positionBeats : 0;
  const loopBeats = safeLoopBars * safeBeatsPerBar;
  const beatInLoop = loopBeats > 0 ? safePos % loopBeats : 0;

  return {
    deckId: opts.deckId || 'A',
    phase: loopBeats > 0 ? beatInLoop / loopBeats : 0,
    currentBar: Math.floor(beatInLoop / safeBeatsPerBar) + 1,
    currentBeat: Math.floor(beatInLoop % safeBeatsPerBar) + 1,
    playing: Boolean(opts.playing),
  };
}

export function createBrowserDeckPhaseController(audio: BrowserAudioPhaseSource) {
  let activeDeckId = 'A';
  let loopBars = 4;
  let loopBarsNow: (() => number | null | undefined) | null = null;
  const listeners = new Set<(snapshot: BrowserDeckPhaseSnapshot) => void>();
  let unsubAudio: (() => void) | null = null;

  const liveLoopBars = (): number => {
    const live = loopBarsNow?.();
    return typeof live === 'number' && Number.isFinite(live) && live > 0 ? live : loopBars;
  };

  const emitFromAudio = (): void => {
    if (listeners.size === 0) return;
    const st = audio.getState();
    const snap = computeDeckPhaseSnapshot({
      deckId: activeDeckId,
      positionBeats: st.positionBeats,
      beatsPerBar: st.beatsPerBar,
      loopBars: liveLoopBars(),
      playing: st.playing,
    });
    for (const cb of listeners) {
      try {
        cb(snap);
      } catch {
        // Never break other phase listeners if one throws
      }
    }
  };

  return {
    setActiveDeckId(deckId?: string | null): void {
      if (typeof deckId === 'string' && deckId.trim()) {
        activeDeckId = deckId.trim();
      }
    },
    setLoopBars(bars: number): void {
      if (Number.isFinite(bars) && bars > 0) {
        loopBars = bars;
      }
    },
    /**
     * The loop length is read from the project as each update is made, so no view has to send it (a deck that only
     * follows the project's active scene sends nothing). A length set with setLoopBars is used when this gives none.
     */
    readLoopBarsFrom(source: () => number | null | undefined): void {
      loopBarsNow = source;
    },
    onPhaseUpdate(cb: (snapshot: BrowserDeckPhaseSnapshot) => void): () => void {
      listeners.add(cb);
      if (!unsubAudio) {
        unsubAudio = audio.onStateChanged(() => emitFromAudio());
      }
      return () => {
        listeners.delete(cb);
        if (listeners.size === 0 && unsubAudio) {
          unsubAudio();
          unsubAudio = null;
        }
      };
    },
    emitNow: emitFromAudio,
  };
}
