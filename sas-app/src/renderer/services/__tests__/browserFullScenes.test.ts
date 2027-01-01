/** The song that a player gets has whole scenes, whatever the arrangement does with them. */
import { describe, expect, it } from '@jest/globals';
import { lowerLiteral, planGeometry, type ArrangementDoc, type SceneCatalog } from '@signalsandsorcery/arranger-contract';
import { hasNoSceneLevels, shapesItsScenes, withFullScenes } from '../browserFullScenes';
import { mendSound } from '../browserSongExport';
import type { BrowserProjectState } from '../browserProjectPersistence';

const catalog = {
  scenes: [{ id: 'a', name: 'Verse', loopBars: 4, meter: '4/4' }, { id: 'b', name: 'Drop', loopBars: 8, meter: '4/4' }, { id: 'c', name: 'Unused', loopBars: 4, meter: '4/4' }],
  tracks: [['a-bass', 'a'], ['a-drums', 'a'], ['b-bass', 'b'], ['b-drums', 'b']].map(([id, homeSceneId]) => ({ id, homeSceneId, name: id, panelId: null, role: null })),
} as unknown as SceneCatalog;
type Shape = { sceneId: string; lengthBars: number; layers?: object; newLayers?: 'on' | 'off'; label?: string };
const doc = (shapes: Shape[], over: object = {}) => ({
  schema: 'arrangement/1', id: 'doc', projectId: 'p', name: 'Song',
  instances: Object.fromEntries(shapes.map(({ label }, i) => [`i${i}`, { id: `i${i}`, orderKey: `a${i}`, variantId: `v${i}`, ...(label ? { label } : {}) }])),
  variants: Object.fromEntries(shapes.map(({ sceneId, lengthBars, layers = {}, newLayers = 'on' }, i) => [`v${i}`, { id: `v${i}`, sceneId, lengthBars, newLayers, layers }])),
  ...over,
}) as unknown as ArrangementDoc;
const project = (arrangement: ArrangementDoc | null) => ({ projectId: 'p', arrangement, scenes: {} }) as unknown as BrowserProjectState;
/** What sounds when: each track's spans in bars, with their fades. */
const heard = (arrangement: ArrangementDoc) => {
  const lowered = lowerLiteral(arrangement, catalog);
  const { layers } = planGeometry(lowered, catalog, { bpm: 120, sampleRate: 48_000 });
  return {
    sections: lowered.markers.map(({ sceneId, lengthBars }) => [sceneId, lengthBars]), silent: lowered.silentStems ?? [],
    spans: Object.fromEntries(layers.filter(({ runs }) => runs.length).map(({ trackId, runs }) => [trackId, runs.map(({ startFrame, endFrame, gainDb, envelope }) => [startFrame! / 96_000, endFrame! / 96_000, gainDb, (envelope ?? []).every(({ gain }) => gain === 1)])])),
  };
};
const plain = [{ sceneId: 'a', lengthBars: 4 }, { sceneId: 'b', lengthBars: 8 }];
const whole = { sections: [['a', 4], ['b', 8]], silent: [], spans: { 'a-bass': [[0, 4, 0, true]], 'a-drums': [[0, 4, 0, true]], 'b-bass': [[4, 12, 0, true]], 'b-drums': [[4, 12, 0, true]] } };

