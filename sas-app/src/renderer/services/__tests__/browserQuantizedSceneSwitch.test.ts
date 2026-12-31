/** Quantized loop-boundary scene switching parity for Web/Mobile Lab. */
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

let playing = false;
let bpm = 120;
let positionBeats = 0;
let wrapListeners: Array<(wrap: { loop: number; at: number }) => void> = [];
let sceneSnapshotReader: (() => unknown) | null = null;

const mockAudio = {
  ensureContext: () => ({ state: 'running', currentTime: 0, sampleRate: 48000 }),
  resume: jest.fn(async () => 'running'),
  play: jest.fn(async () => { playing = true; return { success: true, state: 'running' }; }),
  stop: jest.fn(() => { playing = false; positionBeats = 0; return { success: true }; }),
  pause: jest.fn(() => { playing = false; return { success: true }; }),
  seek: jest.fn((b: number) => { positionBeats = b; }),
  setTempo: jest.fn((next: number) => { bpm = next; }),
  setMuted: jest.fn(),
  getState: () => ({ playing, bpm, positionBeats, beatsPerBar: 4 }),
  onStateChange: jest.fn(() => () => undefined),
  onLoopWrapped: jest.fn((cb: (wrap: { loop: number; at: number }) => void) => {
    wrapListeners.push(cb);
    return () => { wrapListeners = wrapListeners.filter((x) => x !== cb); };
  }),
  onStoppedItself: jest.fn(() => () => undefined),
  onVoicesFailed: jest.fn(() => () => undefined),
  onSoundsLoaded: jest.fn(() => () => undefined),
  setAltHost: jest.fn(),
  bindLoopWindows: jest.fn(),
  bindSceneSnapshot: jest.fn((reader: () => unknown) => { sceneSnapshotReader = reader; }),
  attachPluginStateStore: jest.fn(),
  attachMasterFxStore: jest.fn(),
  attachSampleBufferResolver: jest.fn(),
  syncTracks: jest.fn(),
  warmQueuedScene: jest.fn(),
  refreshQueuedScene: jest.fn(),
  clearQueuedWarm: jest.fn(),
  commitQueuedHandoverIfReady: jest.fn(() => false),
  setPanelBuses: jest.fn(),
  setSceneLevel: jest.fn(),
  setMasterChords: jest.fn(),
  setChordProgression: jest.fn(),
  setMetronomeEnabled: jest.fn(),
  getMetronomeEnabled: () => false,
  getTrackLevels: () => [],
  getPanelBusLevels: () => ({ leftDb: -120, rightDb: -120, clipped: false }),
  getSceneLevel: () => ({ leftDb: -120, rightDb: -120, clipped: false }),
  getMasterLevels: () => ({ leftDb: -120, rightDb: -120, clipped: false }),
  setArranger: jest.fn(),
  soundRate: () => 48000,
  pass: () => null,
};

interface QueueTestApi {
  projectBinding: {
    getCurrentProject: () => Promise<{ project: { activeSceneId: string; scenes: Array<{ id: string; bars: number }> } }>;
    createScene: (name?: string) => Promise<{ success: boolean; id?: string; sceneId?: string }>;
    switchActiveScene: (id: string) => Promise<boolean>;
  };
  scene: {
    setBars: (sceneId: string, bars: number) => Promise<{ success: boolean }>;
    setLevel: (sceneId: string, db: number) => Promise<unknown>;
  };
  pluginHost: { invoke: (plugin: string, method: string, args: unknown[], scene?: string | null) => Promise<{ id: string }> };
  deck: {
    play: (id?: string) => Promise<{ success: boolean }>;
    stop: (id?: string) => Promise<{ success: boolean }>;
    setLoopBars: (id: string, bars: number) => Promise<{ success: boolean; bars?: number }>;
    getPhase: () => Promise<{ data: { currentBar: number; phase: number; loopCount: number }; playing: boolean }>;
    getState: (id: string) => Promise<{ deck: { activeSceneId: string; loopBars: number; playing: boolean } }>;
    getSceneQueue: () => Promise<{ playing: boolean; activeSceneId: string | null; playingSceneId: string | null; queuedSceneId: string | null }>;
    onSceneQueueChanged: (cb: (state: unknown) => void) => () => void;
  };
}

