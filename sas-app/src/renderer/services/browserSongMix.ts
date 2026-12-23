/**
 * The song as the Arranger plays it, in nodes of any audio context: Play hears it, Export writes it to a file.
 *
 * Each layer goes through its own scene's mix, as in Compose: its effects, its volume curve and animations, its panel's
 * effects, ducking, Motion and level, and the scene's level. As on Desktop, a panel's Mute and Solo are Compose's alone; the
 * arrangement has its own on its rows.
 */
import { lowerLiteral, planGeometry, type GeometryRun, type SceneCatalog } from '@signalsandsorcery/arranger-contract';
import { toAnimations } from '../../shared/audio/animations';
import { lanePlaces, toVolumeLane } from '../../shared/sasplay/volume-lane';
import { dbToLinear } from '../../shared/utils/db-linear';
import { barsToQn } from '../../shared/utils/time-signature';
import { sliderToGain } from '../../shared/utils/volume-conversion';
import { trackAnimations } from './browserAnimations';
import { songShapes, songTrackShapes, type SongLayer } from './browserArrangementShape';
import { createCoreFader, disconnectCoreFader, setCoreFader, type CoreFader } from './browserCoreFader';
import { stemInputs } from './browserFreezeRender';
import { renderLayer, TrackNotMade } from './browserLayerSound';
import { clipLength } from './browserLoopWindow';
import { BrowserMixer } from './browserMixer';
import { toPanelFxChain } from './browserPanelFx';
import { getBrowserPluginStateStore, type BrowserPluginTrack } from './browserPluginState';
import type { BrowserProjectState } from './browserProjectPersistence';

interface Layer {
  track: BrowserPluginTrack;
  runs: GeometryRun[];
  buffer: AudioBuffer;
}

interface ActiveLayer {
  fader: CoreFader;
  volume: number;
  pan: number;
  tap: AnalyserNode;
  meterKey: string;
}

export interface PreparedSong {
  project: BrowserProjectState;
  bpm: number;
  sampleRate: number;
  /** The song's length. */
  frames: number;
  lowered: ReturnType<typeof lowerLiteral>;
  geometry: ReturnType<typeof planGeometry>;
  layers: Layer[];
  /** The tracks that could not be made, when the song may go on without them. */
  missing: TrackNotMade[];
}

/** Sound that is cut fades out first, as long as the Core's fade at 48 kHz: a step to silence is a click. */
export const CUT_SECONDS = 0.003;
export const fadeOut = (ctx: BaseAudioContext, { gain }: GainNode): void => {
  gain.setValueAtTime(1, ctx.currentTime);
  gain.linearRampToValueAtTime(0, ctx.currentTime + CUT_SECONDS);
};

/** Work out what plays when, and make every layer's sound. `done` hears how many of them are made. */
export async function prepareSong(
  project: BrowserProjectState, catalog: SceneCatalog, bpm: number, sampleRate: number, signal: AbortSignal,
  { withoutMissing = false, done }: { withoutMissing?: boolean; done?: (made: number, of: number) => void } = {},
): Promise<PreparedSong> {
  if (!project.arrangement) throw Error('Start an arrangement first.');
  const lowered = lowerLiteral(project.arrangement, catalog);
  const geometry = planGeometry(lowered, catalog, { bpm, sampleRate });
  const frames = geometry.totalFrames;
  if (!frames) throw Error('Add a section to play the arrangement.');
  if (geometry.renderedOnly.length) throw Error('This arrangement needs desktop treatment rendering.');
  const byId = new Map(getBrowserPluginStateStore().listAllTracks().map((track) => [track.id, track]));
  const layers: Layer[] = [];
  const missing: TrackNotMade[] = [];
  for (const [index, layer] of geometry.layers.entries()) {
    const track = layer.trackId && byId.get(layer.trackId);
    if (!track || track.sceneId !== layer.sceneId) throw Error('An arrangement track has changed.');
    try {
      const buffer = await renderLayer(track, project.scenes[track.sceneId], bpm, sampleRate);
      if (buffer) layers.push({ track, runs: layer.runs, buffer });
    } catch (error) {
      if (!withoutMissing || !(error instanceof TrackNotMade)) throw error;
      missing.push(error);
    }
    signal.throwIfAborted();
    done?.(index + 1, geometry.layers.length);
  }
  if (!layers.length) throw missing[0] ?? Error('Add notes to an arranged layer before playing.');
  return { project, bpm, sampleRate, frames, lowered, geometry, layers, missing };
}

