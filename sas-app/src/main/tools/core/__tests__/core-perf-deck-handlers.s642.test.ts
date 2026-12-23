/**
 * @jest-environment node
 *
 * S-642 (D-499, Steve: "Signals & Sorcery must be able to operate 100% headless for 100% of functionality"): the deck
 * tools and the panel's deck methods on a project of the engine core, through the registry (the HTTP / MCP / CLI door)
 * and the panel door (`dispatchCoreHostMethod`), over a fake core that answers the deck wire as sas-engine-core does:
 *   - the ledgers: the deck A / transport tools and the three host methods are routed; the transition designer stays
 *     refused for its own families; D-674's retired tools (the performance stack, deck B's queue / trim,
 *     render_to_performance) are in no ledger (fail-closed);
 *   - D-674: every loop-b call (load, unload, play, stop, state, mute, play_scene deck="main") is refused with
 *     DECK_B_RETIRED before anything reaches the core; the snapshot and the stop all are deck A's only;
 *   - deck reads (deck_get_state, sas_deck_snapshot) and deck_set_mute run their one handler body;
 *   - dsl_play / dsl_stop / play_scene / scene_queue / deck_set_global_bpm answer the legacy shapes;
 *   - the panel door's deck B host methods and the Load button's IPC refuse loop-b too (DECK_B_RETIRED); loop-a loads;
 *   - the legacy handlers, the C++ path and the music DB are never touched (D-452).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const mockEngine: { current: unknown } = { current: null };
jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => {
    if (!mockEngine.current) throw new Error('no fake engine');
    return mockEngine.current;
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../ipc-handlers/engine-access', () => ({
  getEngineForTransport: jest.fn(async () => {
    throw new Error('the legacy deck path ran on a core project');
  }),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));
/** The app's userData folder: a temp dir per test (the real one is never touched). */
const mockUserData: { dir: string } = { dir: '/nonexistent' };
jest.mock('../../../../shared/paths', () => {
  const actual = jest.requireActual('../../../../shared/paths') as Record<string, unknown>;
  return { ...actual, getConsistentUserDataPath: () => mockUserData.dir };
});
jest.mock('electron', () => ({
  ipcMain: { handle: jest.fn(), on: jest.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => mockUserData.dir, getVersion: () => '0.0.0-test', getName: () => 'sas-test', isPackaged: false, getAppPath: () => '/nonexistent' },
}));

import type { OperationResult, ToolDefinition } from '../../../../shared/types/tool-registry.types';
import type { TransitionEvent } from '../../../../audio-engine/engine-client';
import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import { installFakeCore, uninstallFakeCore, FakeCore } from '../../../services/__tests__/fixtures/core-s4-fake-core';
import { IDS, PROJECT_REF_ID } from '../../../services/__tests__/fixtures/core-s3-transcripts';
import { CORE_ROUTED_READS, CORE_ROUTED_TOOLS, RETIRED_TOOLS, classifyToolForCore } from '../../tool-core-classification';
import { classifyHostMethodForCore } from '../../../services/plugin-host-core-classification';
import { dispatchCoreHostMethod } from '../../../services/core-host-methods';
import { _setCoreDeckBDepsForTests } from '../../../services/core-perf-deck';
import { resetPerformanceQueueService } from '../../../services/performance-queue-service';
import { activeCoreDocument } from '../../../services/core-document-runtime';
import { registerDeckHandlers } from '../../../ipc-handlers/deck';
import { coreIpcRefusal } from '../../../services/project-write-gate';
import { loadSceneToDeck } from '../../../services/deck-load-service';

type Json = Record<string, unknown>;
type R<T> = Promise<{ ok: true; data: T }>;

/** The core's deck wire (control.rs deck_verb, perf_deck.rs, reads.rs), on top of the S4 intent fake. */
class DeckFake extends FakeCore {
  readonly deckCalls: string[] = [];
  readonly bounces: Array<{ sceneId: string; options: Json }> = [];
  held: string | null = null;
  queued: string | null = null;
  playingA = false;
  playingB = false;
  mutedB = false;
  swap: TransitionEvent | null = null;
  gain = 1;
  activeA: string = IDS.verse;

