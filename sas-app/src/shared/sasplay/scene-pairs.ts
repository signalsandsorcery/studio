/** Every way from one scene of the song to another, and which kinds of transition suit the two. */
import type { TransitionProposal } from '../types/song-transitions.types';
import { bridgeBars, type SongPlace, type TransitionType } from './song-bridge';
import { wayKey } from './player-song';

/** A scene as far as a transition into it or out of it is concerned. */
export interface TransitionScene {
  id: string;
  name: string;
  /** Its tracks. */
  layers: number;
  drums: boolean;
  /** "A minor" */
  key: string;
  /** One for each of its bars, as the project writes it. Empty: none. */
  chords: string[];
  /** All that its sound is made from. */
  content: string;
  /** What the service must not hear, because it refuses singing: is it all that the song plays of this scene? */
  singing?: 'some' | 'only';
  /** The other tracks that are sound files or recordings, by name: nobody has said what is in them. */
  files?: string[];
}

/** A section of the song, in frames at 48 kHz. */
export interface TransitionSection { sceneId: string; start: number; end: number; bar: number; meter: string }

export interface ScenePair { id: string; from: TransitionScene; to: TransitionScene; inSong: number; place: SongPlace & { meter: string }; blocked?: string; bars: number[] }

const drums = /drum|kick|snare|hi-?hat|clap|cymbal|perc|break-?beat/i;
/** Is one of these tracks a drum? By its panel, its role or its name. */
export const hasDrums = (tracks: ReadonlyArray<{ panelId?: string | null; role?: string | null; name?: string | null }>): boolean =>
  tracks.some(({ panelId, role, name }) => [panelId, role, name].some((word) => word && drums.test(word)));

type Named = { panelId?: string | null; role?: string | null; name?: string | null };
const VOICE_PANELS = ['@signalsandsorcery/text2voice-generator', '@signalsandsorcery/synthv-generator'];
/** Does this track sing? By its panel, its role, or the name that a split-off track gets. */
export const isSinging = ({ panelId, role, name }: Named): boolean =>
  VOICE_PANELS.includes(panelId ?? '') || /^(vocals?|vox|voices?)$/i.test(role ?? '') || /\(vocals\)$/i.test(name ?? '');

/** Whether the song's tracks of a scene sing, and which others are sound files. */
export function singingOf(tracks: readonly (Named & { file: boolean })[]): Pick<TransitionScene, 'singing' | 'files'> {
  const others = tracks.filter((track) => !isSinging(track));
  return {
    ...(others.length < tracks.length ? { singing: others.length ? 'some' as const : 'only' as const } : {}),
    files: others.flatMap(({ file, name }) => (file && name ? [name] : [])),
  };
}

/** Fuller by so many tracks. Drums that come or go weigh as much as two. */
const fullness = ({ layers, drums: beat }: TransitionScene): number => layers + (beat ? 2 : 0);

/** The kinds that suit the way from one scene to the next, the best one first. */
export function proposeTransitions(from: TransitionScene, to: TransitionScene, bars: readonly number[]): TransitionProposal[] {
  const step = fullness(to) - fullness(from);
  const sameKey = from.key.trim().toLowerCase() === to.key.trim().toLowerCase();
  const found: [TransitionType, string][] = [
    [
      'inpaint',
      sameKey
        ? `Lyria 4 inpaints an organic bridge in ${from.key} from ${from.name} into ${to.name}.`
        : `Lyria 4 inpaints a harmonic bridge from ${from.name} (${from.key}) into ${to.name} (${to.key}).`,
    ],
  ];
  if (step > 0) found.push(['riser', `${to.name} is fuller than ${from.name}: the tension rises into it.`]);
  if (step < 0 && from.drums) found.push(['breakdown', `${to.name} is emptier than ${from.name}: the drums drop out before it.`]);
  if (to.drums) found.push(['drum-fill', from.drums ? 'Both scenes have drums: a fill leads from one beat to the next.' : `The drums begin with ${to.name}: a fill brings them in.`]);
  found.push(['filter-sweep', step < 0 ? `${from.name} is swept away, and ${to.name} is left.` : 'A sweep joins any two scenes.']);
  if (step === 0 && !to.drums) found.push(['riser', 'Without drums, a rise marks where the next scene begins.']);
  return found.flatMap(([type, why]) => {
    const usable = bars.filter((count) => fits(type, count));
    return usable.length ? [{ type, why, bars: usable.includes(2) ? 2 : usable[0] }] : [];
  });
}

/** A breakdown needs a bar without the drums and one in which they come back. */
export const fits = (type: TransitionType, bars: number): boolean => type !== 'breakdown' || bars > 1;

/** Each way from a scene of the song to another one: n scenes have n times n - 1. */
export function scenePairs(sections: readonly TransitionSection[], scenes: readonly TransitionScene[], bpm: number): ScenePair[] {
  const used = scenes.filter(({ id }) => sections.some(({ sceneId }) => sceneId === id));
  return used.flatMap((from) => used.filter((to) => to !== from).map((to): ScenePair => {
    const goes = sections.flatMap(({ sceneId }, at) => (sceneId === from.id && sections[at + 1]?.sceneId === to.id ? [at] : []));
    // Where the song never goes this way: from the end of the last one to the start of the first.
    const [first, second] = goes.length ? [sections[goes[0]], sections[goes[0] + 1]]
      : [sections.filter(({ sceneId }) => sceneId === from.id).slice(-1)[0], sections.find(({ sceneId }) => sceneId === to.id)!];
    const bars = bridgeBars(first.bar);
    const blocked = !Number.isInteger(bpm) || bpm < 60 || bpm > 200 ? 'Transitions need a whole tempo from 60 to 200 BPM.'
      : first.meter !== second.meter ? 'The two scenes have different time signatures, so no transition can be made.'
        : first.end - first.start < first.bar - 1 || second.end - second.start < second.bar - 1 ? 'One of the two is shorter than a bar.'
          : bars.length ? undefined : 'The bars are too long here for a transition.';
    return {
      id: wayKey(from.id, to.id), from, to, inSong: goes.length, blocked, bars: blocked ? [] : bars,
      place: { start: first.start, at: first.end, next: second.start, end: second.end, bar: first.bar, meter: first.meter },
    };
  }));
}
