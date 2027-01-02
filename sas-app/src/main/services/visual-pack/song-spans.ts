/**
 * Where the scenes of a published song lie in a film that was cut to the whole song.
 *
 * A song is published in one of two shapes: its sections one after the other as they are arranged, or each scene
 * once (when the arrangement repeats scenes or shapes them). In both, a published scene's stretch of film is the one
 * under the first section of the arrangement that plays it.
 */
import type { FilmSpan } from '../../../shared/sasplay/song-visuals';
import type { StempackTimelineInput } from '../arranger/stempack-export';
import { writtenSceneIds } from './export-visuals';

type Section = StempackTimelineInput['sections'][number];

const beats = (section: Section): number => section.lengthBars * ((section.meter.num * 4) / section.meter.den);

/**
 * @param arranged the arrangement as it plays from start to end (the film's own order)
 * @param published the timeline the song is written from; the same object when the song is published as arranged
 */
export function filmSpans(arranged: StempackTimelineInput, published: StempackTimelineInput): FilmSpan[] {
  const msOf = (qn: number) => Math.round((qn * 60_000) / arranged.bpm);
  // where each section of the arrangement starts and ends, from whole beats so that nothing drifts
  let at = 0;
  const placed = arranged.sections
    .filter((section) => section.lengthBars > 0)
    .map((section, index) => {
      const start = at;
      const pickup = index === 0 ? Math.max(0, Math.floor(arranged.pickupBars)) * ((section.meter.num * 4) / section.meter.den) : 0;
      at += beats(section) + pickup;
      return { section, startMs: msOf(start), endMs: msOf(at) };
    });
  const pieces = published.sections.filter((section) => section.lengthBars > 0);
  const ids = writtenSceneIds(pieces.length);
  const spans: FilmSpan[] = [];
  pieces.forEach((piece, index) => {
    const under = placed.find(({ section }) => section.instanceId === piece.instanceId) ?? placed.find(({ section }) => piece.sceneId !== undefined && section.sceneId === piece.sceneId);
    if (!under || under.endMs <= under.startMs) return; // a scene the arrangement never plays has no film under it
    spans.push({ sceneId: ids[index], startMs: under.startMs, lengthMs: under.endMs - under.startMs, madeFor: piece.instanceId });
  });
  return spans;
}