// Schedule each span once using the contract's absolute frame positions. The
// browser loops a dry Grimoire render between those edges, even with a busy UI.
function scheduleRun(
  ctx: BaseAudioContext, buffer: AudioBuffer, row: AudioNode, run: GeometryRun,
  originFrame: number, fromFrame: number, sources: AudioBufferSourceNode[],
): void {
  const { startFrame, endFrame, sourceOffsetFrames, loopFrames } = run;
  if (startFrame === undefined || endFrame === undefined || sourceOffsetFrames === undefined ||
      !loopFrames || buffer.length !== loopFrames) throw Error('Invalid arrangement stem timing.');
  const begin = Math.max(startFrame, fromFrame);
  if (begin >= endFrame) return;
  const time = (frame: number): number => (originFrame + frame) / ctx.sampleRate;
  const source = ctx.createBufferSource();
  const amp = ctx.createGain();
  source.buffer = buffer;
  source.loop = true;
  const gain = dbToLinear(run.gainDb) * (run.crescendo ?? 1);
  amp.gain.value = gain;
  // Retain the interpolated gain when seeking into an in-progress fade.
  let previous: { frame: number; gain: number } | undefined;
  for (const point of run.envelope ?? []) {
    const frame = point.frame;
    if (frame === undefined) continue;
    if (frame > begin && previous && previous.frame <= begin) {
      const ratio = (begin - previous.frame) / (frame - previous.frame);
      amp.gain.setValueAtTime(gain * (previous.gain + ratio * (point.gain - previous.gain)), time(begin));
    }
    if (frame > begin) amp.gain.linearRampToValueAtTime(gain * point.gain, time(frame));
    else amp.gain.value = gain * point.gain;
    previous = { frame, gain: point.gain };
  }
  source.connect(amp).connect(row);
  const offset = (sourceOffsetFrames + begin - startFrame) % loopFrames;
  source.start(time(begin), offset / ctx.sampleRate);
  sources.push(source);
  source.stop(time(endFrame));
}

export function tap(ctx: BaseAudioContext): AnalyserNode {
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  return analyser;
}

export interface SongMix {
  rows: ReadonlyMap<string, ActiveLayer>;
  mixers: ReadonlyMap<string, BrowserMixer>;
  /** How long the effects hold the sound back, in seconds. */
  latency: number;
  mix(silent: ReadonlySet<string>): void;
  /** False when the ducking and curves could not be loaded. */
  ready(): Promise<boolean>;
  /** Start every span: frame 0 of the song is `origin` on the context's clock, and nothing before `from` is played. */
  start(origin: number, from: number): void;
  /** End the notes now, without a click. What the effects still hold rings on. */
  endNotes(): void;
  close(): void;
}

/**
 * The prepared song in the nodes of `ctx`, into `out`. `origin`, when it is known already, is told to the curves before
 * they are made: a file is written faster than a message arrives.
 */
