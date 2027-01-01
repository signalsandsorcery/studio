/** @jest-environment node */
import { afterEach, describe, expect, it } from '@jest/globals';
import { _resetAheadForTests, inOrderHeard, layerPace, noteLayerSeconds, readyInTime, waitingPlay, whilePlayWaits, type Song } from '../core-arrangement-ahead';

/** Sections of four 4/4 bars at 120: eight seconds each. A layer counts as heard from the bar before its section. */
const song = (order: string[], loop: Song['loop'] = null, guests: Record<string, string[]> = {}): Song => ({
  bpm: 120, loop,
  sections: {
    instances: order.map((name, i) => ({ variantId: name, startQn: 16 * i, lengthBars: 4, meter: '4/4' })),
    variants: [...new Set(order)].map((name) => ({ variantId: name, layers: [name, ...(guests[name] ?? [])].map((trackId) => ({ trackId })) })),
  } as unknown as Song['sections'],
});
const layers = (...ids: string[]) => ids.map((trackId) => ({ sceneId: 's', trackId }));
const heard = (of: Song, from: number, ...ids: string[]) => inOrderHeard(layers(...ids), of, from).map(({ layer, due }) => [layer.trackId, due]);

afterEach(_resetAheadForTests);

describe('the layers of a song in the order they are heard', () => {
  it('goes by the section that plays a layer, also where it is a guest, and by where Play begins', () => {
    expect(heard(song(['a', 'b', 'c']), 0, 'c', 'b', 'a')).toEqual([['a', 0], ['b', 6], ['c', 14]]);
    expect(heard(song(['a', 'b', 'c'], null, { a: ['c'] }), 0, 'b', 'c')).toEqual([['c', 0], ['b', 6]]);
    expect(heard(song(['a', 'b', 'a']), 10, 'a', 'b')).toEqual([['b', 0], ['a', 4]]);
    expect(heard(song(['a', 'b', 'c']), 10, 'a', 'c', 'elsewhere')).toEqual([['c', 4], ['a', Infinity], ['elsewhere', Infinity]]);
  });

  it('a loop comes back to its first section; what follows it counts for the bar in which it may enter early', () => {
    expect(heard(song(['a', 'b', 'c', 'd'], { start: 8, end: 24 }), 18, 'a', 'b', 'c', 'd')).toEqual([['c', 0], ['d', 4], ['b', 6], ['a', Infinity]]);
    expect(heard(song(['a', 'b', 'c'], { start: 0, end: 8 }), 17, 'c', 'a')).toEqual([['c', 0], ['a', Infinity]]);
  });
});

describe('Play begins when the rest will be there in time', () => {
  const rest = (...due: number[]) => due.map((at) => ({ layer: layers('x')[0]!, due: at }));
  it('counts every layer that is made before the one that is heard', () => {
    const even = (seconds: number) => ({ slowest: seconds, usual: seconds });
    expect(readyInTime(rest(0, 6), even(0.03))).toBe(false);
    expect(readyInTime(rest(6, 6, 14), even(0.03))).toBe(true);
    expect(readyInTime(rest(6, 6, 6, 14), even(1))).toBe(false);
    expect(readyInTime(rest(Infinity, Infinity), even(100))).toBe(true);
  });
  it('a slow layer among quick ones does not hold up a long song; layers that are all too slow do', () => {
    // Four layers a second, each second a section: the first sixteen are there, 224 are left.
    const long = rest(...Array.from({ length: 224 }, (_, i) => 3 + Math.floor(i / 4)));
    expect(readyInTime(long, { slowest: 0.18, usual: 0.13 })).toBe(true);
    expect(readyInTime(long, { slowest: 0.18, usual: 0.17 })).toBe(false);
    expect(readyInTime(long, { slowest: 1, usual: 0.13 })).toBe(false);
  });
  it('knows nothing before a first layer was made, and goes by the last eight', () => {
    expect(readyInTime(rest(6), layerPace())).toBe(false);
    expect(readyInTime([], layerPace())).toBe(true);
    noteLayerSeconds(5);
    for (let i = 0; i < 7; i++) noteLayerSeconds(0.1);
    expect(layerPace()).toEqual({ slowest: 5, usual: expect.closeTo(5.7 / 8) });
    noteLayerSeconds(0.1);
    expect(layerPace()).toEqual({ slowest: 0.1, usual: expect.closeTo(0.1) });
  });
  it('a Play that has begun, or was given up, waits no more', async () => {
    await whilePlayWaits(3, async () => { expect(waitingPlay()).toEqual({ from: 3 }); });
    await expect(whilePlayWaits(4, () => Promise.reject(Error('stopped')))).rejects.toThrow('stopped');
    expect(waitingPlay()).toBeNull();
  });
});
