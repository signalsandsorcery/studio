/**
 * S-512 (D-383, Steve: "Keep it out of undo (Recommended)"): the deck's mute of the ORIGINAL scene on a clone deck
 * load, and its unmute on unload, carry `deckLoad: true`, the same call to both engines. The engine core honours the
 * flag only while a marked clone of that scene exists (a `core:deck` line, no undo step) and refuses it otherwise
 * (-32602 `{reason: 'deckLoadWithoutClone'}`); C++ ignores the param. So the unmute goes BEFORE `deck.deleteClone`,
 * and a refusal is logged once and the call re-sent without the flag (the source is never left un-muted).
 * D-392 (Steve: "as a general rule we should attempt to preserve mute/solos as much as possible"): the unload restores
 * the source's PRIOR mute only: unmuted if it was audible before the load; already muted, or unknown, stays muted.
 *
 * Real migrated SQLite, loadSceneToDeck, deck_unload and the assignment service; ONLY the engine (two fakes: one that
 * ignores the flag like C++, one that checks it like the core) and side services are faked.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type Database from 'better-sqlite3';

interface FakeFolder {
  id: string;
  name: string;
  muted: boolean;
  solo: boolean;
  trackIds: string[];
}
type MuteOpts = { deckLoad?: boolean } | undefined;
type MuteAnswer = { ok: boolean; error?: string; errorCode?: string; details?: unknown };

let mockTestDb: Database.Database;
let mockProject: { id: string; name: string; tempo: number; activeSceneId: string | null } | null = null;
let folders: FakeFolder[] = [];
let nextFolderId = 2001;
/** 'cpp': the flag is ignored. 'core': honoured only for a scene a live clone was made from, else refused. 'refuse': always refused. */
let engineKind: 'cpp' | 'core' | 'refuse' = 'cpp';
/** clone folder id → the source folder it was made from (the core's app.sasDeckClone marker). */
let cloneSource = new Map<string, string>();
/** Fail the scene list read the load makes just before its mute (the source's prior state is then unknown). */
let failPreMuteList = false;
/** The engine's track list (TrackInfo-like); clones get `perf_<source name>` tracks, unmuted and unsoloed like C++. */
interface FakeTrack { id: string; name: string; muted: boolean; solo: boolean }
let engineTracks: FakeTrack[] = [];
let nextTrackId = 3001;
/** isCoreProjectOpen(): the core copies source mute/solo into its clone itself. */
let mockCoreProject = false;

const findFolder = (ref: string): FakeFolder | undefined => folders.find((f) => f.id === ref) ?? folders.find((f) => f.name === ref);