describe('whole scenes for the player', () => {
  it('leaves a song alone that plays each scene once and whole', () => {
    const given = project(doc(plain));
    expect(withFullScenes(given, catalog)).toBe(given);
    expect(withFullScenes(project(null), catalog).arrangement).toBeNull();
  });

  it.each<[string, ArrangementDoc]>([
    ['a fade in and a fade out', doc([{ sceneId: 'a', lengthBars: 4, layers: { 'a-bass': { fadeInBeats: 8 } } }, { sceneId: 'b', lengthBars: 8, layers: { 'b-bass': { fadeOutBeats: 8 } } }])],
    ['rows that rest for some bars', doc([{ sceneId: 'a', lengthBars: 4, layers: { 'a-drums': { play: { mask: '0011' } } } }, plain[1]])],
    ['a row that is off', doc([plain[0], { sceneId: 'b', lengthBars: 8, layers: { 'b-drums': { play: 'off' } } }])],
    ['a guest from another scene', doc([{ sceneId: 'a', lengthBars: 4, layers: { 'b-drums': { play: 'on' } } }, plain[1]])],
    ['tracks that are not on by themselves', doc([{ sceneId: 'a', lengthBars: 4, newLayers: 'off' }, plain[1]])],
    ['scenes that come again', doc([...plain, { sceneId: 'a', lengthBars: 4 }, { sceneId: 'b', lengthBars: 8 }])],
    ['sections longer and shorter than their scene', doc([{ sceneId: 'a', lengthBars: 16 }, { sceneId: 'b', lengthBars: 2 }])],
    ['a pickup', doc(plain, { pickupBars: 2 })],
  ])('%s: every scene once, whole, with all its tracks', (_, arrangement) => {
    expect(shapesItsScenes(arrangement, catalog)).toBe(true);
    const before = JSON.stringify(arrangement);
    const made = withFullScenes(project(arrangement), catalog).arrangement!;
    expect(heard(made)).toEqual(whole);
    expect(JSON.stringify(arrangement)).toBe(before);
    expect(shapesItsScenes(made, catalog)).toBe(false);
  });

  it('lets go of the levels that an older version took from the kicks alone, and keeps every other one', () => {
    const kick = { gainDb: 2.9, source: 'kick-match', match: { basis: 'kick' } };
    const overall = { gainDb: -3, source: 'kick-match', match: { basis: 'overall' } };
    const gains = (sceneGains: object) => withFullScenes(project(doc(plain, { sceneGains })), catalog).arrangement!.sceneGains;
    expect(gains({ a: kick, b: kick })).toBeUndefined();
    expect(gains({ a: kick, b: overall })).toEqual({ b: overall });
    expect(gains({ a: { gainDb: 2, source: 'manual' } })).toEqual({ a: { gainDb: 2, source: 'manual' } });
  });

  it('knows whether somebody has set the level of a scene in the song', () => {
    const given = (levels: object, over: object = {}) => hasNoSceneLevels({ ...project(doc(plain, over)), scenes: levels } as unknown as BrowserProjectState);
    expect(given({ a: {}, b: { levelDb: 0 } })).toBe(true);
    expect(given({ a: {}, b: { levelDb: -2 } })).toBe(false);
    expect(given({ a: {}, b: {} }, { sceneGains: { a: { gainDb: 2, source: 'manual' } } })).toBe(false);
    // A scene that is not in the song does not count, and one scene alone has nothing to be as loud as.
    expect(given({ a: {}, b: {}, c: { levelDb: -2 } })).toBe(true);
    expect(hasNoSceneLevels(project(doc([plain[0]])))).toBe(false);
  });

  it('keeps the order in which the scenes come first, muted rows and the levels of scenes', () => {
    const arrangement = doc([{ sceneId: 'b', lengthBars: 4, label: 'Intro' }, { sceneId: 'a', lengthBars: 4 }, { sceneId: 'b', lengthBars: 8 }], {
      trackStates: { 'a-drums': { muted: true } }, sceneGains: { b: { gainDb: -6, source: 'kick-match' } },
    });
    const { sections, silent, spans } = heard(withFullScenes(project(arrangement), catalog).arrangement!);
    expect(sections).toEqual([['b', 8], ['a', 4]]);
    expect(silent).toEqual(['a-drums']);
    expect(spans['b-bass']).toEqual([[0, 8, -6, true]]);
  });
});

describe('values that no file can hold', () => {
  it('are put right, and the frames without a number are counted once', () => {
    const [left, right] = [Float32Array.of(0.5, NaN, 20, -Infinity, 1), Float32Array.of(-0.25, NaN, -17, 0.1, 16)];
    expect(mendSound([left, right])).toBe(2);
    expect([...left]).toEqual([0.5, 0, 16, 0, 1]);
    expect([...right]).toEqual([-0.25, 0, -16, Math.fround(0.1), 16]);
  });
});
