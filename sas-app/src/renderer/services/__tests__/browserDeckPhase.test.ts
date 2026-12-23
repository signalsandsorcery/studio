import { describe, it, expect, jest } from '@jest/globals';
import { BrowserAudioEngine } from '../browserAudioEngine';
import { loadBrowserShim } from './loadBrowserShim';
import {
  computeDeckPhaseSnapshot,
  createBrowserDeckPhaseController,
} from '../browserDeckPhase';

function createMockCtx() {
  return {
    state: 'running' as AudioContextState,
    sampleRate: 48000,
    currentTime: 0,
    destination: { id: 'dest' },
    resume: jest.fn(async () => {}),
    close: jest.fn(async () => {}),
    createGain: () => ({
      gain: { value: 1, setValueAtTime: jest.fn(), exponentialRampToValueAtTime: jest.fn() },
      connect: jest.fn(),
      disconnect: jest.fn(),
    }),
    createStereoPanner: () => ({
      pan: { value: 0, setValueAtTime: jest.fn() },
      connect: jest.fn(),
      disconnect: jest.fn(),
    }),
    createChannelSplitter: () => ({ connect: jest.fn(), disconnect: jest.fn() }),
    createAnalyser: () => ({
      fftSize: 256,
      getFloatTimeDomainData: jest.fn(),
      connect: jest.fn(),
      disconnect: jest.fn(),
    }),
    createBuffer: () => ({ getChannelData: () => new Float32Array(12000) }),
    createOscillator: () => ({
      type: 'sine',
      frequency: { setValueAtTime: jest.fn(), exponentialRampToValueAtTime: jest.fn() },
      connect: jest.fn(),
      disconnect: jest.fn(),
      start: jest.fn(),
      stop: jest.fn(),
      onended: null,
    }),
    createBufferSource: () => ({
      buffer: null,
      connect: jest.fn(),
      disconnect: jest.fn(),
      start: jest.fn(),
      stop: jest.fn(),
      onended: null,
    }),
    createBiquadFilter: () => ({
      type: 'lowpass',
      frequency: { value: 350, setValueAtTime: jest.fn() },
      Q: { value: 1 },
      gain: { value: 0 },
      connect: jest.fn(),
      disconnect: jest.fn(),
    }),
  };
}

