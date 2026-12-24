/**
 * @jest-environment node
 *
 * S-642 (D-499, Steve: "Signals & Sorcery must be able to operate 100% headless for 100% of functionality"): deck B,
 * the performance deck, on a project of the engine core (core-perf-deck.ts), over a fake of the core's performance
 * deck wire (sas-engine-core perf_deck.rs: loadScene bounces then loads, queueLoop holds a loop until the wrap,
 * checkTransitionEvent reads a swap once) and a fake of the queue service:
 *   - D-674: Deck B's load (coreDeckBLoadScene) is gone; a queue onto an empty deck is what deck B holds;
 *   - a queue renders (scene.renderOnly) and queues the file with the scene's own BPM / bars / meter;
 *   - a swap is seen once (the event, else the engine's own scene ids) and moves the playing item and the gain;
 *   - play refuses a scene deck B does not hold (D-674: no load), restarts the one it does, refuses with nothing loaded;
 *   - stop is always stopAndReset (never performanceDeck.stop: KI-41) and clears the queue;
 *   - an empty scene and an unknown one answer in words, nothing loaded.
 */
import { describe, expect, it, beforeEach, afterEach } from '@jest/globals';
import * as corePerfDeck from '../core-perf-deck';
import { parseCoreSnapshot, type CoreDocument } from '../core-document';
import {
  CORE_DECK_B_DECLARED_DIFFERENCES,
  _setCoreDeckBDepsForTests,
  coreDeckBClearQueue,
  coreDeckBLoaded,
  coreDeckBObserveTransition,
  coreDeckBPlay,
  coreDeckBQueueRead,
  coreDeckBQueueScene,
  coreDeckBSetTrim,
  coreDeckBStop,
  coreDeckBUnload,
  type CoreDeckBEngine,
  type CoreDeckBItem,
  type CoreDeckBQueue,
  type CoreDeckBQueueState,
} from '../core-perf-deck';
import { snapshot, songProject, IDS } from './fixtures/core-s3-transcripts';
import type { TransitionEvent } from '../../../audio-engine/engine-client';

type Json = Record<string, unknown>;

/** The chorus has a level of its own, so a deck that ignored it would be heard. */
const CHORUS_DB = -1.5;

function doc(): CoreDocument {
  const project = songProject() as { decks: Array<{ scenes: Array<{ id: string; levelDb: number }> }> };
  for (const scene of project.decks.flatMap((deck) => deck.scenes)) if (scene.id === IDS.chorus) scene.levelDb = CHORUS_DB;
  const r = parseCoreSnapshot(snapshot({ seq: 3, project }), 0);
  if (!r.ok) throw new Error(r.why);
  return r.value;
}

/** The core's performance deck, as perf_deck.rs answers it (one loaded loop, one queue slot, a swap read once). */
class PerfFake implements CoreDeckBEngine {
  readonly calls: string[] = [];
  readonly options: Json[] = [];
  held: { sceneId: string; path: string } | null = null;
  queued: { sceneId: string; path: string } | null = null;
  playing = false;
  swap: TransitionEvent | null = null;
  gain = 1;

  /** Clock B wraps: the queued loop swaps in and the swap is recorded (P4, P7). */
  wrap(): void {
    if (!this.queued) return;
    this.swap = { occurred: true, previousSceneId: this.held?.sceneId ?? '', newSceneId: this.queued.sceneId, loopCount: 1 };
    this.held = this.queued;
    this.queued = null;
  }

