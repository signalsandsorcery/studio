/**
 * A fade or a crossfade lasts as long as its scene. The engine keeps a track's level curve in seconds, so a change of
 * tempo, of a scene's length or of its meter would leave the curve at its old length: over too early in a longer scene,
 * and cut off before the end in a shorter one, with the leaving part still sounding. The curves that end with their
 * scene are therefore sent again, at its new length, in the same step as the change: one Undo takes back both.
 *
 * Left as they are: a curve that ends elsewhere (it is not a fade over the scene), and one that Animate derived (its own
 * refresh follows the tempo).
 */
import { coreScenes, type CoreMeter, type CoreProjectModel } from './core-document';
import type { CoreIntent } from './core-intents';
import { CORE_LANE_DERIVED_META_KEY } from './core-meta';

/** The curve's times are rounded to a millisecond. */
const SAME_END_S = 0.002;

const seconds = (bars: number, meter: CoreMeter, bpm: number): number => (bars * meter.num * 4 * 60) / (meter.den * bpm);

/** The changes of level curves that belong to these changes of the document; none for any other change. */
export function fadesThatFollow(project: CoreProjectModel, intents: readonly CoreIntent[]): CoreIntent[] {
  let bpm = project.tempo;
  const lengths = new Map<unknown, number>();
  const meters = new Map<unknown, CoreMeter>();
  for (const { command, params } of intents) {
    if (command === 'project.setTempo') bpm = Number(params.bpm);
    else if (command === 'scene.setLength') lengths.set(params.sceneId, Number(params.bars));
    else if (command === 'scene.setMeter') meters.set(params.sceneId, { num: Number(params.num), den: Number(params.den) });
  }
  if (bpm === project.tempo && lengths.size === 0 && meters.size === 0) return [];
  const curved = new Set(intents.filter((i) => i.command === 'mix.setVolumeAutomation').map((i) => i.params.strip));
  return coreScenes(project).flatMap(({ scene }) => {
    const was = seconds(scene.lengthBars, scene.meter, project.tempo);
    const now = seconds(lengths.get(scene.id) ?? scene.lengthBars, meters.get(scene.id) ?? scene.meter, bpm);
    if (!(now > 0) || !Number.isFinite(now) || now === was) return [];
    return scene.tracks.flatMap((track): CoreIntent[] => {
      const curve = track.volumeAutomation ?? [];
      const end = curve.at(-1)?.time ?? 0;
      if (curve.length < 2 || Math.abs(end - was) > SAME_END_S || track.meta[CORE_LANE_DERIVED_META_KEY] === true || curved.has(track.id)) return [];
      const points = curve.map(({ time, db }) => ({ time: Math.round((time / end) * now * 1000) / 1000, db }));
      return [{ command: 'mix.setVolumeAutomation', params: { strip: track.id, points } }];
    });
  });
}