export function mixSong(ctx: BaseAudioContext, out: AudioNode, song: PreparedSong, origin?: number): SongMix {
  const { project, bpm, lowered, geometry, layers } = song;
  const rows = new Map<string, ActiveLayer>();
  const mixers = new Map<string, BrowserMixer>();
  const sources: AudioBufferSourceNode[] = [];
  /** One for each layer, before its effects. */
  const gates: GainNode[] = [];
  const endNotes = (): void => {
    for (const gate of gates) fadeOut(ctx, gate);
    for (const source of sources) source.stop(ctx.currentTime + CUT_SECONDS);
    sources.length = gates.length = 0;
  };
  const close = (): void => {
    for (const { fader } of rows.values()) disconnectCoreFader(fader);
    for (const mixer of mixers.values()) mixer.dispose();
    rows.clear();
  };
  const partOf = (track: BrowserPluginTrack, barQn: number): { notes: NonNullable<ReturnType<typeof stemInputs>['midiNotes']>; loopQn: number } => {
    const { midiNotes: notes = [], loopBeats } = stemInputs(track);
    return { notes, loopQn: clipLength(notes, loopBeats, barQn) };
  };
  const parts = layers.map(({ track, runs }): SongLayer => {
    const { timeSignature, bars } = project.scenes[track.sceneId];
    const barQn = barsToQn(1, timeSignature);
    return {
      trackId: track.id, sceneId: track.sceneId, runs, barQn, sceneQn: barsToQn(bars ?? 4, timeSignature),
      lane: lanePlaces(toVolumeLane(track.meta?.volumeLane)),
      kick: { pluginId: track.pluginId, role: track.role, ...partOf(track, barQn) },
    };
  });
  const clock = (frame: number): void => {
    for (const mixer of mixers.values()) mixer.setClock({ parts: [{ frame, qn: 0, bpm }], window: null });
  };
  const mix = (silent: ReadonlySet<string>): void => {
    for (const [id, row] of rows) setCoreFader(ctx, row.fader, row.volume, row.pan, !silent.has(id), true);
    for (const [sceneId, mixer] of mixers) mixer.setShapes(songShapes(sceneId, mixer.busStates(), parts, lowered, geometry, silent));
  };
  const wire = (): void => {
    for (const { track } of layers) {
      const fader = createCoreFader(ctx);
      const meter = tap(ctx);
      const mixer = mixers.get(track.sceneId);
      const insert = mixer?.trackInsert(track.id, 'live');
      const input = mixer?.trackInput(track.id, track.pluginId);
      if (!insert || !input) throw Error('Master output unavailable.');
      insert.routeTo(fader.input);
      fader.output.connect(meter).connect(input);
      rows.set(track.id, { fader, volume: sliderToGain(track.volume), pan: track.pan, tap: meter, meterKey: `${track.sceneId}|${track.id}` });
      const gate = ctx.createGain();
      gate.connect(insert.input);
      gates.push(gate);
    }
    // A compressor holds its scene back a little: the others wait as long, so the sections stay in time.
    const slowest = Math.max(...Array.from(mixers.values(), (mixer) => mixer.needs()));
    for (const mixer of mixers.values()) mixer.waitAtLeast(slowest);
    if (origin !== undefined) clock(origin);
    mix(new Set(lowered.silentStems));
    // As on Desktop, the fader is heard on top of the curve.
    const all = getBrowserPluginStateStore().listAllTracks();
    for (const [sceneId, mixer] of mixers) {
      const { animations, timeSignature, bars } = project.scenes[sceneId];
      const barQn = barsToQn(1, timeSignature);
      // An animation may listen to a track of its scene that the song leaves out.
      const heard = new Map(all.filter((track) => track.sceneId === sceneId).map((track) => [track.id, partOf(track, barQn)]));
      const animated = trackAnimations(toAnimations(animations), heard, { barQn, loopLengthQn: barsToQn(bars ?? 4, timeSignature), bpm });
      mixer.setLanes(songTrackShapes(parts.filter((part) => part.sceneId === sceneId), animated));
    }
  };
  try {
    for (const sceneId of new Set(layers.map(({ track }) => track.sceneId))) {
      const scene = project.scenes[sceneId];
      const mixer = new BrowserMixer();
      mixer.attach(ctx, out);
      mixer.setBuses(scene.panelBuses);
      mixer.setSceneLevel(scene.levelDb);
      mixer.setTrackFx(new Map(layers.filter(({ track }) => track.sceneId === sceneId)
        .map(({ track }) => [track.id, { pluginId: track.pluginId, fx: toPanelFxChain(track.meta?.fx) }])));
      mixers.set(sceneId, mixer);
    }
    // Every scene's mix at once, so that no effect is put in twice and fades in at the start.
    [...mixers.values()].reduce<() => void>((make, mixer) => () => mixer.build(make), wire)();
  } catch (error) {
    close();
    throw error;
  }
  return {
    rows, mixers, mix, endNotes, close, latency: Math.max(...Array.from(mixers.values(), (mixer) => mixer.latency())),
    ready: async () => (await Promise.all(Array.from(mixers.values(), (mixer) => mixer.shapesReady()))).every(Boolean),
    start(at, from) {
      layers.forEach(({ runs, buffer }, i) => {
        for (const run of runs) scheduleRun(ctx, buffer, gates[i], run, at, from, sources);
      });
      clock(at);
    },
  };
}
