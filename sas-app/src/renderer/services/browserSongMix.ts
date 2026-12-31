/**
 * The song as the Arranger plays it, in nodes of any audio context: Play hears it, Export writes it to a file.
 *
 * Each layer goes through its own scene's mix, as in Compose: its effects, its volume curve and animations, its panel's
 * effects, ducking, Motion and level, and the scene's level. As on Desktop, a panel's Mute and Solo are Compose's alone; the
 * arrangement has its own on its rows.
 */
import { lowerLiteral, planGeometry, type GeometryRun, type SceneCatalog } from '@signalsandsorcery/arranger-contract';
import { toAnimations } from '../../shared/audio/animations';
import { toPanelBus } from '../../shared/sasplay/panel-bus';
import { lanePlaces, toVolumeLane } from '../../shared/sasplay/volume-lane';
import { dbToLinear } from '../../shared/utils/db-linear';
import { barsToQn } from '../../shared/utils/time-signature';
import { sliderToGain } from '../../shared/utils/volume-conversion';
import { trackAnimations } from './browserAnimations';
import { songShapes, songTrackShapes, type SongLayer } from './browserArrangementShape';
import { createCoreFader, disconnectCoreFader, setCoreFader, type CoreFader } from './browserCoreFader';
import { CUT_DONE_SECONDS, cutOut } from './browserFade';
import { stemInputs, type RingingSound } from './browserFreezeRender';
import { keptLayer, layerSource, TrackNotMade } from './browserLayerSound';
import { clipLength } from './browserLoopWindow';
import { BrowserMixer } from './browserMixer';
import { panelFxLatency, toPanelFxChain } from './browserPanelFx';
import { getBrowserPluginStateStore, type BrowserPluginTrack } from './browserPluginState';
import type { BrowserProjectState, BrowserSceneRecord } from './browserProjectPersistence';
import type { Wanted } from './browserTrackRender';

/** A track as the song plays it. */
interface PlannedLayer {
  track: BrowserPluginTrack;
  runs: GeometryRun[];
}

interface Layer extends PlannedLayer {
  sound: RingingSound;
}

interface ActiveLayer {
  fader: CoreFader;
  volume: number;
  pan: number;
  tap: AnalyserNode;
  meterKey: string;
}

export interface SongPlan {
  project: BrowserProjectState;
  bpm: number;
  sampleRate: number;
  /** The song's length. */
  frames: number;
  lowered: ReturnType<typeof lowerLiteral>;
  geometry: ReturnType<typeof planGeometry>;
  /** The tracks with something to play. */
  layers: PlannedLayer[];
  /** What the ducking, the curves and the animations need to know of them: a panel ducks to every scene's kicks. */
  parts: SongLayer[];
}

/**
 * One scene for as long as it sounds without a long rest. Only these are ever in the nodes of a context: a whole song's
 * scenes together cost as much while they are silent as while they play.
 */
export interface SongPart {
  sceneId: string;
  layers: PlannedLayer[];
  /** In frames of the song. */
  start: number;
  end: number;
}

/** What an effect still holds after its last note is over by then. */
export const RING_SECONDS = 20;
/** No scene's effects may hold its sound back longer than this. */
export const MOST_LATENCY_SECONDS = 0.1;

const partOf = (track: BrowserPluginTrack, barQn: number): { notes: NonNullable<ReturnType<typeof stemInputs>['midiNotes']>; loopQn: number } => {
  const { midiNotes: notes = [], loopBeats } = stemInputs(track);
  return { notes, loopQn: clipLength(notes, loopBeats, barQn) };
};