  /** Clock B wraps: the queued loop swaps in (P4) and the swap is recorded once (P7). */
  wrap(): void {
    if (!this.queued) return;
    this.swap = { occurred: true, previousSceneId: this.held ?? '', newSceneId: this.queued, loopCount: 1 };
    this.held = this.queued;
    this.queued = null;
  }

  async activateScene(id: string): R<{ success: boolean }> {
    this.deckCalls.push(`scene.activate ${id}`);
    this.activeA = id;
    return { ok: true, data: { success: true } };
  }
  async deckPlay(d: string): R<{ success: boolean }> {
    this.deckCalls.push(`deck.play ${d}`);
    if (d === 'loop-a') {
      this.playingA = true;
      this.playingB = false;
    }
    return { ok: true, data: { success: true } };
  }
  async deckStop(d: string): R<{ success: boolean }> {
    this.deckCalls.push(`deck.stop ${d}`);
    if (d === 'loop-a') this.playingA = false;
    return { ok: true, data: { success: true } };
  }
  async deckStopAll(): R<{ success: boolean }> {
    this.deckCalls.push('deck.stopAll');
    this.playingA = false;
    this.playingB = false;
    return { ok: true, data: { success: true } };
  }
  async transportPlay(): R<{ success: boolean }> {
    this.deckCalls.push('transport.play');
    return { ok: true, data: { success: true } };
  }
  async transportStop(): R<{ success: boolean }> {
    this.deckCalls.push('transport.stop');
    return { ok: true, data: { success: true } };
  }
  async transportGetState(): R<Json> {
    return { ok: true, data: { isPlaying: this.playingA, isPaused: false, position: 0, bpm: 120, looping: true, timeSignatureNumerator: 4, timeSignatureDenominator: 4 } };
  }
  async deckMute(d: string): R<{ success: boolean }> {
    this.deckCalls.push(`deck.mute ${d}`);
    if (d === 'loop-b') this.mutedB = true;
    return { ok: true, data: { success: true } };
  }
  async deckUnmute(d: string): R<{ success: boolean }> {
    this.deckCalls.push(`deck.unmute ${d}`);
    if (d === 'loop-b') this.mutedB = false;
    return { ok: true, data: { success: true } };
  }
  async deckGetState(d: string): R<Json> {
    return { ok: true, data: { deckId: d, isPlaying: d === 'loop-a' ? this.playingA : false, activeSceneId: this.activeA } };
  }
  async performanceDeckLoadScene(sceneId: string, options?: Json): R<Json> {
    this.deckCalls.push(`performanceDeck.loadScene ${sceneId}`);
    this.bounces.push({ sceneId, options: JSON.parse(JSON.stringify(options ?? {})) as Json });
    this.held = sceneId;
    this.gain = 1;
    return { ok: true, data: { success: true, outputPath: `/core-cache/${sceneId}.wav`, durationSeconds: 9, fileSizeBytes: 1000 } };
  }
  async sceneRenderOnly(sceneId: string, options?: Json): R<Json> {
    this.deckCalls.push(`scene.renderOnly ${sceneId}`);
    this.bounces.push({ sceneId, options: JSON.parse(JSON.stringify(options ?? {})) as Json });
    return { ok: true, data: { success: true, outputPath: `/core-cache/${sceneId}-r.wav`, durationSeconds: 9, fileSizeBytes: 1000 } };
  }
  async performanceDeckQueueLoop(filePath: string, bpm: number, bars: number, sceneId?: string, ts?: string): R<Json> {
    this.deckCalls.push(`performanceDeck.queueLoop ${sceneId} ${bpm} ${bars} ${ts}`);
    if (this.held) this.queued = sceneId ?? '';
    else this.held = sceneId ?? '';
    return { ok: true, data: { success: true, filePath, bpm, barCount: bars, sceneId } };
  }
  async performanceDeckClearQueue(): R<{ success: boolean; clearedSceneId: string }> {
    this.deckCalls.push('performanceDeck.clearQueue');
    const c = this.queued ?? '';
    this.queued = null;
    return { ok: true, data: { success: true, clearedSceneId: c } };
  }
  async performanceDeckPlay(): R<{ success: boolean }> {
    this.deckCalls.push('performanceDeck.play');
    this.playingA = false; // the core stops deck A (control.rs: pl.deck_stop(0); pl.deck_play(1))
    this.playingB = true;
    return { ok: true, data: { success: true } };
  }
  async performanceDeckStopAndReset(): R<{ success: boolean }> {
    this.deckCalls.push('performanceDeck.stopAndReset');
    this.playingB = false;
    return { ok: true, data: { success: true } };
  }
  async performanceDeckGetState(): R<Json> {
    return { ok: true, data: { sceneId: this.held ?? '', isPlaying: this.playingB, hasAudioLoaded: this.held !== null, playPositionSeconds: 0, durationSeconds: 9, sampleRate: 48_000 } };
  }
  async performanceDeckGetQueuedLoopInfo(): R<Json> {
    return { ok: true, data: this.queued ? { hasQueuedLoop: true, sceneId: this.queued } : { hasQueuedLoop: false } };
  }
  async performanceDeckCheckTransitionEvent(): R<TransitionEvent> {
    const t = this.swap;
    this.swap = null;
    return { ok: true, data: t ?? { occurred: false, previousSceneId: '', newSceneId: '', loopCount: 0 } };
  }
  async performanceDeckGetCurrentSceneId(): R<{ success: boolean; sceneId: string | null }> {
    return { ok: true, data: { success: true, sceneId: this.held } };
  }
  async performanceDeckSetBPM(bpm: number): R<Json> {
    this.deckCalls.push(`performanceDeck.setBPM ${bpm}`);
    return { ok: true, data: { success: true, bpm } };
  }
  async performanceDeckSetBarCount(barCount: number): R<Json> {
    this.deckCalls.push(`performanceDeck.setBarCount ${barCount}`);
    return { ok: true, data: { success: true, barCount } };
  }
  async performanceDeckSetTimeSignature(num: number, den: number): R<Json> {
    this.deckCalls.push(`performanceDeck.setTimeSignature ${num}/${den}`);
    return { ok: true, data: { success: true, timeSigNumerator: num, timeSigDenominator: den } };
  }
  async performanceDeckSetGain(gain: number): R<Json> {
    this.deckCalls.push(`performanceDeck.setGain ${gain.toFixed(4)}`);
    this.gain = gain;
    return { ok: true, data: { success: true, gain } };
  }
}

