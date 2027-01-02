import type { StempackTimelineInput } from '../../arranger/stempack-export';
import { filmSpans, restingLayers, type ArrangedLayers } from '../song-spans';

const section = (instanceId: string, sceneId: string, lengthBars = 16) => ({ instanceId, label: sceneId, lengthBars, meter: { num: 4, den: 4 }, sceneId });
// 89 beats a minute, sixteen bars of four: 43.146 s a section
const arranged: StempackTimelineInput = {
  bpm: 89, pickupBars: 0,
  sections: [section('i1', 'ea'), section('i2', 'ea'), section('i3', 'cm'), section('i4', 'bars'), section('i5', 'ea')],
};

describe('where the scenes of a published song lie in its film', () => {
  it('published as arranged: every section is a scene, one after the other', () => {
    const spans = filmSpans(arranged, arranged);
    expect(spans.map(({ sceneId, startMs, madeFor }) => [sceneId, startMs, madeFor])).toEqual([
      ['scene-1', 0, 'i1'], ['scene-2', 43146, 'i2'], ['scene-3', 86292, 'i3'], ['scene-4', 129438, 'i4'], ['scene-5', 172584, 'i5'],
    ]);
    expect(spans.every(({ lengthMs }) => lengthMs === 43146 || lengthMs === 43147)).toBe(true);
    expect(spans[4].startMs + spans[4].lengthMs).toBe(215730); // the song's end to the millisecond: nothing drifts
  });

  it('published once a scene: a scene\'s film is the one under the first section that plays it', () => {
    const published: StempackTimelineInput = { bpm: 89, pickupBars: 0, sections: [section('canonical-ea', 'ea'), section('canonical-cm', 'cm', 8), section('canonical-bars', 'bars')] };
    expect(filmSpans(arranged, published)).toEqual([
      { sceneId: 'scene-1', startMs: 0, lengthMs: 43146, madeFor: 'canonical-ea' },
      { sceneId: 'scene-2', startMs: 86292, lengthMs: 43146, madeFor: 'canonical-cm' }, // the film's stretch, not the scene's own length
      { sceneId: 'scene-3', startMs: 129438, lengthMs: 43146, madeFor: 'canonical-bars' },
    ]);
  });

  it('published once a scene: the place where the scene is whole and the fewest layers rest, not the short way in', () => {
    // 120 beats a minute: a bar is two seconds. A four-bar way in, the verse, the whole chorus, the verse whole with a layer resting, then whole and full.
    const song: StempackTimelineInput = {
      bpm: 120, pickupBars: 0,
      sections: [section('in', 'verse', 4), section('chorus-half', 'chorus', 4), section('chorus-rest', 'chorus', 4), section('thin', 'verse', 8), section('full', 'verse', 8), section('late', 'verse', 8)],
    };
    const published: StempackTimelineInput = { bpm: 120, pickupBars: 0, sections: [section('canonical-verse', 'verse', 8), section('canonical-chorus', 'chorus', 8)] };
    const layers: ArrangedLayers = {
      instances: { in: { variantId: 'v-in' }, thin: { variantId: 'v-thin' }, full: { variantId: 'v-full' }, late: { variantId: 'v-full' }, 'chorus-half': { variantId: 'v-c' }, 'chorus-rest': { variantId: 'v-c' } },
      variants: {
        'v-in': { newLayers: 'on', layers: {} },
        'v-thin': { newLayers: 'on', layers: { bass: { play: 'off' }, pad: { play: { mask: '00001111' } }, lead: {} } },
        'v-full': { newLayers: 'on', layers: { lead: { play: 'on' } } },
        'v-c': { newLayers: 'on' },
      },
    };
    expect(restingLayers(layers)('thin')).toBe(2);
    expect(restingLayers(layers)('full')).toBe(0);
    expect(restingLayers({ ...layers, variants: { ...layers.variants, 'v-full': { newLayers: 'off', layers: {} } } })('full')).toBe(1000);
    expect([restingLayers(layers)('nobody'), restingLayers(null)('thin')]).toEqual([0, 0]);
    expect(filmSpans(song, published, restingLayers(layers))).toEqual([
      // the first whole verse where nothing rests: the fifth section, not the way in, the thin one or the later full one
      { sceneId: 'scene-1', startMs: 40_000, lengthMs: 16_000, madeFor: 'canonical-verse' },
      // two sections of one scene that follow each other are one stretch of it
      { sceneId: 'scene-2', startMs: 8000, lengthMs: 16_000, madeFor: 'canonical-chorus' },
    ]);
    // nothing known of the layers: the first whole one
    expect(filmSpans(song, published)[0]).toMatchObject({ startMs: 24_000, lengthMs: 16_000 });
    // no whole one anywhere: the longest, and of equal ones the first
    const short: StempackTimelineInput = { bpm: 120, pickupBars: 0, sections: [section('a', 'verse', 2), section('b', 'chorus', 4), section('c', 'verse', 6), section('d', 'chorus', 4), section('e', 'verse', 6)] };
    expect(filmSpans(short, published).map(({ startMs, lengthMs }) => [startMs, lengthMs])).toEqual([[12_000, 12_000], [4000, 8000]]);
    // a layer that fades in or out does not sound in full either: as a whole, or at one of its clips; no fade of 0 counts
    const faded = (lanes: NonNullable<ArrangedLayers['variants'][string]>['layers']) => restingLayers({ instances: { x: { variantId: 'v' } }, variants: { v: { newLayers: 'on', layers: lanes } } })('x');
    expect(faded({ a: { fadeInBeats: 16 }, b: { fadeOutBeats: 4 }, c: { clips: [{ fadeOutBeats: 2 }] }, d: { fadeInBeats: 0, fadeOutBeats: null, clips: [{ fadeInBeats: 0 }] }, e: { play: 'off', fadeInBeats: 8 } })).toBe(4);
    // sixteen bars that rise from nothing, then the same sixteen in full: the film lies under the full ones
    const rising: StempackTimelineInput = { bpm: 120, pickupBars: 0, sections: [section('rise', 'verse', 8), section('whole', 'verse', 8), section('c', 'chorus', 8)] };
    const risingLayers: ArrangedLayers = { instances: { rise: { variantId: 'v-rise' }, whole: { variantId: 'v-whole' } }, variants: { 'v-rise': { newLayers: 'on', layers: { pad: { fadeInBeats: 32 } } }, 'v-whole': { newLayers: 'on', layers: {} } } };
    expect(filmSpans(rising, published, restingLayers(risingLayers))[0]).toMatchObject({ startMs: 16_000, lengthMs: 16_000 });
    expect(filmSpans(rising, published)[0]).toMatchObject({ startMs: 0, lengthMs: 16_000 });
    // as arranged, a section is its own place whatever rests in it
    expect(filmSpans(song, song, restingLayers(layers)).map(({ startMs }) => startMs)).toEqual([0, 8000, 16_000, 24_000, 40_000, 56_000]);
  });

  it('sections without bars are no scenes, a pickup belongs to the first section, and a scene never played has no film', () => {
    const withEmpty: StempackTimelineInput = { bpm: 120, pickupBars: 1, sections: [section('a', 'x', 0), section('b', 'y', 2), section('c', 'z', 2)] };
    expect(filmSpans(withEmpty, withEmpty)).toEqual([
      { sceneId: 'scene-1', startMs: 0, lengthMs: 6000, madeFor: 'b' },
      { sceneId: 'scene-2', startMs: 6000, lengthMs: 4000, madeFor: 'c' },
    ]);
    const other: StempackTimelineInput = { bpm: 120, pickupBars: 0, sections: [section('canonical-q', 'never-played'), section('canonical-y', 'y')] };
    expect(filmSpans(withEmpty, other).map(({ sceneId }) => sceneId)).toEqual(['scene-2']);
  });
});
