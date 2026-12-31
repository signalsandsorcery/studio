// Behavioral parity test verifying browserElectronApiShim audioEngine, engine,
// deck, and masterMonitor IPC methods match the canonical preload/index.ts shapes.

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

interface TransportShimApi {
  audioEngine: {
    getStatus: () => Promise<{
      status: 'checking' | 'running' | 'stopped' | 'error' | 'starting';
      version?: string;
    }>;
  };
  deck: {
    addTrack: (trackId: string, deckId: string) => Promise<{ success: boolean; trackId: string; deckId: string }>;
    setBPM: (deckId: string, bpm: number) => Promise<unknown>;
    getBpmLockStatus: () => Promise<{
      success: boolean;
      lockStatus: {
        isLocked: boolean;
        currentBpm: number | null;
        sceneCount: number;
        transitionCount: number;
      } | null;
      locked: boolean;
      bpm: number;
    }>;
    getSceneQueue: () => Promise<{ playingSceneId: string | null; queuedSceneId: string | null }>;
    getState: (deckId: string) => Promise<{
      success: boolean;
      deck: {
        id: string;
        playing: boolean;
        bpm: number;
        activeSceneId: string | null;
        loopBars: number;
      };
    }>;
    onSceneQueueChanged: (cb: (data: unknown) => void) => () => void;
    onPhaseUpdate: (cb: (data: unknown) => void) => () => void;
    setActiveScene: (deckId: string, contentId: string, contentType?: 'scene') => Promise<{
      success: boolean;
      sceneId: string;
    }>;
    setLoopBars: (deckIdOrBars: string | number, maybeBars?: number) => Promise<{ success: boolean; bars: number }>;
  };
  scene: { setBars: (sceneId: string, bars: number) => Promise<{ success: boolean }> };
  engine: {
    seek: (beats: number) => Promise<{ success: boolean }>;
    onPerformanceDeckStateChanged: (cb: (data: unknown) => void) => () => void;
    onTransportStateChanged: (cb: (data: unknown) => void) => () => void;
  };
  masterMonitor: {
    getLevels: () => Promise<{ leftDb: number; rightDb: number; active: boolean }>;
    getStatus: () => Promise<{ available: boolean; fxCount: number; latencySamples: number }>;
  };
}

function loadFreshShim(): TransportShimApi {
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
  const jestRequire = (id: string): unknown =>
    id.startsWith('.') ? require(path.resolve(shimDir, id)) : require(id);
  const cjsExports: Record<string, unknown> = {};
  const cjsModule = { exports: cjsExports };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  new Function('require', 'module', 'exports', outputText)(
    jestRequire,
    cjsModule,
    cjsExports,
  );

  return win.electronAPI as TransportShimApi;
}

describe('browserElectronApiShim transport / deck / engine IPC parity', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    const win = window as unknown as Record<string, unknown>;
    delete win.electronAPI;
  });

  it('exposes audioEngine.getStatus matching preload status union', async () => {
    const api = loadFreshShim();
    const res = await api.audioEngine.getStatus();
    expect(['checking', 'running', 'stopped', 'error', 'starting']).toContain(res.status);
    expect(typeof res.version).toBe('string');
  });

  it('returns full lockStatus shape from deck.getBpmLockStatus', async () => {
    const api = loadFreshShim();
    const res = await api.deck.getBpmLockStatus();
    expect(res.success).toBe(true);
    expect(res.lockStatus).not.toBeNull();
    expect(res.lockStatus).toEqual(
      expect.objectContaining({
        isLocked: false,
        currentBpm: res.bpm,
        transitionCount: 0,
      }),
    );
    expect(typeof res.lockStatus?.sceneCount).toBe('number');
  });

  it('the playhead loops over the active scene\'s length without any deck write from a view', async () => {
    const api = loadFreshShim();
    const active = (await api.deck.getState('loop-a')).deck.activeSceneId as string;
    expect(active).toBeTruthy();
    const seen: Array<{ currentBar: number; phase: number }> = [];
    const off = api.deck.onPhaseUpdate((snap) => seen.push(snap as { currentBar: number; phase: number }));
    expect(await api.scene.setBars(active, 8)).toMatchObject({ success: true });
    await api.engine.seek(20);
    off();
    expect(seen[seen.length - 1]).toMatchObject({ currentBar: 6, phase: 20 / 32 });
  });

  it('tracks activeSceneId and loopBars across deck.getState, getSceneQueue, and addTrack', async () => {
    const api = loadFreshShim();
    await api.deck.setActiveScene('loop-a', 'scene-1', 'scene');
    await api.deck.setLoopBars('loop-a', 8);

    const stateRes = await api.deck.getState('loop-a');
    expect(stateRes.success).toBe(true);
    expect(stateRes.deck).toEqual(
      expect.objectContaining({
        id: 'loop-a',
        activeSceneId: 'scene-1',
        loopBars: 8,
      }),
    );
    expect(typeof stateRes.deck.playing).toBe('boolean');
    expect(typeof stateRes.deck.bpm).toBe('number');

    const queueRes = await api.deck.getSceneQueue();
    expect(queueRes).toEqual({
      playing: false,
      activeSceneId: 'scene-1',
      playingSceneId: 'scene-1',
      queuedSceneId: null,
    });

    const addRes = await api.deck.addTrack('trk-1', 'loop-a');
    expect(addRes).toEqual({ success: true, trackId: 'trk-1', deckId: 'loop-a' });
  });

  it('tells a new tempo once, and nothing while only the position moves', async () => {
    const api = loadFreshShim();
    const told: unknown[] = [];
    const off = api.engine.onTransportStateChanged((state) => told.push(state));
    for (const beat of [1, 2, 3]) await api.engine.seek(beat);
    expect(told).toEqual([]);
    await api.deck.setBPM('loop-a', 97);
    await api.engine.seek(4);
    off();
    expect(told).toEqual([expect.objectContaining({ bpm: 97, playing: false })]);
  });

  it('exposes engine.onPerformanceDeckStateChanged and deck.onSceneQueueChanged unsubscribers', () => {
    const api = loadFreshShim();
    const unsubPerf = api.engine.onPerformanceDeckStateChanged(() => {});
    const unsubQueue = api.deck.onSceneQueueChanged(() => {});
    expect(typeof unsubPerf).toBe('function');
    expect(typeof unsubQueue).toBe('function');
    expect(() => unsubPerf()).not.toThrow();
    expect(() => unsubQueue()).not.toThrow();
  });

  it('exposes masterMonitor.getStatus and getLevels with preload-compatible fields', async () => {
    const api = loadFreshShim();
    const status = await api.masterMonitor.getStatus();
    expect(typeof status.available).toBe('boolean');
    expect(typeof status.fxCount).toBe('number');
    expect(typeof status.latencySamples).toBe('number');

    const levels = await api.masterMonitor.getLevels();
    expect(typeof levels.leftDb).toBe('number');
    expect(typeof levels.rightDb).toBe('number');
    expect(typeof levels.active).toBe('boolean');
  });
});