/** Work out what plays when. */
export function planSong(project: BrowserProjectState, catalog: SceneCatalog, bpm: number, sampleRate: number): SongPlan {
  if (!project.arrangement) throw Error('Start an arrangement first.');
  const lowered = lowerLiteral(project.arrangement, catalog);
  const geometry = planGeometry(lowered, catalog, { bpm, sampleRate });
  const frames = geometry.totalFrames;
  if (!frames) throw Error('Add a section to play the arrangement.');
  if (geometry.renderedOnly.length) throw Error('This arrangement needs desktop treatment rendering.');
  const byId = new Map(getBrowserPluginStateStore().listAllTracks().map((track) => [track.id, track]));
  const layers: PlannedLayer[] = [];
  for (const layer of geometry.layers) {
    const track = layer.trackId && byId.get(layer.trackId);
    if (!track || track.sceneId !== layer.sceneId) throw Error('An arrangement track has changed.');
    if (layerSource(track) !== null) layers.push({ track, runs: layer.runs });
  }
  if (!layers.length) throw Error('Add notes to an arranged layer before playing.');
  const parts = layers.map(({ track, runs }): SongLayer => {
    const { timeSignature, bars } = project.scenes[track.sceneId];
    const barQn = barsToQn(1, timeSignature);
    return {
      trackId: track.id, sceneId: track.sceneId, runs, barQn, sceneQn: barsToQn(bars ?? 4, timeSignature),
      lane: lanePlaces(toVolumeLane(track.meta?.volumeLane)),
      kick: { pluginId: track.pluginId, role: track.role, ...partOf(track, barQn) },
    };
  });
  return { project, bpm, sampleRate, frames, lowered, geometry, layers, parts };
}

/**
 * How long each effect chain of a scene holds its sound back. While this stays, an effect can be turned under the playing
 * song; when it changes, every note's start moves, and the song is made again.
 */
export function fxDelays(panels: BrowserSceneRecord['panelBuses'], tracks: readonly Pick<BrowserPluginTrack, 'id' | 'meta'>[]): string {
  const delay = (fx: unknown): number => panelFxLatency(toPanelFxChain(fx), 48_000);
  return JSON.stringify([
    Object.entries(panels ?? {}).map(([id, raw]) => [id, delay(toPanelBus(raw).fx)]),
    tracks.map(({ id, meta }) => [id, delay(meta?.fx)]),
  ]);
}

/** The song's parts in the order in which they begin. */
export function songParts({ layers, sampleRate }: Pick<SongPlan, 'layers' | 'sampleRate'>): SongPart[] {
  const rest = RING_SECONDS * sampleRate;
  const scenes = new Map<string, { layer: PlannedLayer; run: GeometryRun; start: number; end: number }[]>();
  for (const layer of layers) {
    for (const run of layer.runs) {
      const { startFrame: start, endFrame: end } = run;
      if (start === undefined || end === undefined) throw Error('Invalid arrangement stem timing.');
      const spans = scenes.get(layer.track.sceneId) ?? [];
      spans.push({ layer, run, start, end });
      scenes.set(layer.track.sceneId, spans);
    }
  }
  const parts: SongPart[] = [];
  for (const [sceneId, spans] of scenes) {
    let part: SongPart | undefined;
    for (const { layer: { track }, run, start, end } of spans.sort((a, b) => a.start - b.start)) {
      if (!part || start > part.end + rest) parts.push(part = { sceneId, layers: [], start, end });
      part.end = Math.max(part.end, end);
      const own = part.layers.find((one) => one.track === track);
      if (own) own.runs.push(run);
      else part.layers.push({ track, runs: [run] });
    }
  }
  return parts.sort((a, b) => a.start - b.start);
}

/**
 * Lets the page draw and hear a press: the layers are made on its own thread. By a message, not a timer: a hidden page's
 * timers wait up to a second each, and a scene of many tracks would come after its turn.
 */
export const breathe = (): Promise<void> => new Promise((resolve) => {
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = () => { port1.close(); resolve(); };
  port2.postMessage(null);
});

/** So many tracks are asked for at once. The threads that make them take them in this order. */
const MAKE_AT_ONCE = 8;