let fake: DeckFake;
const registry = ToolRegistry.getInstance();

const ROUTED = [
  'deck_load_scene',
  'deck_unload',
  'scene_queue',
  'deck_set_global_bpm',
  'dsl_play',
  'dsl_stop',
  'play_scene',
  'deck_set_mute',
  'deck_get_state',
  'sas_deck_snapshot',
];

function registerTools(): void {
  registry.clear();
  for (const name of CORE_ROUTED_TOOLS) {
    const def: ToolDefinition = {
      name,
      description: name,
      inputSchema: { type: 'object', properties: {}, required: [] },
      handler: async (): Promise<OperationResult> => {
        throw new Error(`the legacy handler of ${name} ran on a core project`);
      },
    };
    registry.register(def);
  }
}

const run = (name: string, params: Json = {}): Promise<OperationResult> => registry.execute(name, params, { provenance: 'agent' });
const ch = (r: OperationResult): Json => (r.changes ?? {}) as Json;

function host(method: string, args: unknown[]): Promise<unknown> {
  const p = dispatchCoreHostMethod({ pluginId: '@signalsandsorcery/recorder', activeSceneId: IDS.verse, projectRef: PROJECT_REF_ID }, method, args);
  if (p === null) throw new Error(`${method} is not routed`);
  return p;
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  mockUserData.dir = fs.mkdtempSync(path.join(os.tmpdir(), 's642-'));
  fake = new DeckFake();
  mockEngine.current = fake;
  installFakeCore(fake);
  resetPerformanceQueueService();
  // the engine is the mocked shared engine (the fake); the device rate a fixed 48 kHz
  _setCoreDeckBDepsForTests({ sampleRate: async () => 48_000, warn: () => undefined });
  registerTools();
});

