/**
 * Gap G3 of S-027: `addTrackToScene` MOVES a track to be a direct child of the
 * scene, and the engine's idempotency guard only covers an existing DIRECT
 * child — so the project-load paths pulled every bussed track out of its panel
 * bus on each open. The load loops now skip the move for a track that is
 * already anywhere inside its scene (ancestor-derived `SceneInfo.trackIds`).
 *
 * FakePanelBusEngine reproduces the engine's move semantics, so the first case
 * pins the bug itself.
 */

import { describe, it, expect, beforeEach } from '@jest/globals';
import { FakePanelBusEngine } from '../../../test/helpers/fake-panel-bus-engine';
import {
  addTrackToSceneUnlessMember,
  isTrackInSceneSubtree,
  readSceneMembership,
} from '../scene-membership';

describe('scene membership (G3: keep bussed tracks in their bus)', () => {
  let engine: FakePanelBusEngine;
  let scene: string;
  let otherScene: string;
  let busFolder: string;
  let bussed: string;
  let direct: string;
  let elsewhere: string;
  let rootTrack: string;

  beforeEach(async () => {
    engine = new FakePanelBusEngine();
    scene = engine.addScene('scene-uuid-a');
    otherScene = engine.addScene('scene-uuid-b');
    const created = await engine.createPanelBus(scene, 'midi', 'bus:@signalsandsorcery/drum-generator:scene-uuid-a');
    busFolder = created.data!.engineFolderId;
    bussed = engine.addTrack({ name: 'kick', parentId: busFolder });
    direct = engine.addTrack({ name: 'pad', parentId: scene });
    elsewhere = engine.addTrack({ name: 'lead', parentId: otherScene });
    rootTrack = engine.addTrack({ name: 'pool', parentId: null });
    engine.clearCalls();
  });

  it('the raw engine call un-busses a bussed track (the bug being guarded)', async () => {
    await engine.addTrackToScene(bussed, scene);
    expect(engine.track(bussed).parentId).toBe(scene);
  });

  it('reads ancestor-derived membership: bus children count as scene members', async () => {
    const membership = await readSceneMembership(engine);
    expect([...(membership!.get(scene) ?? [])].sort()).toEqual([bussed, direct].sort());
    expect([...(membership!.get(otherScene) ?? [])]).toEqual([elsewhere]);
  });

  it('leaves a bussed track inside its bus — no RPC at all', async () => {
    const membership = await readSceneMembership(engine);
    engine.clearCalls();

    const outcome = await addTrackToSceneUnlessMember(engine, bussed, scene, membership);

    expect(outcome).toEqual({ status: 'already-member' });
    expect(engine.called('addTrackToScene')).toEqual([]);
    expect(engine.track(bussed).parentId).toBe(busFolder);
  });

  it('treats a direct child as already placed (what GUARD 4 did anyway)', async () => {
    const membership = await readSceneMembership(engine);
    expect(await addTrackToSceneUnlessMember(engine, direct, scene, membership)).toEqual({ status: 'already-member' });
    expect(engine.track(direct).parentId).toBe(scene);
  });

  it('still moves a track that lives elsewhere (root, or another scene) into the scene', async () => {
    const membership = await readSceneMembership(engine);

    expect(await addTrackToSceneUnlessMember(engine, rootTrack, scene, membership)).toEqual({ status: 'added' });
    expect(await addTrackToSceneUnlessMember(engine, elsewhere, scene, membership)).toEqual({ status: 'added' });
    expect(engine.track(rootTrack).parentId).toBe(scene);
    expect(engine.track(elsewhere).parentId).toBe(scene);
  });

  it('without a membership snapshot it behaves exactly as before (calls the engine)', async () => {
    const outcome = await addTrackToSceneUnlessMember(engine, direct, scene, null);
    expect(outcome).toEqual({ status: 'added' });
    expect(engine.called('addTrackToScene')).toEqual([[direct, scene]]);
  });

  it('a failed scene list yields no snapshot (never a partial one)', async () => {
    const broken = {
      getSceneList: async (): Promise<{ ok: false; error: string }> => ({ ok: false, error: 'timeout' }),
    };
    expect(await readSceneMembership(broken)).toBeNull();
    const throwing = {
      getSceneList: async (): Promise<never> => {
        throw new Error('socket closed');
      },
    };
    expect(await readSceneMembership(throwing)).toBeNull();
  });

  it('reports engine failures from the add', async () => {
    const outcome = await addTrackToSceneUnlessMember(engine, rootTrack, 'no-such-scene', null);
    expect(outcome.status).toBe('failed');
  });

  it('isTrackInSceneSubtree: true for bus children, false outside, null when the engine cannot say', async () => {
    expect(await isTrackInSceneSubtree(engine, bussed, scene)).toBe(true);
    expect(await isTrackInSceneSubtree(engine, elsewhere, scene)).toBe(false);
    expect(await isTrackInSceneSubtree(engine, bussed, 'no-such-scene')).toBeNull();
  });
});
