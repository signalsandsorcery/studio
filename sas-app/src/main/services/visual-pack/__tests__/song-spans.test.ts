import type { StempackTimelineInput } from '../../arranger/stempack-export';
import { filmSpans } from '../song-spans';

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
