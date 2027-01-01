/**
 * In a long song most layers are heard long after Play. This says in which order they are heard, and whether those that
 * have no file yet will have it in time: then Play begins, and the rest is rendered while the song goes on.
 */
import { qnPerBar } from '@signalsandsorcery/arranger-contract';
import type { ArrangementSummaryView } from './arranger/arrangement-editing';

export interface AheadLayer { sceneId: string; trackId: string }
export interface Song {
  sections: Pick<ArrangementSummaryView, 'instances' | 'variants'>;
  bpm: number;
  /** The ruler's loop, in seconds, or null. */
  loop: { start: number; end: number } | null;
}
export interface Due<L extends AheadLayer> { layer: L; /** Seconds from the playhead until it can be heard; Infinity: not on the way ahead. */ due: number }

/** `layers` in the order in which a song that plays from `from` seconds gets to them. */
export function inOrderHeard<L extends AheadLayer>(layers: readonly L[], { sections, bpm, loop }: Song, from: number): Due<L>[] {
  const layersOf = new Map(sections.variants.map((variant) => [variant.variantId, variant.layers]));
  const looping = loop !== null && from < loop.end ? loop : null;
  const due = new Map<string, number>();
  for (const { variantId, startQn, lengthBars, meter } of sections.instances) {
    const bar = (qnPerBar(meter) * 60) / bpm;
    const begins = (startQn * 60) / bpm;
    const ends = Math.min(begins + lengthBars * bar, looping?.end ?? Infinity);
    // A layer may enter a little before its section.
    const start = begins - bar;
    let wait = Infinity;
    if (ends > from && start < (looping?.end ?? Infinity)) wait = Math.max(0, start - from);
    else if (looping && ends > looping.start && start < looping.end) wait = looping.end - from + Math.max(0, start - looping.start);
    for (const { trackId } of layersOf.get(variantId) ?? []) due.set(trackId, Math.min(wait, due.get(trackId) ?? Infinity));
  }
  return layers.map((layer) => ({ layer, due: due.get(layer.trackId) ?? Infinity })).sort((a, b) => (a.due === b.due ? 0 : a.due - b.due));
}

/** How long the last layers took: the slowest of them, and all of them on average. */
export interface Pace { slowest: number; usual: number }

/** For the new plan and its files; how much longer than the slowest of the last layers one may take, and than the usual one all of them. */
const [LEAD_SECONDS, SLOWER, SLOWER_ON_AVERAGE] = [1.5, 2, 1.5];

/**
 * Whether each of these, rendered one after the other, is there before it is heard. A single slow layer is made up for by
 * the others, so it counts once: counted for each of hundreds of layers, it kept a long song waiting for seconds.
 */
export function readyInTime(ordered: readonly Due<AheadLayer>[], pace: Pace | null): boolean {
  if (pace === null) return ordered.length === 0;
  return ordered.every(({ due }, i) => LEAD_SECONDS + pace.slowest * SLOWER + i * pace.usual * SLOWER_ON_AVERAGE <= due);
}

let lately: number[] = [];

/** A layer took so long. */
export function noteLayerSeconds(seconds: number): void {
  lately = [...lately.slice(-7), seconds];
}

/** The pace of the last eight layers; null before the first. */
export const layerPace = (): Pace | null => (lately.length > 0
  ? { slowest: Math.max(...lately), usual: lately.reduce((sum, one) => sum + one, 0) / lately.length }
  : null);

/** Where the Play that waits for its layers begins; null: none waits. */
let waiting: { from: number } | null = null;
export const waitingPlay = (): { from: number } | null => waiting;

/** Runs what a Play waits for. A render of the whole song that is under way ends early for it, as soon as the rest will be in time. */
export async function whilePlayWaits<T>(from: number, wait: () => Promise<T>): Promise<T> {
  const own = (waiting = { from });
  try {
    return await wait();
  } finally {
    if (waiting === own) waiting = null;
  }
}

export function _resetAheadForTests(): void {
  lately = [];
  waiting = null;
}
