/** Ducking and Motion while the song plays: the kicks each panel hears, and where Motion starts over. */
import type { ArrangementGeometry, GeometryRun, LoweredArrangement } from '@signalsandsorcery/arranger-contract';
import { motionAnchors, songKicks, songShapes, songTrackShapes, type SongLayer } from '../browserArrangementShape';
import { toPanelBus } from '../../../shared/sasplay/panel-bus';

const run = (blockId: string, startBeat: number, lengthBeats: number, over: Partial<GeometryRun> = {}): GeometryRun => ({
  kind: 'lane', blockId, blockIndex: 0, startBeat, lengthBeats, sourceOffsetBeats: 0, loopBeats: 4, gainDb: 0,
  passes: Array.from({ length: Math.ceil(lengthBeats / 4) }, (_, i) => (
    { startBeat: startBeat + i * 4, lengthBeats: Math.min(4, lengthBeats - i * 4), sourceOffsetBeats: 0 })),
  ...over,
});
const layer = (trackId: string, pluginId: string, role: string, runs: GeometryRun[], velocity = 1, sceneId = 'verse'): SongLayer => ({
  trackId, sceneId, runs, barQn: 4, sceneQn: 4, lane: [],
  kick: { pluginId, role, loopQn: 4, notes: [0, 2].map((startBeat) => ({ pitch: 36, startBeat, velocity })) },
});
const NONE: ReadonlySet<string> = new Set();
/** Verse, chorus, verse: four quarter notes each. */
const song = {
  markers: ['verse', 'chorus', 'verse'].map((sceneId, i) => ({ blockId: `b${i}`, sceneId, startBeat: i * 4, missing: false })),
} as unknown as LoweredArrangement;
const length = { totalBeats: 12 } as ArrangementGeometry;

describe('the kicks of a song', () => {
  it('are where the arrangement puts them, and only while the drums play', () => {
    const kick = layer('k', 'drums', 'kick', [run('b0', 0, 4), run('b2', 8, 4)]);
    expect(songKicks([kick], 'pads', NONE).onsetsQn).toEqual([0, 2, 8, 10]);
  });
  it('follow a run that enters in the middle of its loop', () => {
    const late = run('b0', 1, 3, { passes: [{ startBeat: 1, lengthBeats: 3, sourceOffsetBeats: 1 }] });
    expect(songKicks([layer('k', 'drums', 'kick', [late])], 'pads', NONE).onsetsQn).toEqual([2]);
  });
  it("leave out the panel's own, a silenced row's and those a fade has closed", () => {
    const kick = layer('k', 'drums', 'kick', [run('b0', 0, 8, { envelope: [{ beat: 4, gain: 1 }, { beat: 6, gain: 0 }] })]);
    expect(songKicks([kick], 'drums', NONE).onsetsQn).toEqual([]);
    expect(songKicks([kick], 'pads', new Set(['k'])).onsetsQn).toEqual([]);
    expect(songKicks([kick], 'pads', NONE).onsetsQn).toEqual([0, 2, 4]);
  });
  it('keep their strength against the hardest kick of the whole song, not of their own scene', () => {
    const soft = layer('a', 'drums', 'kick', [run('b0', 0, 4)], 0.5);
    const hard = layer('b', 'drums', 'kick', [run('b1', 4, 4)], 1, 'chorus');
    expect(songKicks([soft, hard], 'pads', NONE).onsetVels).toEqual([0.5, 0.5, 1, 1]);
  });
});

describe('Motion in a song', () => {
  it('starts over at each section of its scene, and where a layer joins another scene', () => {
    const pad = layer('p', 'pads', 'pad', [run('b0', 0, 4), run('b1', 6, 2), run('b2', 8, 4, { continues: true })]);
    expect(motionAnchors('verse', [pad], song)).toEqual([0, 6, 8]);
    expect(motionAnchors('bridge', [], song)).toEqual([0]);
  });
});

it('a panel gets its own ducking and Motion over the whole song, and a plain panel gets neither', () => {
  const buses = new Map(Object.entries({
    pads: toPanelBus({ duck: { amount: 0.5, presetId: 'hard', source: 'four-floor', length: 'bar' }, motion: { amount: 1, target: 'amp' } }),
    bass: toPanelBus({ volumeDb: -3 }),
  }));
  const layers = [layer('p', 'pads', 'pad', [run('b0', 0, 4)]), layer('b', 'bass', 'bass', [run('b0', 0, 4)])];
  const shapes = songShapes('verse', buses, layers, song, length, NONE);
  expect([...shapes.keys()]).toEqual(['pads']);
  expect(shapes.get('pads')).toMatchObject({
    duck: { amount: 0.5, lengthQn: 4, onsets: Array.from({ length: 12 }, (_, i) => i) }, motion: { target: 'amp', barQn: 4, anchors: [0, 8] }, loopQn: 0,
  });
});

describe("a track's curve and animations in a song", () => {
  const duck = { amount: 1, presetId: 'hard', onsets: [0], velocities: [], lengthQn: 0 };
  const drawn = [{ time: 0, place: 1 }];
  const fade = [{ time: 0, place: 0.5 }];
  const shapeOf = (lane: SongLayer['lane'], animated: Parameters<typeof songTrackShapes>[1]) =>
    songTrackShapes([{ ...layer('p', 'pads', 'pad', [run('b2', 8, 8), run('b0', 1, 3, { passes: [{ startBeat: 1, lengthBeats: 3, sourceOffsetBeats: 1 }] })]), lane }], animated).get('p');

  it('play in each pass at its place in the scene', () => {
    expect(shapeOf([], new Map([['p', { duck, lane: fade }]]))).toEqual({
      duck, motion: null, lane: fade, loopQn: 4,
      passes: [{ at: 1, from: 1, length: 3 }, { at: 8, from: 0, length: 4 }, { at: 12, from: 0, length: 4 }],
    });
  });
  it('a drawn curve stands before a fade, and a track with neither has no shape', () => {
    expect(shapeOf(drawn, new Map([['p', { lane: fade }]]))?.lane).toBe(drawn);
    expect(shapeOf([], new Map())).toBeUndefined();
  });
});