/** Make the sound of a part's layers. `missing` hears of a track that cannot be made; without it the song is refused. */
export async function makePart(
  plan: SongPlan, part: SongPart, { signal, turn }: Wanted, missing?: (error: TrackNotMade) => void,
): Promise<Layer[]> {
  const made: (Layer | null)[] = part.layers.map(() => null);
  // Ends with `signal`, and when one track fails.
  const work = new AbortController();
  const end = (): void => work.abort(signal.reason);
  signal.throwIfAborted();
  signal.addEventListener('abort', end);
  let next = 0;
  const makeSome = async (): Promise<void> => {
    while (next < part.layers.length) {
      const at = next;
      next += 1;
      const { track, runs } = part.layers[at];
      await breathe();
      work.signal.throwIfAborted();
      try {
        const sound = await keptLayer(track, plan.project.scenes[track.sceneId], plan.bpm, plan.sampleRate, undefined, { signal: work.signal, turn });
        if (sound) made[at] = { track, runs, sound };
      } catch (error) {
        if (missing && error instanceof TrackNotMade) missing(error);
        else {
          work.abort(error);
          throw error;
        }
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: MAKE_AT_ONCE }, makeSome));
  } finally {
    signal.removeEventListener('abort', end);
  }
  signal.throwIfAborted();
  return made.filter((layer) => layer !== null);
}

/** A sound in the graph: when it begins, on the context's clock, and what lets a loop fade. A ring has no such door. */
export interface Sounding { source: AudioBufferSourceNode; frame: number; door?: GainNode }

/** Where one making of the song takes over from another, their loops fade across: together they are always whole. */
const ACROSS_SECONDS = 0.02;

function fadeAcross(ctx: BaseAudioContext, { gain }: GainNode, frame: number, to: 0 | 1): void {
  gain.setValueAtTime(1 - to, frame / ctx.sampleRate);
  gain.linearRampToValueAtTime(to, frame / ctx.sampleRate + ACROSS_SECONDS);
}

/** Starts a sound: at once, or shortly before its turn, which is at that frame of the context. */
type When = (frame: number, start: () => void) => void;

// Schedule each span once using the contract's absolute frame positions. The
// browser loops a dry Grimoire render between those edges, even with a busy UI.
// Where a round of the loop ends, its last notes ring on over what follows, as they do in the scene's own view.
export function scheduleRun(
  ctx: BaseAudioContext, { loop, ring }: RingingSound, row: AudioNode, run: GeometryRun,
  originFrame: number, fromFrame: number, toFrame: number, sources: Sounding[], across?: number, when: When = (_, start) => start(),
): void {
  const { startFrame, sourceOffsetFrames, loopFrames } = run;
  if (startFrame === undefined || run.endFrame === undefined || sourceOffsetFrames === undefined ||
      !loopFrames || loop.length !== loopFrames) throw Error('Invalid arrangement stem timing.');
  const endFrame = Math.min(run.endFrame, toFrame);
  const begin = Math.max(startFrame, fromFrame);
  if (begin >= endFrame) return;
  const time = (frame: number): number => (originFrame + frame) / ctx.sampleRate;
  // A synth's sound has one channel. From here on it has two.
  const amp = ctx.createGain();
  amp.channelCount = 2;
  amp.channelCountMode = 'explicit';
  let playing = 0;
  const play = (buffer: AudioBuffer, first: number, door?: GainNode): AudioBufferSourceNode => {
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    if (door) source.connect(door).connect(amp);
    else source.connect(amp);
    const sounding: Sounding = { source, frame: originFrame + first, door };
    sources.push(sounding);
    playing += 1;
    source.onended = () => {
      const at = sources.indexOf(sounding);
      if (at >= 0) sources.splice(at, 1);
      source.disconnect();
      door?.disconnect();
      playing -= 1;
      if (playing === 0) amp.disconnect();
    };
    return source;
  };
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
  amp.connect(row);
  const door = ctx.createGain();
  if (across !== undefined && originFrame + begin < across + ACROSS_SECONDS * ctx.sampleRate) {
    door.gain.value = 0;
    fadeAcross(ctx, door, across, 1);
  }
  const source = play(loop, begin, door);
  source.loop = true;
  const offset = (sourceOffsetFrames + begin - startFrame) % loopFrames;
  source.start(time(begin), offset / ctx.sampleRate);
  source.stop(time(endFrame));
  if (!ring) return;
  // The song's grid and the loop's length are rounded each on its own: up to half a frame apart after each round.
  const apart = 1 + Math.ceil((run.endFrame - startFrame) / loopFrames / 2);
  for (let end = startFrame + loopFrames - (sourceOffsetFrames % loopFrames); end <= endFrame + apart; end += loopFrames) {
    const at = Math.min(end, endFrame);
    // A round that ended where the sound begins was not heard: after a jump, or where a loop of the ruler comes round.
    // Where this takes over it was heard, and a ring that has begun by then is still the other's.
    if (originFrame + begin === across ? at <= begin : end <= begin + apart) continue;
    // It is counted from now on: the gain stays connected for one that waits.
    playing += 1;
    when(originFrame + at, () => {
      playing -= 1;
      play(ring, at).start(time(at));
    });
  }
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
  /** Without: every scene at 0 dB, whatever its own level is. */
  sceneLevels(without: boolean): void;
  /** False when the ducking and curves could not be loaded. */
  ready(): Promise<boolean>;
  /** False when delay, chorus, filter, drive or tremolo are in the song and could not be loaded: before a file is made. */
  effectsReady(): Promise<boolean>;
  /**
   * Start every span: frame 0 of the song is `origin` on the context's clock, and nothing before `from` or from `to` on is
   * played. Another call, with a later `origin`, is another pass of a loop. `across` is where it takes over from another
   * making of the song, on the context's clock. Sounds whose turn is at the context's frame `until` or later wait for
   * `more`: a short scene over many bars is thousands of them.
   */
  start(origin: number, from: number, to?: number, across?: number, until?: number): void;
  /** Start the waiting sounds whose turn is before the context's frame `until`. */
  more(until: number): void;
  /** Another making of the song takes over at `frame` of the context's clock. Notes that ring by then ring out. */
  leave(frame: number): void;
  /** The faders, the effects and the scenes' levels go to what they are in the song now. */
  levels(): void;
  /** End the notes now, without a click. What the effects still hold rings on. */
  endNotes(): void;
  close(): void;
}

