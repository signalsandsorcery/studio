/** Which layers of a song are in the sound graph together: one scene, for as long as it does not rest for long. */
import type { GeometryRun } from '@signalsandsorcery/arranger-contract';
import type { BrowserPluginTrack } from '../browserPluginState';
import { RING_SECONDS, songParts } from '../browserSongMix';

const RATE = 100;
const run = (start: number, end: number): GeometryRun => ({ startFrame: start * RATE, endFrame: end * RATE }) as unknown as GeometryRun;
const layer = (id: string, sceneId: string, ...runs: GeometryRun[]) => ({ track: { id, sceneId } as BrowserPluginTrack, runs });
const parts = (...layers: ReturnType<typeof layer>[]) => songParts({ layers, sampleRate: RATE })
  .map(({ sceneId, start, end, layers: own }) => [sceneId, start / RATE, end / RATE, own.map(({ track, runs }) => `${track.id} ${runs.length}`).join(', ')]);

describe('the parts of a song', () => {
  it('are its scenes, in the order in which they begin', () => {
    expect(parts(layer('b', 'B', run(10, 20)), layer('a', 'A', run(0, 10)), layer('a2', 'A', run(4, 10))))
      .toEqual([['A', 0, 10, 'a 1, a2 1'], ['B', 10, 20, 'b 1']]);
  });

  it('go on over a short rest, and begin again after one in which all effects have rung out', () => {
    const later = 10 + RING_SECONDS;
    expect(parts(layer('a', 'A', run(0, 10), run(later, later + 5)))).toEqual([['A', 0, later + 5, 'a 2']]);
    expect(parts(layer('a', 'A', run(0, 10), run(later + 1, later + 5)))).toEqual([['A', 0, 10, 'a 1'], ['A', later + 1, later + 5, 'a 1']]);
  });

  it('last until their longest layer ends, whichever began last', () => {
    expect(parts(layer('long', 'A', run(0, 60)), layer('short', 'A', run(5, 10)), layer('late', 'A', run(70, 80)))).toEqual([['A', 0, 80, 'long 1, short 1, late 1']]);
  });

  it('hold every run once', () => {
    const runs = Array.from({ length: 40 }, (_, i) => run(i * 7, i * 7 + 3));
    const made = songParts({ layers: [layer('a', 'A', ...runs.filter((_, i) => i % 5 === 0)), layer('b', 'B', ...runs.filter((_, i) => i % 5 !== 0))], sampleRate: RATE });
    expect(made.flatMap((part) => part.layers.flatMap((one) => one.runs)).sort((a, b) => a.startFrame! - b.startFrame!)).toEqual(runs);
  });
});
