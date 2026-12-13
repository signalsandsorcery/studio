/**
 * Gap G3 of S-027 on the agent surface: `scene_add_track` and
 * `scene_move_track` used to call the engine's move unconditionally, which
 * pulls a bussed track OUT of its panel bus (the engine's idempotency guard
 * covers only a DIRECT child of the scene). A track already anywhere inside
 * the target scene — directly or inside one of its panel buses — is now left
 * in place and reported with `changes.alreadyInScene`.
 *
 * The engine is FakePanelBusEngine (it reproduces the move semantics); the
 * selector gates and the scene-service boundary are mocked.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { FakePanelBusEngine } from '../../../test/helpers/fake-panel-bus-engine';

let engine = new FakePanelBusEngine();

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve(engine)),
}));

jest.mock('../../services/scene-service', () => ({
  createSceneWithEngine: jest.fn(),
  deleteSceneWithEngine: jest.fn(),
  duplicateSceneWithEngine: jest.fn(),
  getSceneBars: jest.fn(),
  setSceneBars: jest.fn(),
  getSceneTimeSignature: jest.fn(),
  setSceneTimeSignature: jest.fn(),
  dbSceneIdFromAnyId: jest.fn(),
  ALLOWED_SCENE_BARS: [2, 4, 8, 16],
}));

jest.mock('../../ipc-handlers/loop-bars-sync', () => ({
  resyncSceneTimeSignatureToEngine: jest.fn(),
  setSceneLoopRangeAndSync: jest.fn(),
}));

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: jest.fn(),
  },
}));

// Selector gates resolve straight to the engine ids the tests pass.
jest.mock('../lib/prerequisites', () => ({
  requireProject: jest.fn(() => ({ ok: true })),
  requireActiveSceneAsync: jest.fn(async () => ({ ok: true })),
  findSceneBySelector: jest.fn(async (sel: string) => ({ ok: true, sceneId: sel, sceneName: `scene ${sel}` })),
  findTrackBySelector: jest.fn(async (sel: string) => ({ ok: true, trackId: sel, trackName: `track ${sel}` })),
}));

import { scene_add_track, scene_move_track } from '../scene-operations';

describe('scene_add_track / scene_move_track keep bussed tracks in their bus (G3)', () => {
  let scene: string;
  let otherScene: string;
  let busFolder: string;
  let bussed: string;
  let rootTrack: string;

  beforeEach(async () => {
    engine = new FakePanelBusEngine();
    scene = engine.addScene('scene-uuid-a');
    otherScene = engine.addScene('scene-uuid-b');
    busFolder = (await engine.createPanelBus(scene, 'sample', 'bus:@signalsandsorcery/loops:scene-uuid-a')).data!.engineFolderId;
    bussed = engine.addTrack({ name: 'pad loop', parentId: busFolder });
    rootTrack = engine.addTrack({ name: 'orphan', parentId: null });
    engine.clearCalls();
  });

  it('scene_add_track leaves a track already inside the scene (in its bus) in place', async () => {
    const result = await scene_add_track.handler({ sceneId: scene, trackId: bussed });

    expect(result.success).toBe(true);
    expect(result.changes).toMatchObject({ trackId: bussed, sceneId: scene, alreadyInScene: true });
    expect(engine.called('addTrackToScene')).toEqual([]);
    expect(engine.track(bussed).parentId).toBe(busFolder);
  });

  it('scene_add_track still moves an orphan (root) track into the scene', async () => {
    const result = await scene_add_track.handler({ sceneId: scene, trackId: rootTrack });

    expect(result.success).toBe(true);
    expect(result.changes?.alreadyInScene).toBeUndefined();
    expect(engine.track(rootTrack).parentId).toBe(scene);
  });

  it('scene_move_track into the scene the track already lives in is a no-op (stays bussed)', async () => {
    const result = await scene_move_track.handler({ trackId: bussed, targetSceneId: scene });

    expect(result.success).toBe(true);
    expect(result.changes).toMatchObject({ trackId: bussed, newSceneId: scene, alreadyInScene: true });
    expect(engine.called('removeTrackFromScene')).toEqual([]);
    expect(engine.called('addTrackToScene')).toEqual([]);
    expect(engine.track(bussed).parentId).toBe(busFolder);
  });

  it('scene_move_track to ANOTHER scene still moves the track (it leaves the source bus, as it should)', async () => {
    const result = await scene_move_track.handler({ trackId: bussed, targetSceneId: otherScene });

    expect(result.success).toBe(true);
    expect(result.changes?.alreadyInScene).toBeUndefined();
    expect(engine.track(bussed).parentId).toBe(otherScene);
  });
});