/**
 * These layers of the song in the nodes of `ctx`, into `out`. `origin`, when it is known already, is told to the curves
 * before they are made: a file is written faster than a message arrives.
 */
export function mixSong(ctx: BaseAudioContext, out: AudioNode, plan: SongPlan, layers: readonly Layer[], origin?: number): SongMix {
  const { bpm, lowered, geometry, parts } = plan;
  const rows = new Map<string, ActiveLayer>();
  const mixers = new Map<string, BrowserMixer>();
  const sources: Sounding[] = [];
  let bare = false;
  /** One for each layer, before its effects. */
  const gates: GainNode[] = [];
  const cuts: AudioBufferSourceNode[] = [];
  let waiting: { frame: number; start: () => void }[] = [];
  let reached = -Infinity;
  const when: When = (frame, start) => {
    if (frame < reached) start();
    else waiting.push({ frame, start });
  };
  const more = (until: number): void => {
    reached = Math.max(reached, until);
    const due = waiting.filter(({ frame }) => frame < until);
    waiting = waiting.filter(({ frame }) => frame >= until);
    for (const { start } of due) start();
  };
  const endNotes = (): void => {
    waiting = [];
    for (const gate of gates) cuts.push(cutOut(ctx, gate));
    for (const { source } of sources) source.stop(ctx.currentTime + CUT_DONE_SECONDS);
    sources.length = gates.length = 0;
  };
  const close = (): void => {
    waiting = [];
    for (const { fader } of rows.values()) disconnectCoreFader(fader);
    for (const mixer of mixers.values()) mixer.dispose();
    for (const cut of cuts.splice(0)) cut.stop();
    rows.clear();
  };
  /** Where the song is from each frame on: one place for each pass that is still to come, and the one that sounds. */
  let passes: { frame: number; qn: number; bpm: number }[] = [];
  const clock = (frame: number, qn?: number): void => {
    const over = passes.filter((pass) => pass.frame <= (ctx.currentTime - MOST_LATENCY_SECONDS) * ctx.sampleRate).length;
    passes = [...(qn === undefined ? [] : passes.slice(Math.max(0, over - 1))), { frame, qn: qn ?? 0, bpm }];
    for (const mixer of mixers.values()) mixer.setClock({ parts: passes, window: null });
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
      const { animations, timeSignature, bars } = plan.project.scenes[sceneId];
      const barQn = barsToQn(1, timeSignature);
      // An animation may listen to a track of its scene that the song leaves out.
      const heard = new Map(all.filter((track) => track.sceneId === sceneId).map((track) => [track.id, partOf(track, barQn)]));
      const animated = trackAnimations(toAnimations(animations), heard, { barQn, loopLengthQn: barsToQn(bars ?? 4, timeSignature), bpm });
      mixer.setLanes(songTrackShapes(parts.filter((part) => part.sceneId === sceneId), animated));
    }
  };
  /** By scene: what its notes' starts were reckoned with. */
  const delays = new Map<string, string>();
  const tracksOf = (sceneId: string): BrowserPluginTrack[] => layers.map(({ track }) => track).filter((track) => track.sceneId === sceneId);
  const setEffects = (sceneId: string, mixer: BrowserMixer): void => {
    const tracks = tracksOf(sceneId);
    const { panelBuses } = plan.project.scenes[sceneId];
    const delay = fxDelays(panelBuses, tracks);
    if ((delays.get(sceneId) ?? delay) !== delay) return;
    delays.set(sceneId, delay);
    mixer.setBuses(panelBuses);
    mixer.setTrackFx(new Map(tracks.map((track) => [track.id, { pluginId: track.pluginId, fx: toPanelFxChain(track.meta?.fx) }])));
  };
  try {
    for (const sceneId of new Set(layers.map(({ track }) => track.sceneId))) {
      const mixer = new BrowserMixer();
      mixer.setTempo(bpm);
      mixer.attach(ctx, out);
      setEffects(sceneId, mixer);
      mixer.setSceneLevel(plan.project.scenes[sceneId].levelDb);
      mixers.set(sceneId, mixer);
    }
    // Every scene's mix at once, so that no effect is put in twice and fades in at the start.
    [...mixers.values()].reduce<() => void>((make, mixer) => () => mixer.build(make), wire)();
  } catch (error) {
    close();
    throw error;
  }
  const setScenes = (): void => {
    for (const [sceneId, mixer] of mixers) mixer.setSceneLevel(bare ? 0 : plan.project.scenes[sceneId].levelDb);
  };
  return {
    rows, mixers, mix, more, endNotes, close, latency: Math.max(...Array.from(mixers.values(), (mixer) => mixer.latency())),
    ready: async () => (await Promise.all(Array.from(mixers.values(), (mixer) => mixer.shapesReady()))).every(Boolean),
    effectsReady: async () => (await Promise.all(Array.from(mixers.values(), (mixer) => mixer.effectsReady()))).every(Boolean),
    sceneLevels(without) {
      bare = without;
      setScenes();
    },
    levels() {
      setScenes();
      for (const [sceneId, mixer] of mixers) setEffects(sceneId, mixer);
      for (const { track } of layers) {
        const row = rows.get(track.id);
        if (!row) continue;
        [row.volume, row.pan] = [sliderToGain(track.volume), track.pan];
        setCoreFader(ctx, row.fader, row.volume, row.pan, row.fader.heard);
      }
    },
    leave(frame) {
      // What waits for a later turn is the other's.
      more(frame + 1);
      waiting = [];
      const over = frame / ctx.sampleRate + ACROSS_SECONDS;
      for (const { source, frame: begins, door } of sources) {
        if (door) {
          fadeAcross(ctx, door, frame, 0);
          source.stop(over);
        } else if (begins > frame) source.stop(frame / ctx.sampleRate);
      }
    },
    start(at, from, to = Infinity, across, until = Infinity) {
      reached = Math.max(reached, until);
      layers.forEach(({ runs, sound }, i) => {
        for (const run of runs) {
          when(at + Math.max(run.startFrame ?? 0, from), () => scheduleRun(ctx, sound, gates[i], run, at, from, to, sources, across, when));
        }
      });
      if (to === Infinity) clock(at);
      else clock(at + from, (from / ctx.sampleRate) * (bpm / 60));
    },
  };
}
