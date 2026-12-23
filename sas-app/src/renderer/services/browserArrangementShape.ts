// What each panel's ducking and Motion follow when the song plays: the kicks where the arrangement puts them, and the
// sections where Motion starts over. The rules are the Core's (sas-engine-core crates/compile, plan/furniture.rs).
import type { ArrangementGeometry, EnvelopePoint, GeometryRun, LoweredArrangement } from '@signalsandsorcery/arranger-contract';
import { deriveGhostOnsets, finalizeOnsets, type KickOnsetResult, type RawOnset } from '../../shared/audio/kick-onsets';
import type { BrowserPanelBus } from '../../shared/sasplay/panel-bus';
import { duckLengthQn, sceneKicks, type BusShape, type KickTrack } from './browserBusShape';

type Lane = NonNullable<BusShape['lane']>;

/** A track as the song plays it. `barQn`, `sceneQn` and `lane`, its volume curve if it has one, are its home scene's. */
export interface SongLayer { trackId: string; sceneId: string; kick: KickTrack; barQn: number; sceneQn: number; runs: readonly GeometryRun[]; lane: Lane }

/** At or below this gain a fade has made a kick inaudible. */
const FADED = 0.01;

function envelopeGain(points: readonly EnvelopePoint[] | undefined, beat: number): number {
  if (!points?.length) return 1;
  const next = points.findIndex((point) => beat <= point.beat);
  if (next === 0) return points[0].gain;
  if (next < 0) return points[points.length - 1].gain;
  const from = points[next - 1];
  const to = points[next];
  return to.beat === from.beat ? to.gain : from.gain + ((to.gain - from.gain) * (beat - from.beat)) / (to.beat - from.beat);
}

/** Every kick a panel hears in the song. A layer the Arranger silences, or a fade has closed, ducks nothing. */
export function songKicks(layers: readonly SongLayer[], exceptPlugin: string, silent: ReadonlySet<string>): KickOnsetResult {
  const hits: RawOnset[] = [];
  let count = 0;
  for (const { trackId, kick, sceneQn, runs } of layers) {
    if (silent.has(trackId)) continue;
    const once = sceneKicks([kick], exceptPlugin, sceneQn, false);
    if (once.onsetsQn.length === 0) continue;
    count += 1;
    for (const run of runs) {
      if (run.kind !== 'lane') continue;
      for (const { startBeat, lengthBeats, sourceOffsetBeats } of run.passes) {
        once.onsetsQn.forEach((place, i) => {
          if (place < sourceOffsetBeats - 1e-9 || place >= sourceOffsetBeats + lengthBeats - 1e-9) return;
          const qn = startBeat + place - sourceOffsetBeats;
          if (envelopeGain(run.envelope, qn) > FADED) hits.push({ qn, velocity: once.onsetVels[i] });
        });
      }
    }
  }
  return finalizeOnsets(hits, count);
}

/** Where a panel's Motion starts over: at each section of its scene, and where its layers join another scene's section. */
export function motionAnchors(sceneId: string, layers: readonly SongLayer[], lowered: LoweredArrangement): number[] {
  const hosts = new Map<string, string>(lowered.markers.map((marker) => [marker.blockId, marker.sceneId]));
  if (lowered.pickup) hosts.set(lowered.pickup.block.block_id, lowered.pickup.block.scene_id);
  const anchors = new Set(lowered.markers.filter((marker) => !marker.missing && marker.sceneId === sceneId).map((marker) => marker.startBeat));
  for (const { runs } of layers) {
    for (const run of runs) {
      if (run.kind === 'lane' && !run.continues && hosts.get(run.blockId) !== sceneId) anchors.add(run.startBeat);
    }
  }
  return anchors.size > 0 ? [...anchors].sort((a, b) => a - b) : [0];
}

/** The ducking and Motion of one scene's panels over the whole song. */
export function songShapes(
  sceneId: string, buses: ReadonlyMap<string, BrowserPanelBus>, layers: readonly SongLayer[],
  lowered: LoweredArrangement, geometry: ArrangementGeometry, silent: ReadonlySet<string>,
): Map<string, BusShape> {
  const shapes = new Map<string, BusShape>();
  for (const [pluginId, { duck, motion }] of buses) {
    const own = layers.filter((layer) => layer.sceneId === sceneId && (layer.kick.pluginId ?? '') === pluginId);
    if (own.length === 0 || (!duck && !motion)) continue;
    const [{ barQn }] = own;
    const heard = duck?.source === 'kicks' ? songKicks(layers, pluginId, silent) : null;
    shapes.set(pluginId, {
      duck: duck ? {
        amount: duck.amount, presetId: duck.presetId, lengthQn: duckLengthQn(duck, barQn),
        onsets: heard?.onsetsQn ?? deriveGhostOnsets(geometry.totalBeats, duck.source === 'eighths' ? 0.5 : 1),
        velocities: heard?.onsetVels ?? [],
      } : null,
      motion: motion ? { ...motion, barQn, anchors: motionAnchors(sceneId, own, lowered) } : null,
      // A song never comes round, so nothing wraps.
      loopQn: 0,
    });
  }
  return shapes;
}

/** The fader's place at `seconds` into the scene. */
function placeAt(lane: Lane, seconds: number): number {
  const next = lane.findIndex((point) => point.time > seconds);
  if (next <= 0) return lane[next < 0 ? lane.length - 1 : 0].place;
  const [from, to] = [lane[next - 1], lane[next]];
  return from.place + ((to.place - from.place) * (seconds - from.time)) / (to.time - from.time);
}

/** The tracks' volume curves laid along the song: each pass plays the part of the curve that belongs to its bars. */
export function songLanes(layers: readonly SongLayer[], bpm: number): Map<string, BusShape> {
  const seconds = (beats: number): number => (beats * 60) / bpm;
  const lanes = new Map<string, BusShape>();
  for (const { trackId, lane, runs } of layers) {
    if (lane.length === 0) continue;
    const passes = runs.flatMap((run) => run.passes).sort((a, b) => a.startBeat - b.startBeat);
    const along = passes.flatMap(({ startBeat, lengthBeats, sourceOffsetBeats }): Lane => {
      const from = seconds(sourceOffsetBeats);
      const to = seconds(sourceOffsetBeats + lengthBeats);
      const shift = seconds(startBeat) - from;
      return [
        { time: from + shift, place: placeAt(lane, from) },
        ...lane.filter(({ time }) => time > from && time < to).map(({ time, place }) => ({ time: time + shift, place })),
        { time: to + shift, place: placeAt(lane, to) },
      ];
    });
    if (along.length > 0) lanes.set(trackId, { duck: null, motion: null, lane: along, loopQn: 0 });
  }
  return lanes;
}