  async sceneRenderOnly(sceneId: string, options?: Json): Promise<{ ok: true; data: { success: boolean; outputPath: string; durationSeconds: number; fileSizeBytes: number } }> {
    this.calls.push(`renderOnly ${sceneId}`);
    this.options.push(JSON.parse(JSON.stringify(options ?? {})) as Json);
    return { ok: true, data: { success: true, outputPath: `/cache/${sceneId}-q.wav`, durationSeconds: 9, fileSizeBytes: 100 } };
  }
  async performanceDeckQueueLoop(filePath: string, bpm: number, barCount: number, sceneId?: string, timeSignature?: string): Promise<{ ok: true; data: { success: boolean } }> {
    this.calls.push(`queueLoop ${sceneId} ${bpm} ${barCount} ${timeSignature}`);
    if (!this.held) this.held = { sceneId: sceneId ?? '', path: filePath };
    else this.queued = { sceneId: sceneId ?? '', path: filePath };
    return { ok: true, data: { success: true } };
  }
  async performanceDeckClearQueue(): Promise<{ ok: true; data: { success: boolean; clearedSceneId: string } }> {
    this.calls.push('clearQueue');
    const cleared = this.queued?.sceneId ?? '';
    this.queued = null;
    return { ok: true, data: { success: true, clearedSceneId: cleared } };
  }
  async performanceDeckPlay(): Promise<{ ok: true; data: { success: boolean } }> {
    this.calls.push('play');
    this.playing = true;
    return { ok: true, data: { success: true } };
  }
  async performanceDeckStopAndReset(): Promise<{ ok: true; data: { success: boolean } }> {
    this.calls.push('stopAndReset');
    this.playing = false;
    return { ok: true, data: { success: true } };
  }
  async performanceDeckGetState(): Promise<{ ok: true; data: { sceneId: string; isPlaying: boolean; hasAudioLoaded: boolean; playPositionSeconds: number; durationSeconds: number; sampleRate: number } }> {
    return { ok: true, data: { sceneId: this.held?.sceneId ?? '', isPlaying: this.playing, hasAudioLoaded: this.held !== null, playPositionSeconds: 0, durationSeconds: 9, sampleRate: 48_000 } };
  }
  async performanceDeckGetQueuedLoopInfo(): Promise<{ ok: true; data: { hasQueuedLoop: boolean; sceneId?: string } }> {
    return { ok: true, data: this.queued ? { hasQueuedLoop: true, sceneId: this.queued.sceneId } : { hasQueuedLoop: false } };
  }
  async performanceDeckCheckTransitionEvent(): Promise<{ ok: true; data: TransitionEvent }> {
    const t = this.swap;
    this.swap = null;
    return { ok: true, data: t ?? { occurred: false, previousSceneId: '', newSceneId: '', loopCount: 0 } };
  }
  async performanceDeckGetCurrentSceneId(): Promise<{ ok: true; data: { success: boolean; sceneId: string | null } }> {
    return { ok: true, data: { success: true, sceneId: this.held?.sceneId ?? null } };
  }
  async performanceDeckSetGain(gain: number): Promise<{ ok: true; data: { success: boolean; gain: number } }> {
    this.calls.push(`setGain ${gain.toFixed(4)}`);
    this.gain = gain;
    return { ok: true, data: { success: true, gain } };
  }
}

/** performance-queue-service.ts's state machine, minus the engine (the real one is the handler suite's). */
class QueueFake implements CoreDeckBQueue {
  state: CoreDeckBQueueState = { currentlyPlaying: null, queuedItem: null };
  constructor(private readonly engine: PerfFake) {}
  getState(): CoreDeckBQueueState {
    return { ...this.state };
  }
  async queueFile(id: string, type: 'scene' | 'transition', filePath: string, bpm: number, bars: number, timeSignature?: string): Promise<{ success: boolean }> {
    await this.engine.performanceDeckQueueLoop(filePath, bpm, bars, id, timeSignature);
    this.state.queuedItem = { type, id, renderPath: filePath, renderStatus: 'ready', bpm, bars, ...(timeSignature ? { timeSignature } : {}) };
    return { success: true };
  }
  async clearQueue(): Promise<void> {
    await this.engine.performanceDeckClearQueue();
    this.state.queuedItem = null;
  }
  setCurrentlyPlaying(item: CoreDeckBItem | null): void {
    this.state.currentlyPlaying = item;
  }
  noteTransition(event: TransitionEvent): void {
    const q = this.state.queuedItem;
    this.state = { currentlyPlaying: q && q.id === event.newSceneId ? q : { type: 'scene', id: event.newSceneId, renderStatus: 'ready', bpm: 120, bars: 4 }, queuedItem: null };
  }
}

let engine: PerfFake;
let queue: QueueFake;
let document: CoreDocument | null;