function loadFreshShim(): QueueTestApi {
  localStorage.clear();
  const win = window as unknown as Record<string, unknown>;
  delete win.electronAPI;
  delete win.__SAS_PHASE3__;
  delete win.__SAS_CLERK_GET_TOKEN__;

  const shimPath = path.resolve(__dirname, '../browserElectronApiShim.ts');
  const rawSource = fs
    .readFileSync(shimPath, 'utf8')
    .replace(/\bimport\.meta\b/g, '({ env: {} })');
  const { outputText } = ts.transpileModule(rawSource, {
    fileName: shimPath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  });

  const shimDir = path.dirname(shimPath);
  const audioProxy = new Proxy(mockAudio as Record<string, unknown>, {
    get(target, prop: string) {
      if (prop in target) return target[prop];
      if (prop.startsWith('on')) return () => () => undefined;
      return () => undefined;
    },
  });
  const jestRequire = (id: string): unknown => {
    if (id === './browserAudioEngine') {
      return { getBrowserAudioEngine: () => audioProxy, beatAt: () => 0 };
    }
    return id.startsWith('.') ? require(path.resolve(shimDir, id)) : require(id);
  };
  const cjsExports: Record<string, unknown> = {};
  const cjsModule = { exports: cjsExports };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  new Function('require', 'module', 'exports', outputText)(
    jestRequire,
    cjsModule,
    cjsExports,
  );

  return win.electronAPI as QueueTestApi;
}