const ok = async (): Promise<{ ok: true; data: { success: true } }> => ({ ok: true, data: { success: true } });
const engine = {
  getSceneList: jest.fn(async () => {
    // The pre-mute read: a clone exists and its source is not muted yet.
    if (failPreMuteList && folders.some((f) => cloneSource.get(f.id) && !findFolder(cloneSource.get(f.id)!)?.muted)) {
      return { ok: false, error: 'scene.list failed', data: undefined as unknown as FakeFolder[] };
    }
    return { ok: true, data: folders.map((f) => ({ ...f })) };
  }),
  getSceneInfo: jest.fn(async (id: string) => {
    const f = findFolder(id);
    return f ? { ok: true, data: { ...f } } : { ok: false, error: `Scene not found: ${id}` };
  }),
  deleteClonedScene: jest.fn(async (id: string) => {
    const before = folders.length;
    folders = folders.filter((f) => f.id !== id);
    cloneSource.delete(id);
    return { ok: true, data: { success: folders.length < before } };
  }),
  cloneSceneToDeck: jest.fn(async (sceneRef: string) => {
    const source = findFolder(sceneRef);
    const id = String(nextFolderId++);
    const cloneTrackIds: string[] = [];
    for (const tid of source?.trackIds ?? []) {
      const src = engineTracks.find((t) => t.id === tid);
      if (!src) continue;
      const ct = { id: String(nextTrackId++), name: `perf_${src.name}`, muted: false, solo: false };
      engineTracks.push(ct);
      cloneTrackIds.push(ct.id);
    }
    folders.push({ id, name: `perf_${source?.name ?? sceneRef}`, muted: false, solo: false, trackIds: cloneTrackIds });
    if (source) cloneSource.set(id, source.id);
    return { ok: true, data: { success: true, clonedSceneId: id } };
  }),
  setSceneMute: jest.fn(async (sceneRef: string, muted: boolean, opts?: MuteOpts): Promise<MuteAnswer> => {
    const f = findFolder(sceneRef);
    if (opts?.deckLoad === true && engineKind !== 'cpp') {
      const hasClone = !!f && [...cloneSource.values()].includes(f.id);
      if (engineKind === 'refuse' || !hasClone) {
        return {
          ok: false,
          errorCode: 'INVALID_PARAMS',
          error: 'deckLoad (deckLoadWithoutClone)',
          details: { reason: 'deckLoadWithoutClone' },
        };
      }
    }
    if (!f) return { ok: false, error: `Scene not found: ${sceneRef}` };
    f.muted = muted;
    return { ok: true };
  }),
  deckSetGlobalBPM: jest.fn(ok),
  deckSetLoopBars: jest.fn(ok),
  performanceDeckClearQueue: jest.fn(ok),
  performanceDeckLoadFile: jest.fn(async () => ({ ok: true, data: { success: true, durationSeconds: 8 } })),
  performanceDeckSetBPM: jest.fn(ok),
  performanceDeckSetBarCount: jest.fn(ok),
  performanceDeckSetTimeSignature: jest.fn(ok),
  getTrackList: jest.fn(async () => ({ ok: true, data: engineTracks.map((t) => ({ ...t })) })),
  setTrackMute: jest.fn(async (id: string, muted: boolean) => {
    const t = engineTracks.find((x) => x.id === id);
    if (t) t.muted = muted;
    return { ok: !!t };
  }),
  setTrackSolo: jest.fn(async (id: string, solo: boolean) => {
    const t = engineTracks.find((x) => x.id === id);
    if (t) t.solo = solo;
    return { ok: !!t };
  }),
  transportStop: jest.fn(ok),
};

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockProject,
  },
}));
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: () => Promise.resolve(engine),
}));
jest.mock('../../services/playback-rule-engine', () => ({
  getPlaybackRuleEngine: () => ({ stopDeck: async () => ({ success: true }) }),
}));
jest.mock('../../services/render-cache-service', () => ({
  getRenderStatus: async () => ({ status: 'fresh', path: '/tmp/s512-cached.wav' }),
}));
jest.mock('../../services/engine-load-guard', () => ({
  waitForEngineReady: async () => undefined,
}));
jest.mock('../../services/metrics-logger', () => ({
  logMetricsEvent: () => undefined,
}));
jest.mock('../../services/engine-sample-rate', () => ({
  getEngineSampleRate: async () => 48000,
  getCachedEngineSampleRate: () => 48000,
}));
jest.mock('../../services/core-project-state', () => ({
  ...(jest.requireActual('../../services/core-project-state') as object),
  isCoreProjectOpen: () => mockCoreProject,
}));
jest.mock('../../ipc-handlers/track-id-cache', () => ({
  registerTrackIdMappingIfNeeded: () => undefined,
}));

import { deck_load_scene, deck_unload } from '../deck-load-tools';
import { _resetDeckClonesForTests, loadSceneToDeck } from '../../services/deck-load-service';
import { createTestDatabase, seedProject, seedScene } from '../../../test/helpers/create-test-database';

/** Every setSceneMute call as [sceneRef, muted, deckLoad flag]. */
function muteCalls(): Array<[string, boolean, boolean]> {
  return engine.setSceneMute.mock.calls.map(([ref, muted, opts]) => [ref, muted, opts?.deckLoad === true]);
}

describe.each(['cpp', 'core'] as const)('S-512 D-383: the deck source mute carries deckLoad (%s engine)', (kind) => {
  let chorusId: string;
  let verseId: string;

  beforeEach(async () => {
    jest.clearAllMocks();
    _resetDeckClonesForTests();
    engineKind = kind;
    mockCoreProject = false; // the tools refuse on a core project; these tests drive the engine fakes only
    engineTracks = [];
    nextTrackId = 3001;
    cloneSource = new Map();
    failPreMuteList = false;
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    mockTestDb = await createTestDatabase();
    const project = seedProject(mockTestDb, { tempo: 120 });
    chorusId = seedScene(mockTestDb, project.id, { display_name: 'Chorus', length_bars: 8 }).id;
    verseId = seedScene(mockTestDb, project.id, { display_name: 'Verse', length_bars: 4 }).id;
    mockTestDb.prepare('UPDATE loop_sections SET name = id').run();
    mockProject = { id: project.id, name: 'Test Project', tempo: 120, activeSceneId: chorusId };
    folders = [
      { id: '1035', name: chorusId, muted: false, solo: false, trackIds: ['t-1'] },
      { id: '1036', name: verseId, muted: false, solo: false, trackIds: ['t-2'] },
    ];
    nextFolderId = 2001;
  });

  afterEach(() => {
    mockTestDb.close();
    jest.restoreAllMocks();
  });

  // Off a core project the deck's assignment was the retired music DB's (D-672): the loop-a load and deck_unload refuse in
  // their envelopes, so no source is muted or unmuted. On a core project both are core-routed (S-642).
  it('off a core project a loop-a load and deck_unload refuse and mute nothing', async () => {
    const loaded = await deck_load_scene.handler({ scene: 'Chorus' });
    expect(loaded.success).toBe(false);
    expect(engine.cloneSceneToDeck).not.toHaveBeenCalled();
    const unloaded = await deck_unload.handler({});
    expect(unloaded).toMatchObject({ success: false, action: 'deck_unload' });
    expect(unloaded.error).toMatch(/deck_unload: loop-a/);
    expect(muteCalls()).toEqual([]);
  });

  it('D-674: a loop-b (render) deck load is refused as retired and mutes nothing', async () => {
    const loaded = await deck_load_scene.handler({ scene: 'Chorus', deck: 'loop-b' });
    expect(loaded).toMatchObject({ success: false, error: 'DECK_B_RETIRED' });
    expect(muteCalls()).toEqual([]);
  });
});