beforeEach(() => {
  engine = new PerfFake();
  queue = new QueueFake(engine);
  document = doc();
  _setCoreDeckBDepsForTests({ engine: async () => engine, queue: async () => queue, document: () => document, sampleRate: async () => 48_000, warn: () => undefined });
});
afterEach(() => _setCoreDeckBDepsForTests(null));

const LEVEL_CHORUS = Math.pow(10, CHORUS_DB / 20);

describe('D-674: Deck B load is retired', () => {
  it('the module exports no deck B load', () => {
    expect('coreDeckBLoadScene' in corePerfDeck).toBe(false);
  });

  it('an empty scene, an unknown scene and no document answer the queue in words; nothing is loaded', async () => {
    expect(await coreDeckBQueueScene(IDS.transition)).toMatchObject({ success: false, code: 'empty_scene' });
    expect(await coreDeckBQueueScene('99999999-9999-4999-8999-999999999999')).toMatchObject({ success: false, code: 'scene_not_found' });
    document = null;
    expect(await coreDeckBQueueScene(IDS.verse)).toMatchObject({ success: false, code: 'no_project' });
    expect(coreDeckBLoaded()).toBeNull();
    expect(engine.calls).toEqual([]);
  });
});

describe('queue and the swap', () => {
  it('renders, queues with the scene own BPM / bars / meter; the wrap is seen once and moves the gain', async () => {
    await coreDeckBQueueScene(IDS.verse);
    engine.calls.length = 0;
    const q = await coreDeckBQueueScene(IDS.chorus);
    expect(q).toMatchObject({ success: true, sceneId: IDS.chorus, filePath: `/cache/${IDS.chorus}-q.wav`, bars: 8, timeSignature: '3/4', queueState: { queuedItem: { id: IDS.chorus } } });
    expect(engine.calls).toEqual([`renderOnly ${IDS.chorus}`, `queueLoop ${IDS.chorus} 120 8 3/4`]);
    // The legacy engine's bounce recipe, the scene's meter always sent
    expect(engine.options[1]).toEqual({
      bpm: 120,
      loopBars: 8,
      sampleRate: 48_000,
      restorePluginState: true,
      initDelayMs: 500,
      pumpMessageLoop: true,
      messageLoopMs: 300,
      endAllowanceSeconds: 1,
      timeSigNumerator: 3,
      timeSigDenominator: 4,
    });
    // nothing swapped yet
    expect(await coreDeckBObserveTransition()).toBeNull();
    engine.wrap();
    const read = await coreDeckBQueueRead();
    expect(read.transition).toEqual({ occurred: true, previousSceneId: IDS.verse, newSceneId: IDS.chorus, loopCount: 1 });
    expect(read.queueState).toEqual({ currentlyPlaying: expect.objectContaining({ id: IDS.chorus }), queuedItem: null });
    expect(read.queuedLoop).toEqual({ hasQueuedLoop: false });
    expect(coreDeckBLoaded()).toMatchObject({ sceneId: IDS.chorus, bars: 8, timeSignature: '3/4' });
    expect(engine.calls.slice(-1)).toEqual([`setGain ${LEVEL_CHORUS.toFixed(4)}`]);
    // read once
    expect(await coreDeckBObserveTransition()).toBeNull();
  });

  it('a swap another reader took the event of is still seen from the engine own scene ids', async () => {
    await coreDeckBQueueScene(IDS.verse);
    await coreDeckBQueueScene(IDS.chorus);
    engine.wrap();
    engine.swap = null; // someone else read checkTransitionEvent first
    expect(await coreDeckBObserveTransition()).toMatchObject({ occurred: true, newSceneId: IDS.chorus });
    expect(queue.state.queuedItem).toBeNull();
  });

  it('a queue onto an empty deck is what deck B holds (the core loads it at once)', async () => {
    expect(await coreDeckBQueueScene(IDS.verse)).toMatchObject({ success: true });
    expect(coreDeckBLoaded()).toMatchObject({ sceneId: IDS.verse });
    expect(engine.held?.sceneId).toBe(IDS.verse);
  });

  it('clear drops the pending swap; the playing loop stays', async () => {
    await coreDeckBQueueScene(IDS.verse);
    await coreDeckBQueueScene(IDS.chorus);
    expect(await coreDeckBClearQueue()).toEqual({ success: true, clearedSceneId: IDS.chorus });
    expect(queue.state.queuedItem).toBeNull();
    expect(engine.held?.sceneId).toBe(IDS.verse);
  });
});