describe('browser quantized scene switching', () => {
  beforeEach(() => {
    playing = false;
    bpm = 120;
    positionBeats = 0;
    wrapListeners = [];
    sceneSnapshotReader = null;
    jest.clearAllMocks();
  });

  it('queues a switch while playing, keeps playing scene loop bars until boundary, and hands over on loop wrap', async () => {
    const api = loadFreshShim();
    const seen: unknown[] = [];
    api.deck.onSceneQueueChanged((s) => seen.push(s));

    const initial = await api.projectBinding.getCurrentProject();
    const sceneA = initial.project.activeSceneId;
    await api.scene.setBars(sceneA, 4);
    const created = await api.projectBinding.createScene('BBB');
    const sceneB = (created.sceneId ?? created.id)!;
    await api.scene.setBars(sceneB, 8);
    await api.projectBinding.switchActiveScene(sceneA);

    await api.deck.play('loop-a');
    positionBeats = 10; // bar 3 of 4-bar Scene A
    mockAudio.syncTracks.mockClear();

    expect(await api.projectBinding.switchActiveScene(sceneB)).toBe(true);
    expect(await api.deck.getSceneQueue()).toEqual({
      playing: true,
      activeSceneId: sceneB,
      playingSceneId: sceneA,
      queuedSceneId: sceneB,
    });
    expect(mockAudio.warmQueuedScene).toHaveBeenCalledTimes(1);
    expect(mockAudio.syncTracks).not.toHaveBeenCalled();
    expect((sceneSnapshotReader?.() as { activeSceneId?: string })?.activeSceneId).toBe(sceneA);
    expect((await api.deck.getState('loop-a')).deck.loopBars).toBe(4);
    expect((await api.deck.getPhase()).data.currentBar).toBe(3);

    // Loop boundary finishes bar 4 of Scene A -> hands over to pre-warmed 8-bar Scene B.
    for (const cb of [...wrapListeners]) cb({ loop: 1, at: 8 });

    expect(await api.deck.getSceneQueue()).toEqual({
      playing: true,
      activeSceneId: sceneB,
      playingSceneId: sceneB,
      queuedSceneId: null,
    });
    expect(mockAudio.clearQueuedWarm).toHaveBeenCalled();
    expect(mockAudio.syncTracks).toHaveBeenCalledTimes(1);
    expect((await api.deck.getState('loop-a')).deck.loopBars).toBe(8);
    expect(seen.length).toBeGreaterThanOrEqual(3);
  });

  it('a change of the mix of a waiting scene waits with it, and leaves the one that sounds as it is', async () => {
    const api = loadFreshShim();
    const sceneA = (await api.projectBinding.getCurrentProject()).project.activeSceneId;
    const created = await api.projectBinding.createScene('BBB');
    const sceneB = (created.sceneId ?? created.id)!;
    await api.projectBinding.switchActiveScene(sceneA);
    await api.deck.play('loop-a');
    await api.projectBinding.switchActiveScene(sceneB);
    mockAudio.setSceneLevel.mockClear();
    mockAudio.refreshQueuedScene.mockClear();
    await api.scene.setLevel(sceneB, -6);
    expect(mockAudio.setSceneLevel).not.toHaveBeenCalled();
    expect(mockAudio.refreshQueuedScene).toHaveBeenCalledTimes(1);
    await api.scene.setLevel(sceneA, -3);
    expect(mockAudio.setSceneLevel).toHaveBeenCalledWith(-3);
  });

  it('a track added while a panel has no scene goes to the scene of the song, and never to one that is not there', async () => {
    const api = loadFreshShim();
    const scene = (await api.projectBinding.getCurrentProject()).project.activeSceneId;
    const add = (at: string | null) => api.pluginHost.invoke('@signalsandsorcery/drum-generator', 'createTrack', [{ name: 'Kick' }], at);
    const { id } = await add(null);
    const listed = await api.pluginHost.invoke('@signalsandsorcery/drum-generator', 'listSceneTracks', [], scene) as unknown as { dbId: string }[];
    expect(listed.map((track) => track.dbId)).toEqual([id]);
    await expect(add('gone')).rejects.toThrow('This scene is no longer there');
  });

  it('cancels a queued switch when clicking back on the playing scene before the boundary', async () => {
    const api = loadFreshShim();
    const initial = await api.projectBinding.getCurrentProject();
    const sceneA = initial.project.activeSceneId;
    const created = await api.projectBinding.createScene('BBB');
    const sceneB = (created.sceneId ?? created.id)!;

    await api.deck.play('loop-a');
    await api.projectBinding.switchActiveScene(sceneB);
    expect((await api.deck.getSceneQueue()).queuedSceneId).toBe(sceneB);

    mockAudio.clearQueuedWarm.mockClear();
    await api.projectBinding.switchActiveScene(sceneA);
    expect(await api.deck.getSceneQueue()).toEqual({
      playing: true,
      activeSceneId: sceneA,
      playingSceneId: sceneA,
      queuedSceneId: null,
    });
    expect(mockAudio.clearQueuedWarm).toHaveBeenCalledTimes(1);
  });

  it('commits a pre-staged sample-accurate handover at loop wrap without falling back to syncTracks', async () => {
    const api = loadFreshShim();
    const initial = await api.projectBinding.getCurrentProject();
    const sceneA = initial.project.activeSceneId;
    await api.scene.setBars(sceneA, 4);
    const created = await api.projectBinding.createScene('BBB');
    const sceneB = (created.sceneId ?? created.id)!;
    await api.scene.setBars(sceneB, 8);
    await api.projectBinding.switchActiveScene(sceneA);

    await api.deck.play('loop-a');
    await api.projectBinding.switchActiveScene(sceneB);
    mockAudio.syncTracks.mockClear();
    mockAudio.commitQueuedHandoverIfReady.mockReturnValueOnce(true);

    for (const cb of [...wrapListeners]) cb({ loop: 1, at: 8 });

    expect(mockAudio.commitQueuedHandoverIfReady).toHaveBeenCalledWith(sceneB);
    expect(mockAudio.syncTracks).not.toHaveBeenCalled();
    expect(await api.deck.getSceneQueue()).toEqual({
      playing: true,
      activeSceneId: sceneB,
      playingSceneId: sceneB,
      queuedSceneId: null,
    });
    expect((await api.deck.getState('loop-a')).deck.loopBars).toBe(8);
  });
});