afterEach(() => {
  uninstallFakeCore();
  _setCoreDeckBDepsForTests(null);
  resetPerformanceQueueService();
  mockEngine.current = null;
  registry.clear();
  fs.rmSync(mockUserData.dir, { recursive: true, force: true });
  jest.restoreAllMocks();
});

describe('the ledgers', () => {
  it('routes the deck A and transport tools and the three host methods', () => {
    for (const t of ROUTED) expect([t, classifyToolForCore(t)]).toEqual([t, { core: 'native', route: 'core' }]);
    for (const t of ['deck_get_state', 'sas_deck_snapshot']) expect(CORE_ROUTED_READS.has(t)).toBe(true);
    for (const m of ['deckPlay', 'deckStop', 'getTransportState']) expect([m, classifyHostMethodForCore(m).core]).toEqual([m, 'route']);
    // the Load button's IPC is routed: loop-a selects the scene; loop-b is refused (D-674, deck-load-service.ts)
    expect(coreIpcRefusal('deck-assignment:load-scene-to-deck')).toBeNull();
  });

  it('refuses what the core (or the app) does not serve yet, each for its own reason', () => {
    // S-651: the clip launcher's flags run as-is (engine-session) and the scene loop tools are core-routed now
    // (core-scene-loop-handlers.s651.test.ts).
    for (const t of ['clip_launcher_set_enabled', 'clip_launcher_set_quantisation']) {
      expect([t, classifyToolForCore(t)]).toEqual([t, { core: 'native', route: 'as-is', why: 'engine-session' }]);
    }
    for (const t of ['scene_get_loop_range', 'scene_set_loop_range']) expect([t, classifyToolForCore(t)]).toEqual([t, { core: 'native', route: 'core' }]);
    // J3 (S-871): the transition designer tools are routed on core (core-transition-handlers.ts)
    expect(classifyToolForCore('transition_remove')).toEqual({ core: 'native', route: 'core' });
    // D-674: a retired tool is in no ledger, so it is refused fail-closed (and no registry holds it).
    for (const t of Object.keys(RETIRED_TOOLS)) expect([t, classifyToolForCore(t)]).toEqual([t, { core: 'unsupported', family: 'later' }]);
    for (const t of ['transition_add_crossfade', 'transition_add_fade']) expect([t, classifyToolForCore(t)]).toEqual([t, { core: 'native', route: 'core' }]);
  });
});

describe('D-674: Deck B is retired on core projects too', () => {
  it('every loop-b call is refused with DECK_B_RETIRED before anything reaches the core', async () => {
    const calls: Array<[string, Json]> = [
      ['deck_load_scene', { scene: 'Verse', deck: 'loop-b' }],
      ['deck_unload', { deck: 'loop-b' }],
      ['deck_play', { deckId: 'loop-b' }],
      ['deck_stop', { deckId: 'loop-b' }],
      ['deck_get_state', { deckId: 'loop-b' }],
      ['deck_set_mute', { deckId: 'loop-b', muted: true }],
      ['deck_set_bpm', { deck: 'loop-b', bpm: 120 }],
      ['deck_set_loop_bars', { deck: 'loop-b', bars: 4 }],
      ['play_scene', { sceneName: 'Chorus', deck: 'main' }],
    ];
    for (const [name, params] of calls) {
      const r = await run(name, params);
      expect([name, r.success, r.error, r.message]).toEqual([name, false, 'DECK_B_RETIRED', 'Deck B (the performance deck) is retired (D-674); use loop-a / the scene transport.']);
    }
    expect(fake.deckCalls).toEqual([]);
    expect(fake.bounces).toEqual([]);
    expect(fake.playingB).toBe(false);
  });

  it('the snapshot reports deck A only and the stop all stops deck A only', async () => {
    const snap = await run('sas_deck_snapshot');
    expect(snap).toMatchObject({ success: true, changes: { loopA: { state: { isPlaying: false } } } });
    expect(Object.keys(ch(snap))).toEqual(['loopA']);
    const all = await run('deck_stop_all');
    expect(all).toMatchObject({ success: true, changes: { stoppedDecks: ['loop-a'] } });
    expect(fake.deckCalls).toContain('deck.stop loop-a');
    expect(fake.deckCalls).not.toContain('performanceDeck.stopAndReset');
    expect(fake.deckCalls).not.toContain('deck.stopAll');
  });

  it('deck_load_scene defaults to deck A; deck_unload changes nothing and says so', async () => {
    const r = await run('deck_load_scene', { scene: 'Chorus' });
    expect(r).toMatchObject({ success: true, changes: { deckId: 'loop-a', sceneId: IDS.chorus } });
    expect(fake.bounces).toEqual([]);
    const calls = [...fake.deckCalls];
    const unload = await run('deck_unload');
    expect(unload).toMatchObject({ success: true, changes: {} });
    expect(unload.message).toMatch(/^Nothing was changed: .*deck_stop/);
    expect(fake.deckCalls).toEqual(calls);
  });
});

