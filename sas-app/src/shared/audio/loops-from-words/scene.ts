/** What the panel and the actions of an agent both read of a scene, so that they ask for the same and refuse the same. */
import type { MusicalContext, PluginHost } from '../../types/plugin-sdk.types';
import { musicOf, type LoopBatch } from './maker';
import { mostBars, partsAround, planLoops, type LoopWish, type PartAround } from './wish';

export interface SceneMusic { context: MusicalContext; around: PartAround[] }
export const TOO_LONG = 'This scene is too long for a loop, even in parts.';

export async function readSceneMusic(host: Pick<PluginHost, 'getMusicalContext' | 'getGenerationContext' | 'getPluginSampleTracks'>): Promise<SceneMusic> {
  const [context, around, placed] = await Promise.all([host.getMusicalContext(), host.getGenerationContext(), host.getPluginSampleTracks()]);
  // The scene's parts are told by their notes. A loop has none: it is told by the words it was made from, its name.
  const loops = placed.map(({ track }): PartAround => ({ role: track.name.replace(/ \d+$/, ''), notes: null }));
  return { context, around: [...partsAround(around.concurrentTracks), ...loops] };
}

/** The scene's length, and what goes into it a whole number of times. */
export function loopLengths(sceneBars: number, bpm: number, meter: string): number[] {
  const most = mostBars(bpm, meter);
  return [1, 2, 4, 8, 16].map((times) => sceneBars / times).filter((bars) => Number.isInteger(bars) && bars <= most);
}

export const wishFor = ({ context, around }: SceneMusic, own: Pick<LoopWish, 'words' | 'bars' | 'drums' | 'voice'>): LoopWish => ({
  ...own, bpm: context.bpm, meter: context.timeSignature, key: context.key, mode: context.mode,
  chords: context.chordProgression, genre: context.genre, around,
});

/** Why the loops of a request do not fit the scene as it is now, or null. */
export function outdated(batch: LoopBatch, music: SceneMusic): string | null {
  const now = planLoops(wishFor(music, { words: batch.words, bars: batch.bars, drums: false, voice: false }));
  if (now.ok && musicOf(now.plan) === batch.music && Number.isInteger(music.context.bars / batch.bars)) return null;
  return 'The scene has another tempo, length or other chords now, so these do not fit it.';
}

/** What the track of a loop is called. */
export const trackName = (batch: LoopBatch, index: number): string => `${batch.words.slice(0, 40)} ${index + 1}`;