describe('browserDeckPhase (periodic deck.onPhaseUpdate + Play/Stop sync)', () => {
  it('computes phase, currentBar, and currentBeat accurately with loop wrap', () => {
    expect(
      computeDeckPhaseSnapshot({
        deckId: 'A',
        positionBeats: 0,
        beatsPerBar: 4,
        loopBars: 4,
        playing: true,
      }),
    ).toEqual({ deckId: 'A', phase: 0, currentBar: 1, currentBeat: 1, playing: true });

    // Beat 5 in 4/4 (bar 2, beat 2, 5/16 = 0.3125)
    expect(
      computeDeckPhaseSnapshot({
        deckId: 'A',
        positionBeats: 5,
        beatsPerBar: 4,
        loopBars: 4,
        playing: true,
      }),
    ).toEqual({ deckId: 'A', phase: 5 / 16, currentBar: 2, currentBeat: 2, playing: true });

    // Beat 16 wraps to bar 1, beat 1, phase 0
    expect(
      computeDeckPhaseSnapshot({
        deckId: 'A',
        positionBeats: 16,
        beatsPerBar: 4,
        loopBars: 4,
        playing: true,
      }),
    ).toEqual({ deckId: 'A', phase: 0, currentBar: 1, currentBeat: 1, playing: true });
  });

  it('emits live phase updates on play(), seek(), and resets on stop()', async () => {
    const mockCtx = createMockCtx();
    const engine = new BrowserAudioEngine(() => mockCtx as unknown as AudioContext);
    const controller = createBrowserDeckPhaseController(engine);
    controller.setActiveDeckId('A');
    controller.setLoopBars(4);

    const events: Array<{ deckId: string; phase: number; currentBar: number; currentBeat: number; playing: boolean }> = [];
    const unsub = controller.onPhaseUpdate((snap) => events.push(snap));

    const playRes = await engine.play();
    expect(playRes).toEqual({ success: true, state: 'running' });
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events[events.length - 1].playing).toBe(true);
    expect(events[events.length - 1].deckId).toBe('A');

    engine.seek(6);
    expect(events[events.length - 1]).toEqual({
      deckId: 'A',
      phase: 6 / 16,
      currentBar: 2,
      currentBeat: 3,
      playing: true,
    });

    engine.stop();
    expect(events[events.length - 1]).toEqual({
      deckId: 'A',
      phase: 0,
      currentBar: 1,
      currentBeat: 1,
      playing: false,
    });

    const countBeforeUnsub = events.length;
    unsub();
    engine.seek(2);
    expect(events.length).toBe(countBeforeUnsub);
  });

  it('reads the loop length from its source as each update is made, with no setLoopBars call', () => {
    const engine = new BrowserAudioEngine(() => createMockCtx() as unknown as AudioContext);
    const controller = createBrowserDeckPhaseController(engine);
    let bars: number | null = 8;
    controller.readLoopBarsFrom(() => bars);
    const events: Array<{ phase: number; currentBar: number }> = [];
    controller.onPhaseUpdate((snap) => events.push(snap));

    engine.seek(20);
    expect(events[events.length - 1]).toMatchObject({ phase: 20 / 32, currentBar: 6 });
    bars = 2;
    engine.seek(5);
    expect(events[events.length - 1]).toMatchObject({ phase: 5 / 8, currentBar: 2 });
    // No length from the project: the last pushed one (4 by default) is used.
    bars = null;
    engine.seek(20);
    expect(events[events.length - 1]).toMatchObject({ phase: 4 / 16, currentBar: 2 });
  });

  it('the real shim delivers phase through deck.onPhaseUpdate, and the loop length and deck id follow the deck calls', async () => {
    interface Phase { deckId: string; phase: number; currentBar: number; currentBeat: number; playing: boolean }
    interface ShimApi {
      projectBinding: { getCurrentProject: () => Promise<{ project: { activeSceneId: string } }> };
      deck: {
        onPhaseUpdate: (cb: (p: Phase) => void) => () => void;
        setLoopBars: (deckId: string, bars: number) => Promise<{ success: boolean; bars?: number; error?: string }>;
        setActiveScene: (deckId: string, sceneId: string) => Promise<{ success: boolean; error?: string }>;
      };
      engine: { seek: (beats: number) => Promise<unknown> };
    }
    const api = loadBrowserShim<ShimApi>();
    const sceneId = (await api.projectBinding.getCurrentProject()).project.activeSceneId;
    const events: Phase[] = [];
    const unsubscribe = api.deck.onPhaseUpdate((p) => events.push(p));
    const last = (): Phase => events[events.length - 1];

    // A 4-bar loop to start with: beat 6 is bar 2, beat 3.
    await api.engine.seek(6);
    expect(last()).toEqual({ deckId: 'A', phase: 6 / 16, currentBar: 2, currentBeat: 3, playing: false });

    // The deck's loop length changes the phase the listener gets: beat 16 no longer wraps in an 8-bar loop.
    expect(await api.deck.setLoopBars('loop-a', 8)).toEqual({ success: true, bars: 8 });
    await api.engine.seek(16);
    expect(last()).toEqual({ deckId: 'A', phase: 0.5, currentBar: 5, currentBeat: 1, playing: false });

    // A refused length changes nothing.
    expect((await api.deck.setLoopBars('loop-a', 0)).success).toBe(false);
    await api.engine.seek(16);
    expect(last().phase).toBe(0.5);

    // Naming the deck on a deck call names it in the updates.
    expect(await api.deck.setActiveScene('loop-a', sceneId)).toEqual({ success: true, sceneId });
    await api.engine.seek(4);
    expect(last()).toEqual({ deckId: 'loop-a', phase: 4 / 32, currentBar: 2, currentBeat: 1, playing: false });

    // After unsubscribing, nothing more arrives.
    const count = events.length;
    unsubscribe();
    await api.engine.seek(2);
    expect(events).toHaveLength(count);
    await api.engine.seek(0);
  });
});
