/** @jest-environment node */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null) },
}));

import { buildCrossfadeVolumeCurves } from '../../../shared/transition/crossfade-meta';
import { CORE_TOOL_HANDLERS } from '../../tools/core/core-tool-handlers';
import { runCoreRouted } from '../core-routed-call';
import { peekCoreDocumentStore } from '../core-document-runtime';
import { coreScenes, type CoreScene, type CoreTrack } from '../core-document';
import { CORE_LANE_DERIVED_META_KEY } from '../core-meta';
import { undo } from '../undo-service';
import { submitCoreIntents } from '../core-write-context';
import { FakeAnimateCore } from './fixtures/core-animate-fake';
import { installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';

class Core extends FakeAnimateCore {
  /** The engine marks a curve that Animate derived. */
  mark(trackId: string): void {
    this.track(trackId)!.track.meta = { [CORE_LANE_DERIVED_META_KEY]: true };
  }
}

let fake: Core;
const project = () => peekCoreDocumentStore()!.getDocument()!.project;
const parts = (): { scene: CoreScene; tracks: CoreTrack[] } => {
  const { scene } = coreScenes(project()).find((p) => p.scene.tracks.length > 1)!;
  return { scene, tracks: scene.tracks };
};
const curve = (n: number) => parts().tracks[n].volumeAutomation ?? [];
/** Two layers of a scene as a crossfade leaves them, at the scene's own tempo, length and meter. */
const crossfade = (bars: number, bpm: number, sliderPos = 0.3, meter = '4/4') => buildCrossfadeVolumeCurves(bars, bpm, sliderPos, 32, meter);
const draw = async (n: number, points: unknown): Promise<void> => {
  expect((await submitCoreIntents([{ command: 'mix.setVolumeAutomation', params: { strip: parts().tracks[n].id, points } }])).ok).toBe(true);
};

beforeEach(async () => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  fake = new Core();
  installFakeCore(fake);
  const { origin, target } = crossfade(parts().scene.lengthBars, project().tempo);
  await draw(0, origin);
  await draw(1, target);
});
afterEach(() => {
  uninstallFakeCore();
  jest.restoreAllMocks();
});

describe('a crossfade lasts as long as its scene', () => {
  const same = (n: number, want: Array<{ time: number; db: number }>): void => {
    expect(curve(n).map((p) => p.db)).toEqual(want.map((p) => p.db));
    curve(n).forEach((p, i) => expect(Math.abs(p.time - want[i].time)).toBeLessThan(0.0021));
  };

  it.each([200, 67])('at %d BPM it is what it would be if it were made at that tempo', async (bpm) => {
    expect((await CORE_TOOL_HANDLERS.dsl_set_tempo({ bpm })).success).toBe(true);
    const want = crossfade(parts().scene.lengthBars, bpm);
    same(0, want.origin);
    same(1, want.target);
  });

  it('in a longer scene it goes on to the new end, and one Undo takes back the length and the curves', async () => {
    const { scene } = parts();
    const before = [curve(0), curve(1)];
    expect((await runCoreRouted('scene_set_bars', () => CORE_TOOL_HANDLERS.scene_set_bars({ sceneId: scene.id, barLength: 16 }))).error).toBeUndefined();
    const want = crossfade(16, project().tempo);
    same(0, want.origin);
    same(1, want.target);
    await undo();
    expect(parts().scene.lengthBars).toBe(scene.lengthBars);
    expect([curve(0), curve(1)]).toEqual(before);
  });

  it('follows a tempo, a length and a meter that change together', async () => {
    const { scene } = parts();
    const r = await submitCoreIntents([
      { command: 'scene.setLength', params: { sceneId: scene.id, bars: 8 } },
      { command: 'scene.setMeter', params: { sceneId: scene.id, num: 6, den: 8 } },
      { command: 'project.setTempo', params: { bpm: 90 } },
    ]);
    expect(r.ok).toBe(true);
    same(0, crossfade(8, 90, 0.3, '6/8').origin);
  });

  it('comes back exactly after many changes of tempo', async () => {
    const { tempo } = project();
    const before = curve(0);
    for (const bpm of [71, 203, 97.3, 164, tempo]) await CORE_TOOL_HANDLERS.dsl_set_tempo({ bpm });
    same(0, before);
  });

  it('a curve that does not end with the scene, and one of another scene, stay as they are', async () => {
    const drawn = [{ time: 0, db: 0 }, { time: 1.25, db: -12 }];
    await draw(0, drawn);
    const { scene } = parts();
    const other = coreScenes(project()).find((p) => p.scene.id !== scene.id && p.scene.tracks.length > 0)!;
    expect((await runCoreRouted('scene_set_bars', () => CORE_TOOL_HANDLERS.scene_set_bars({ sceneId: scene.id, barLength: 16 }))).error).toBeUndefined();
    expect(curve(0)).toEqual(drawn);
    const kept = curve(1);
    await submitCoreIntents([{ command: 'scene.setLength', params: { sceneId: other.scene.id, bars: 16 } }]);
    expect(curve(1)).toEqual(kept);
  });

  it('a curve that Animate made, and one that the change itself brings, are not written over', async () => {
    const { scene, tracks } = parts();
    fake.mark(tracks[0].id);
    await peekCoreDocumentStore()!.resync();
    const mine = [{ time: 0, db: -3 }, { time: 2, db: 0 }];
    const before = curve(0);
    const r = await submitCoreIntents([
      { command: 'scene.setLength', params: { sceneId: scene.id, bars: 16 } },
      { command: 'mix.setVolumeAutomation', params: { strip: tracks[1].id, points: mine } },
    ]);
    expect(r.ok).toBe(true);
    expect(curve(0)).toEqual(before);
    expect(curve(1)).toEqual(mine);
  });

  it('the same tempo again changes nothing', async () => {
    const before = fake.submits().length;
    await CORE_TOOL_HANDLERS.dsl_set_tempo({ bpm: project().tempo });
    expect(fake.submits().slice(before).every((x) => x.command === 'project.setTempo')).toBe(true);
  });
});
