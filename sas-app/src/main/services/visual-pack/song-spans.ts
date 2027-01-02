/**
 * Where the scenes of a published song lie in a film that was cut to the whole song.
 *
 * A song is published in one of two shapes: its sections one after the other as they are arranged, or each scene
 * once (when the arrangement repeats scenes or shapes them). As arranged, a scene's stretch of film is the one under
 * its own section. Once a scene, it is under the first place of the arrangement where the scene is whole and the
 * fewest of its layers rest or fade: the first section that plays a scene is often a way in, short, half silent or
 * rising from nothing.
 */
import type { FilmSpan } from '../../../shared/sasplay/song-visuals';
import type { StempackTimelineInput } from '../arranger/stempack-export';
import { writtenSceneIds } from './export-visuals';

type Section = StempackTimelineInput['sections'][number];

const beats = (section: Section): number => section.lengthBars * ((section.meter.num * 4) / section.meter.den);

/** The part of an arrangement that says which layers rest in a section. */
export interface ArrangedLayers {
  instances: Readonly<Record<string, { variantId: string } | undefined>>;
  variants: Readonly<Record<string, { newLayers?: 'on' | 'off'; layers?: Readonly<Record<string, ArrangedLane | undefined>> } | undefined>>;
}
interface Fades { fadeInBeats?: number | null; fadeOutBeats?: number | null }
interface ArrangedLane extends Fades { play?: unknown; clips?: readonly Fades[] }

const fades = (one: Fades | undefined): boolean => Number(one?.fadeInBeats) > 0 || Number(one?.fadeOutBeats) > 0;

/**
 * How many layers do not sound in full in each section of an arrangement: those that rest, all or in part, and those
 * that fade in or out, as a whole or at one of their clips. A section where new layers are off, so that most of the
 * scene is silent, counts as a thousand. A section it does not know has none.
 */
export function restingLayers(doc: ArrangedLayers | null | undefined): (instanceId: string) => number {
  return (instanceId) => {
    const variant = doc?.variants?.[doc.instances?.[instanceId]?.variantId ?? ''];
    if (!variant) return 0;
    const held = (lane: ArrangedLane | undefined): boolean => (lane?.play ?? 'on') !== 'on' || fades(lane) || (Array.isArray(lane?.clips) && lane.clips.some(fades));
    return Object.values(variant.layers ?? {}).filter(held).length + (variant.newLayers === 'off' ? 1000 : 0);
  };
}

/**
 * @param arranged the arrangement as it plays from start to end (the film's own order)
 * @param published the timeline the song is written from; the same object when the song is published as arranged
 * @param resting how many layers rest or fade in a section of the arrangement (see `restingLayers`); none when not given
 */
export function filmSpans(arranged: StempackTimelineInput, published: StempackTimelineInput, resting: (instanceId: string) => number = () => 0): FilmSpan[] {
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
  /**
   * Where a scene that is published once lies: every section that plays it begins a place, which runs on through
   * the sections of the same scene that follow until the scene's own bars are full. The place with the most of
   * those bars wins, then the one where the fewest layers rest or fade, then the earliest.
   */
  const bestPlace = (piece: Section): { startMs: number; endMs: number } | undefined => {
    if (piece.sceneId === undefined) return undefined;
    let best: { startMs: number; endMs: number; whole: number; rest: number } | undefined;
    placed.forEach(({ section, startMs }, first) => {
      if (section.sceneId !== piece.sceneId) return;
      let [bars, rest, endMs] = [0, 0, startMs];
      for (let next = first; next < placed.length && bars < piece.lengthBars && placed[next].section.sceneId === piece.sceneId; next += 1) {
        bars += placed[next].section.lengthBars;
        rest = Math.max(rest, resting(placed[next].section.instanceId));
        endMs = placed[next].endMs;
      }
      const whole = Math.min(piece.lengthBars, bars);
      if (!best || whole > best.whole || (whole === best.whole && rest < best.rest)) best = { startMs, endMs, whole, rest };
    });
    return best;
  };
  const pieces = published.sections.filter((section) => section.lengthBars > 0);
  const ids = writtenSceneIds(pieces.length);
  const spans: FilmSpan[] = [];
  pieces.forEach((piece, index) => {
    const under = placed.find(({ section }) => section.instanceId === piece.instanceId) ?? bestPlace(piece);
    if (!under || under.endMs <= under.startMs) return; // a scene the arrangement never plays has no film under it
    spans.push({ sceneId: ids[index], startMs: under.startMs, lengthMs: under.endMs - under.startMs, madeFor: piece.instanceId });
  });
  return spans;
}
