/**
 * A delay that keeps to a note length takes its time from the song's tempo. Playing is tested in browserMixerFx.test.ts; here are
 * the mixes that go into a file: a scene, and the song (its preview, its export and what is published are the same mix).
 */
import type { SongPlan } from '../browserSongMix';
import { BrowserMixer } from '../browserMixer';
import { addPanelFx, delayTime, type PanelFx } from '../browserPanelFx';
import { renderScene } from '../browserSceneExport';
import { mixSong } from '../browserSongMix';

jest.mock('../browserLayerSound', () => ({ ...jest.requireActual<object>('../browserLayerSound'), renderLayer: jest.fn(async () => ({ loop: {} })) }));

const SEEN = 'the effects were given';
const fx = addPanelFx([], 'web-delay') as PanelFx[];
const track = { id: 'lead', sceneId: 'verse', pluginId: 'synths', volume: 0.8, pan: 0, meta: { fx } } as never;
const scene = { id: 'verse', name: 'Verse', bars: 4, timeSignature: '4/4' } as never;

/** The delay's time in ms in the mix at the moment it gets its effects. */
let times: (number | undefined)[];
beforeEach(() => {
  times = [];
  (globalThis as { OfflineAudioContext?: unknown }).OfflineAudioContext = class { destination = {}; };
  jest.spyOn(BrowserMixer.prototype, 'attach').mockImplementation(() => undefined);
  jest.spyOn(BrowserMixer.prototype, 'build').mockImplementation((make) => make());
  jest.spyOn(BrowserMixer.prototype, 'setBuses').mockImplementation(() => undefined);
  jest.spyOn(BrowserMixer.prototype, 'dispose').mockImplementation(() => undefined);
  jest.spyOn(BrowserMixer.prototype, 'setTrackFx').mockImplementation(function (this: BrowserMixer, chains) {
    for (const { fx: chain } of chains.values()) times.push(delayTime(chain[0], (this as unknown as { bpm: number }).bpm)?.ms);
    throw Error(SEEN);
  });
});
afterEach(() => {
  jest.restoreAllMocks();
  delete (globalThis as { OfflineAudioContext?: unknown }).OfflineAudioContext;
});

// A new delay starts at a dotted eighth: three quarters of a beat.
it.each([[60, 750], [90, 500], [174, 45_000 / 174]])('at %d BPM the delay is %d ms, in a scene and in a song', async (bpm, ms) => {
  await expect(renderScene(scene, [track], bpm)).rejects.toThrow(SEEN);
  const plan = { bpm, project: { scenes: { verse: scene } }, lowered: {}, geometry: {}, parts: [] } as unknown as SongPlan;
  expect(() => mixSong({} as BaseAudioContext, {} as AudioNode, plan, [{ track }] as never)).toThrow(SEEN);
  expect(times).toHaveLength(2);
  for (const time of times) expect(time).toBeCloseTo(ms, 6);
});