describe('deck A and the transport tools', () => {
  it('deck_load_scene loop-a selects the scene (no clone, no bounce); dsl_play plays it; dsl_stop stops it', async () => {
    const r = await run('deck_load_scene', { scene: 'Chorus', deck: 'loop-a' });
    expect(r).toMatchObject({ success: true, changes: { deckId: 'loop-a', sceneId: IDS.chorus } });
    expect(fake.deckCalls).toEqual([`scene.activate ${IDS.chorus}`]);
    expect(fake.bounces).toEqual([]);
    fake.deckCalls.length = 0;
    expect(await run('dsl_play')).toMatchObject({ success: true, action: 'transport_play', message: 'Started playback' });
    expect(fake.deckCalls).toContain('deck.play loop-a');
    expect(await run('dsl_stop')).toMatchObject({ success: true, action: 'transport_stop' });
    expect(fake.deckCalls.slice(-2)).toEqual(['deck.stop loop-a', 'transport.stop']);
  });

  it("play_scene plays on deck A; deck='main' (Deck B) is refused (D-674)", async () => {
    expect(await run('play_scene', { sceneName: 'Verse' })).toMatchObject({ success: true, action: 'play_scene', changes: { playing: true, sceneId: IDS.verse, deck: 'preview' } });
    // sceneId names the scene too (`sas scene play --scene-id`), and an unknown one never falls back to the active scene.
    expect(await run('play_scene', { sceneId: 'Chorus' })).toMatchObject({ success: true, changes: { playing: true, sceneId: IDS.chorus } });
    expect(await run('play_scene', { sceneId: IDS.chorus, sceneName: 'Verse' })).toMatchObject({ success: true, changes: { sceneId: IDS.chorus } });
    expect(await run('play_scene', { sceneId: 'Nowhere' })).toMatchObject({ success: false, action: 'play_scene' });
    const main = await run('play_scene', { sceneName: 'Chorus', deck: 'main' });
    expect(main).toMatchObject({ success: false, action: 'play_scene', error: 'DECK_B_RETIRED' });
    expect(fake.playingB).toBe(false);
    expect(fake.bounces).toEqual([]);
  });

  describe('Play for another scene right after a tool chose one: who names a scene gets it, only the button gets the choice', () => {
    const page = (request: Json): Promise<unknown> => {
      const { ipcMain } = jest.requireMock('electron') as { ipcMain: { handle: jest.Mock } };
      registerDeckHandlers();
      const handler = ipcMain.handle.mock.calls.filter(([channel]) => channel === 'deck:play').at(-1)![1] as (event: unknown, request: Json) => Promise<unknown>;
      return handler({}, request);
    };
    const verse = { deckId: 'loop-a', contentId: IDS.verse, contentType: 'scene' };
    it.each<[string, () => Promise<unknown>, string]>([
      ['the page\'s button, which still shows the other scene', () => page({ ...verse, fromPage: true }), IDS.chorus],
      ['a panel in the page', () => page(verse), IDS.verse],
      ['a panel\'s deckPlay through its host', () => host('deckPlay', ['loop-a', IDS.verse, 'scene']), IDS.verse],
      ['play_scene by name', () => run('play_scene', { sceneName: 'Verse' }), IDS.verse],
      ['dsl_play, which names none', () => run('dsl_play'), IDS.chorus],
      ['deck_play, which names none', () => run('deck_play', { deckId: 'loop-a' }), IDS.chorus],
    ])('%s', async (_who, play, scene) => {
      expect(await run('scene_activate', { sceneId: 'Chorus' })).toMatchObject({ success: true });
      activeCoreDocument()!.doc.session.decks['loop-a'].activeSceneId = IDS.chorus; // the store's re-read
      expect(await play()).toMatchObject({ success: true });
      expect(fake.deckCalls).toContain('transport.play');
      expect(fake.deckCalls.filter((call) => call.startsWith('scene.activate')).at(-1)).toBe(`scene.activate ${scene}`);
    });
  });

  it('scene_queue is scene_activate; deck_set_global_bpm is the project tempo (its own tempo is a no-op)', async () => {
    expect(await run('scene_queue', { sceneId: 'Chorus' })).toMatchObject({ success: true, action: 'scene_activate', changes: { activatedId: IDS.chorus } });
    expect(await run('deck_set_global_bpm', { bpm: 120 })).toMatchObject({ success: true, changes: { bpm: 120, unchanged: true } });
    expect(await run('deck_set_global_bpm', { bpm: 1000 })).toMatchObject({ success: false, error: 'Invalid BPM' });
  });

  it('deck_set_mute and the deck reads run their one handler body over the core', async () => {
    expect(await run('deck_set_mute', { deckId: 'loop-a', muted: true })).toMatchObject({ success: true, changes: { deckId: 'loop-a', muted: true } });
    expect(fake.deckCalls).toContain('deck.mute loop-a');
    expect(await run('deck_set_mute', { deckId: 'loop-a', muted: false })).toMatchObject({ success: true });
    expect(fake.deckCalls).toContain('deck.unmute loop-a');
    expect(await run('deck_get_state', { deckId: 'loop-a' })).toMatchObject({ success: true, changes: { deckId: 'loop-a', state: { activeSceneId: IDS.verse } } });
  });
});