describe.each(['cpp', 'core'] as const)('S-512 D-392: source track mute/solo on the deck clone (%s engine)', (kind) => {
  let chorusId: string;

  beforeEach(async () => {
    jest.clearAllMocks();
    _resetDeckClonesForTests();
    engineKind = kind;
    mockCoreProject = kind === 'core';
    cloneSource = new Map();
    failPreMuteList = false;
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    mockTestDb = await createTestDatabase();
    const project = seedProject(mockTestDb, { tempo: 120 });
    chorusId = seedScene(mockTestDb, project.id, { display_name: 'Chorus', length_bars: 8 }).id;
    mockTestDb.prepare('UPDATE loop_sections SET name = id').run();
    mockProject = { id: project.id, name: 'Test Project', tempo: 120, activeSceneId: chorusId };
    engineTracks = [
      { id: 't-bass', name: 'Bass', muted: true, solo: false },
      { id: 't-lead', name: 'Lead', muted: false, solo: true },
      { id: 't-pad', name: 'Pad', muted: false, solo: false },
    ];
    nextTrackId = 3001;
    folders = [{ id: '1035', name: chorusId, muted: false, solo: false, trackIds: ['t-bass', 't-lead', 't-pad'] }];
    nextFolderId = 2001;
  });

  afterEach(() => {
    mockTestDb.close();
    jest.restoreAllMocks();
  });

  it(kind === 'cpp'
    ? 'C++: off a core project the load refuses at the deck assignment (the retired music DB): nothing cloned, muted or soloed'
    : 'core: S-642, a core project never clones: deck A\'s load selects the scene from the document (nothing here)', async () => {
    // The service itself: on a core project it forks to the core's deck wire before any clone or DB read (S-642).
    const loaded = await loadSceneToDeck({ deckId: 'loop-a', sceneId: chorusId });
    if (kind === 'core') {
      // no core document in this suite: refused in words, and nothing cloned, muted or soloed
      expect(loaded).toMatchObject({ success: false, code: 'PROJECT_NOT_LOADED' });
      expect(engine.cloneSceneToDeck).not.toHaveBeenCalled();
    } else {
      // Off a core project the deck's assignment was the retired music DB's (D-672): refused in the load's envelope.
      expect(loaded).toMatchObject({ success: false });
      expect(String(loaded.error)).toMatch(/load-scene-to-deck: loop-a/);
      expect(engine.cloneSceneToDeck).not.toHaveBeenCalled();
    }
    expect(engine.setTrackMute).not.toHaveBeenCalled();
    expect(engine.setTrackSolo).not.toHaveBeenCalled();
    // The source tracks themselves are never touched.
    expect(engineTracks.filter((t) => t.id.startsWith('t-'))).toEqual([
      { id: 't-bass', name: 'Bass', muted: true, solo: false },
      { id: 't-lead', name: 'Lead', muted: false, solo: true },
      { id: 't-pad', name: 'Pad', muted: false, solo: false },
    ]);
  });
});

describe('S-512 mapCloneTracksToSource', () => {
  it('maps by perf_ name without a DB row, and leaves ambiguous names unmapped', async () => {
    const { mapCloneTracksToSource } = await import('../../services/deck-clone-track-map');
    const m = mapCloneTracksToSource({
      sourceTrackIds: ['s1', 's2', 's3'],
      cloneTrackIds: ['c1', 'c2', 'c3'],
      engineTracks: [
        { id: 's1', name: 'Bass' },
        { id: 's2', name: 'Keys' },
        { id: 's3', name: 'Keys' },
        { id: 'c1', name: 'perf_Bass' },
        { id: 'c2', name: 'perf_Keys' },
        { id: 'c3', name: 'perf_Keys' },
      ],
    });
    expect([...m]).toEqual([['c1', 's1']]);
  });
});