describe('play / stop / unload / trim', () => {
  it('play refuses a scene deck B does not hold (D-674: no load), restarts the one it does, refuses with nothing loaded', async () => {
    expect(await coreDeckBPlay()).toMatchObject({ success: false, code: 'nothing_loaded' });
    expect(engine.calls).toEqual([]);
    expect(await coreDeckBPlay(IDS.verse)).toMatchObject({ success: false, code: 'nothing_loaded' });
    expect(engine.calls).toEqual([]);
    expect(engine.playing).toBe(false);
    await coreDeckBQueueScene(IDS.verse);
    engine.calls.length = 0;
    expect(await coreDeckBPlay(IDS.verse)).toEqual({ success: true, sceneId: IDS.verse });
    expect(engine.calls).toEqual(['stopAndReset', 'play']);
    engine.calls.length = 0;
    expect(await coreDeckBPlay()).toEqual({ success: true, sceneId: IDS.verse });
    expect(engine.calls).toEqual(['play']);
  });

  it('stop is stopAndReset (position 0: KI-41) and clears the queue; unload forgets the loop', async () => {
    await coreDeckBQueueScene(IDS.verse);
    await coreDeckBPlay(IDS.verse);
    await coreDeckBQueueScene(IDS.chorus);
    engine.calls.length = 0;
    expect(await coreDeckBStop()).toEqual({ success: true });
    expect(engine.calls).toEqual(['stopAndReset', 'clearQueue']);
    expect(queue.state.queuedItem).toBeNull();
    expect(await coreDeckBUnload()).toEqual({ success: true, count: 1 });
    expect(await coreDeckBUnload()).toEqual({ success: true, count: 0 });
    expect(coreDeckBLoaded()).toBeNull();
    expect(queue.state.currentlyPlaying).toBeNull();
  });

  it('the deck trim times the loaded scene level (S-374), and the next queue onto an empty deck keeps the trim', async () => {
    expect(await coreDeckBSetTrim(0.5)).toEqual({ success: true, gain: 0.5, applied: 0.5 });
    await coreDeckBQueueScene(IDS.chorus);
    expect(engine.gain).toBeCloseTo(0.5 * LEVEL_CHORUS, 6);
    expect(await coreDeckBSetTrim(1.5)).toMatchObject({ success: true, applied: expect.closeTo(1.5 * LEVEL_CHORUS, 6) });
  });
});

describe('the record belongs to its project', () => {
  it('another open project forgets what deck B held and the trim', async () => {
    let ref = 'core:/a.sasproj';
    _setCoreDeckBDepsForTests({ engine: async () => engine, queue: async () => queue, document: () => document, projectRef: () => ref, sampleRate: async () => 48_000, warn: () => undefined });
    await coreDeckBSetTrim(0.25);
    await coreDeckBQueueScene(IDS.verse);
    expect(coreDeckBLoaded()?.sceneId).toBe(IDS.verse);
    ref = 'core:/b.sasproj';
    expect(coreDeckBLoaded()).toBeNull();
    expect(await coreDeckBSetTrim(1)).toMatchObject({ applied: 1 });
  });
});

describe('declared differences', () => {
  it('names each, by name', () => {
    expect(Object.keys(CORE_DECK_B_DECLARED_DIFFERENCES).sort()).toEqual([
      'deck-b-loop-a-load-selects',
      'deck-b-meter-always-sent',
      'deck-b-no-meter',
      'deck-b-stop-resets',
      'deck-b-tempo-from-document',
    ]);
    expect(CORE_DECK_B_DECLARED_DIFFERENCES['deck-b-stop-resets']).toMatch(/resets the player to 0/);
    expect(CORE_DECK_B_DECLARED_DIFFERENCES['deck-b-no-meter']).toMatch(/for now/);
  });
});
