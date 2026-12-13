/**
 * applyTransportLoopWindow — THE transport loop-range chokepoint. Every
 * writer of the Edit-global transport loop range routes through it, so an
 * active sub-loop window (loop markers) survives BPM changes, bar-count
 * syncs, and scene switches instead of being silently clobbered back to
 * (0, fullScene). Also covers the meter-aware seconds math (the play path's
 * old inline computation was 4/4-only) and the playhead position discipline.
 *
 * Uses the REAL scene-loop-range-service singleton (pure in-memory) with a
 * structural fake engine, mirroring loop-bars-sync.test.ts.
 */

import {
  applyTransportLoopWindow,
  computeLoopWindowSeconds,
  syncDeckLoopBarsToScene,
  type LoopBarsSyncEngine,
} from '../loop-bars-sync';
import { getSceneLoopRangeService } from '../../services/scene-loop-range-service';

const DECK = 'loop-a';

interface FakeEngineOpts {
  loopBars: number;
  bpm: number;
  position?: number;
}

function makeEngine(opts: FakeEngineOpts) {
  const calls = {
    transportSetLoopRange: [] as Array<{ start: number; end: number }>,
    transportSetPosition: [] as number[],
    deckSetLoopBars: [] as Array<{ deckId: string; bars: number }>,
  };
  let loopBars = opts.loopBars;
  const engine: LoopBarsSyncEngine = {
    deckGetState: async () => ({ ok: true, data: { state: { loopBars, bpm: opts.bpm } } }),
    deckSetLoopBars: async (deckId, bars) => {
      calls.deckSetLoopBars.push({ deckId, bars });
      loopBars = bars;
      return { ok: true };
    },
    transportSetLoopRange: async (start, end) => {
      calls.transportSetLoopRange.push({ start, end });
      return undefined;
    },
    transportGetPosition: async () => ({ ok: true, data: opts.position ?? 0 }),
    transportSetPosition: async (seconds) => {
      calls.transportSetPosition.push(seconds);
      return undefined;
    },
  };
  return { engine, calls };
}

describe('computeLoopWindowSeconds', () => {
  it('full scene when no range', () => {
    expect(
      computeLoopWindowSeconds({ sceneBars: 16, bpm: 120, range: null })
    ).toEqual({ startSeconds: 0, endSeconds: 32 });
  });

  it('sub-range in 4/4', () => {
    // Bar 2 of 16 @ 120 BPM: bar = 2s → [2s, 4s)
    expect(
      computeLoopWindowSeconds({ sceneBars: 16, bpm: 120, range: { startBar: 1, endBar: 2 } })
    ).toEqual({ startSeconds: 2, endSeconds: 4 });
  });

  it('is meter-aware (6/8 bar = 3 quarter notes)', () => {
    expect(
      computeLoopWindowSeconds({
        sceneBars: 4,
        bpm: 120,
        timeSignature: '6/8',
        range: { startBar: 1, endBar: 2 },
      })
    ).toEqual({ startSeconds: 1.5, endSeconds: 3 });
  });
});