describe('the Load button (deck-assignment:load-scene-to-deck)', () => {
  it('D-674: a loop-b load is refused with DECK_B_RETIRED before anything reaches the core', async () => {
    expect(await loadSceneToDeck({ deckId: 'loop-b', sceneId: IDS.chorus }, { emitEvents: false })).toEqual({
      success: false,
      error: 'Deck B (the performance deck) is retired (D-674); use loop-a / the scene transport.',
      code: 'DECK_B_RETIRED',
    });
    expect(fake.deckCalls).toEqual([]);
    expect(fake.bounces).toEqual([]);
    expect(fake.held).toBeNull();
  });

  it('a loop-a load selects the scene from the document on a core project (no DB, no C++ scene folders)', async () => {
    expect(await loadSceneToDeck({ deckId: 'loop-a', sceneId: IDS.chorus }, { emitEvents: false })).toMatchObject({ success: true, engineAssigned: true, selected: true, coreProject: true });
    expect(fake.deckCalls).toEqual([`scene.activate ${IDS.chorus}`]);
    expect(fake.bounces).toEqual([]);
  });
});

describe('the panel door', () => {
  it('deckPlay / deckStop are the buttons; getTransportState reads the core transport', async () => {
    // D-674: Deck B is retired: the panel's loop-b Play and Stop are refused (DECK_B_RETIRED) before the core.
    expect(await host('deckPlay', ['loop-b'])).toMatchObject({ success: false, code: 'DECK_B_RETIRED' });
    expect(fake.playingB).toBe(false);
    expect(await host('getTransportState', [])).toEqual({ isPlaying: false, isPaused: false, bpm: 120, position: 0, timeSignature: '4/4' });
    expect(await host('deckStop', ['loop-b'])).toMatchObject({ success: false, code: 'DECK_B_RETIRED' });
    expect(await host('deckPlay', ['loop-c'])).toMatchObject({ success: false });
  });
});
