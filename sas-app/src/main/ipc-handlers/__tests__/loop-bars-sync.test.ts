/**
 * Unit tests for syncDeckLoopBarsToScene — the shared helper that keeps a deck's
 * loopBars and the transport loop range in lock-step with the active scene's bar
 * count. This is the root-cause fix for "a 16-bar scene only loops 4 bars": the
 * deck/scene bar length used to drift, so a later BPM change sized the loop from
 * a stale deck.loopBars.
 */

import { syncDeckLoopBarsToScene, type LoopBarsSyncEngine } from '../loop-bars-sync';
import type { DeckId } from '../../../shared/types/deck.types';

const DECK = 'loop-a' as DeckId;

function makeEngine(
  initial: { loopBars: number; bpm: number },
  overrides?: { setLoopBarsOk?: boolean },
) {
  const calls = {
    deckSetLoopBars: [] as Array<{ deckId: string; bars: number }>,
    transportSetLoopRange: [] as Array<{ start: number; end: number }>,
  };
  let loopBars = initial.loopBars;
  const bpm = initial.bpm;
  const setLoopBarsOk = overrides?.setLoopBarsOk ?? true;

  const engine: LoopBarsSyncEngine = {
    deckGetState: async () => ({ ok: true, data: { state: { loopBars, bpm } } }),
    deckSetLoopBars: async (deckId, bars) => {
      calls.deckSetLoopBars.push({ deckId, bars });
      if (setLoopBarsOk) loopBars = bars; // reflect change so the post-update read sees it
      return setLoopBarsOk ? { ok: true } : { ok: false, error: 'engine refused' };
    },
    transportSetLoopRange: async (start, end) => {
      calls.transportSetLoopRange.push({ start, end });
      return undefined;
    },
  };
  return { engine, calls, getLoopBars: () => loopBars };
}

describe('syncDeckLoopBarsToScene', () => {
  it('sets deck.loopBars when it differs from the scene', async () => {
    const { engine, calls, getLoopBars } = makeEngine({ loopBars: 4, bpm: 120 });
    await syncDeckLoopBarsToScene(engine, DECK, 16, { resizeTransport: false });
    expect(calls.deckSetLoopBars).toEqual([{ deckId: DECK, bars: 16 }]);
    expect(getLoopBars()).toBe(16);
    expect(calls.transportSetLoopRange).toEqual([]); // resizeTransport=false
  });

  it('is a pure no-op when deck.loopBars already matches and resize is off', async () => {
    const { engine, calls } = makeEngine({ loopBars: 8, bpm: 120 });
    await syncDeckLoopBarsToScene(engine, DECK, 8, { resizeTransport: false });
    expect(calls.deckSetLoopBars).toEqual([]);
    expect(calls.transportSetLoopRange).toEqual([]);
  });

  it('resizes the transport loop range from the POST-update loopBars + bpm', async () => {
    // 4 → 16 bars at 120 BPM: 16 bars × 4 beats × (60/120) = 32s.
    const { engine, calls } = makeEngine({ loopBars: 4, bpm: 120 });
    await syncDeckLoopBarsToScene(engine, DECK, 16, { resizeTransport: true });
    expect(calls.deckSetLoopBars).toEqual([{ deckId: DECK, bars: 16 }]);
    expect(calls.transportSetLoopRange).toEqual([{ start: 0, end: 32 }]);
  });

  it('regression: 16-bar scene @ 160 BPM loops 24s, not the stale-4-bar 6s', async () => {
    // The exact failing case from output.log: deck stuck at 4 bars, scene is 16,
    // tempo jumped to 160. Correct loop = 16 × 4 × (60/160) = 24s (was 6s).
    const { engine, calls } = makeEngine({ loopBars: 4, bpm: 160 });
    await syncDeckLoopBarsToScene(engine, DECK, 16, { resizeTransport: true });
    expect(calls.transportSetLoopRange).toEqual([{ start: 0, end: 24 }]);
  });

  it('still resizes the transport range when loopBars already matches (defensive)', async () => {
    // loopBars already 16, but a BPM/scene re-sync should still assert the range.
    const { engine, calls } = makeEngine({ loopBars: 16, bpm: 160 });
    await syncDeckLoopBarsToScene(engine, DECK, 16, { resizeTransport: true });
    expect(calls.deckSetLoopBars).toEqual([]); // no change needed
    expect(calls.transportSetLoopRange).toEqual([{ start: 0, end: 24 }]);
  });

  it('never resizes the transport range when resizeTransport is false', async () => {
    const { engine, calls } = makeEngine({ loopBars: 2, bpm: 90 });
    await syncDeckLoopBarsToScene(engine, DECK, 8, { resizeTransport: false });
    expect(calls.deckSetLoopBars).toEqual([{ deckId: DECK, bars: 8 }]);
    expect(calls.transportSetLoopRange).toEqual([]);
  });

  it('does not resize (or throw) when deckSetLoopBars fails', async () => {
    const { engine, calls } = makeEngine({ loopBars: 4, bpm: 120 }, { setLoopBarsOk: false });
    await expect(
      syncDeckLoopBarsToScene(engine, DECK, 16, { resizeTransport: true })
    ).resolves.toBeUndefined();
    expect(calls.deckSetLoopBars).toEqual([{ deckId: DECK, bars: 16 }]);
    expect(calls.transportSetLoopRange).toEqual([]); // bailed after the failed set
  });
});