describe('applyTransportLoopWindow', () => {
  const svc = getSceneLoopRangeService();

  afterEach(() => {
    svc.clearAll();
  });

  it('no sceneId → full-scene window from deck state (legacy behavior)', async () => {
    const { engine, calls } = makeEngine({ loopBars: 16, bpm: 120 });
    const window = await applyTransportLoopWindow(engine, DECK, { sceneId: null });
    expect(window).toEqual({ startSeconds: 0, endSeconds: 32 });
    expect(calls.transportSetLoopRange).toEqual([{ start: 0, end: 32 }]);
  });

  it('scene with no stored range → full-scene window', async () => {
    const { engine, calls } = makeEngine({ loopBars: 8, bpm: 120 });
    await applyTransportLoopWindow(engine, DECK, { sceneId: 'scene-x' });
    expect(calls.transportSetLoopRange).toEqual([{ start: 0, end: 16 }]);
  });

  it('active sub-loop confines the window (bar 2 of a 16-bar scene)', async () => {
    svc.set('scene-x', { startBar: 1, endBar: 2 }, 16);
    const { engine, calls } = makeEngine({ loopBars: 16, bpm: 120 });
    const window = await applyTransportLoopWindow(engine, DECK, { sceneId: 'scene-x' });
    expect(window).toEqual({ startSeconds: 2, endSeconds: 4 });
    expect(calls.transportSetLoopRange).toEqual([{ start: 2, end: 4 }]);
  });

  it('explicit bpm/sceneBars/meter override deck state (setGlobalBPM path)', async () => {
    svc.set('scene-x', { startBar: 2, endBar: 4 }, 8);
    const { engine, calls } = makeEngine({ loopBars: 4, bpm: 999 }); // stale deck state
    await applyTransportLoopWindow(engine, DECK, {
      sceneId: 'scene-x',
      sceneBars: 8,
      bpm: 60,
    });
    // 60 BPM 4/4: bar = 4s → [8s, 16s)
    expect(calls.transportSetLoopRange).toEqual([{ start: 8, end: 16 }]);
  });

  it('defensively drops a stored range that no longer fits the scene bars', async () => {
    svc.set('scene-x', { startBar: 6, endBar: 8 }, 8);
    const { engine, calls } = makeEngine({ loopBars: 8, bpm: 120 });
    // Caller says the scene is now 4 bars — the stale [6,8) window is invalid.
    await applyTransportLoopWindow(engine, DECK, { sceneId: 'scene-x', sceneBars: 4 });
    expect(calls.transportSetLoopRange).toEqual([{ start: 0, end: 8 }]);
  });

  describe('position discipline (ensurePositionInside)', () => {
    it('snaps the playhead to the window start when outside', async () => {
      svc.set('scene-x', { startBar: 1, endBar: 2 }, 16);
      const { engine, calls } = makeEngine({ loopBars: 16, bpm: 120, position: 10 });
      await applyTransportLoopWindow(
        engine,
        DECK,
        { sceneId: 'scene-x' },
        { ensurePositionInside: true }
      );
      expect(calls.transportSetPosition).toEqual([2]);
    });

    it('leaves the playhead alone when inside the window', async () => {
      svc.set('scene-x', { startBar: 1, endBar: 2 }, 16);
      const { engine, calls } = makeEngine({ loopBars: 16, bpm: 120, position: 3 });
      await applyTransportLoopWindow(
        engine,
        DECK,
        { sceneId: 'scene-x' },
        { ensurePositionInside: true }
      );
      expect(calls.transportSetPosition).toEqual([]);
    });

    it('never touches the position without the flag', async () => {
      svc.set('scene-x', { startBar: 1, endBar: 2 }, 16);
      const { engine, calls } = makeEngine({ loopBars: 16, bpm: 120, position: 10 });
      await applyTransportLoopWindow(engine, DECK, { sceneId: 'scene-x' });
      expect(calls.transportSetPosition).toEqual([]);
    });

    it('tolerates an engine without the position methods', async () => {
      svc.set('scene-x', { startBar: 1, endBar: 2 }, 16);
      const { engine, calls } = makeEngine({ loopBars: 16, bpm: 120, position: 10 });
      delete (engine as Partial<LoopBarsSyncEngine>).transportGetPosition;
      delete (engine as Partial<LoopBarsSyncEngine>).transportSetPosition;
      await expect(
        applyTransportLoopWindow(engine, DECK, { sceneId: 'scene-x' }, { ensurePositionInside: true })
      ).resolves.toEqual({ startSeconds: 2, endSeconds: 4 });
      expect(calls.transportSetLoopRange).toEqual([{ start: 2, end: 4 }]);
    });
  });
});

describe('syncDeckLoopBarsToScene respects an active sub-loop (the clobber hazard)', () => {
  const svc = getSceneLoopRangeService();

  afterEach(() => {
    svc.clearAll();
  });

  it('resize keeps the sub-loop window when sceneId is passed', async () => {
    svc.set('scene-x', { startBar: 1, endBar: 2 }, 16);
    const { engine, calls } = makeEngine({ loopBars: 4, bpm: 120 });
    await syncDeckLoopBarsToScene(engine, DECK, 16, {
      resizeTransport: true,
      sceneId: 'scene-x',
    });
    expect(calls.deckSetLoopBars).toEqual([{ deckId: DECK, bars: 16 }]);
    expect(calls.transportSetLoopRange).toEqual([{ start: 2, end: 4 }]);
  });

  it('legacy callers (no sceneId) keep the full-scene resize', async () => {
    svc.set('scene-x', { startBar: 1, endBar: 2 }, 16);
    const { engine, calls } = makeEngine({ loopBars: 4, bpm: 120 });
    await syncDeckLoopBarsToScene(engine, DECK, 16, { resizeTransport: true });
    expect(calls.transportSetLoopRange).toEqual([{ start: 0, end: 32 }]);
  });

  it('resize is meter-aware when the caller passes the scene meter', async () => {
    const { engine, calls } = makeEngine({ loopBars: 2, bpm: 120 });
    await syncDeckLoopBarsToScene(engine, DECK, 4, {
      resizeTransport: true,
      sceneId: 'scene-x',
      timeSignature: '6/8',
    });
    // 4 bars of 6/8 @ 120 = 4 × 3qn × 0.5s = 6s
    expect(calls.transportSetLoopRange).toEqual([{ start: 0, end: 6 }]);
  });
});
