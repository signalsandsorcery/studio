import {
  lowerLiteral, planGeometry, type GeometryRun, type SceneCatalog,
} from '@signalsandsorcery/arranger-contract';
import type { ArrangementLevelsEvent } from '../../shared/types/arrangement-editor.types';
import { dbToLinear, linearToDbFloored } from '../../shared/utils/db-linear';
import { toAnimations } from '../../shared/audio/animations';
import { barsToQn } from '../../shared/utils/time-signature';
import { sliderToGain } from '../../shared/utils/volume-conversion';
import { lanePlaces, toVolumeLane } from '../../shared/sasplay/volume-lane';
import { trackAnimations } from './browserAnimations';
import { songShapes, songTrackShapes, type SongLayer } from './browserArrangementShape';
import type { BrowserAudioEngine } from './browserAudioEngine';
import { renderTrackStem, stemInputs } from './browserFreezeRender';
import { clipLength } from './browserLoopWindow';
import { createCoreFader, disconnectCoreFader, setCoreFader, type CoreFader } from './browserCoreFader';
import { BrowserMixer, type StereoDb } from './browserMixer';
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

export interface ArrangementPlayback {
  position(): number;
  levels(): ArrangementLevelsEvent;
  mix(silent: ReadonlySet<string>): void;
  /** Ends the notes. What the effects still hold rings on until it is silent, or until `wanted` says no. */
  end(wanted: () => boolean): void;
  /** Ends all of it at once, without a click. */
  stop(): void;
}

/** Sound that is cut fades out first, as long as the Core's fade at 48 kHz: a step to silence is a click. */
const CUT_SECONDS = 0.003;
/** By then the fade has been played. */
const CUT_MS = 50;

/** A tail is over once it stayed under this level for as long; none rings longer than the last. */
const [TAIL_FLOOR_DB, TAIL_QUIET_MS, TAIL_MOST_MS, TAIL_STEP_MS] = [-90, 1000, 20_000, 100];

// Schedule each span once using the contract's absolute frame positions. The
// browser loops a dry Grimoire render between those edges, even with a busy UI.
function scheduleRun(
  ctx: AudioContext, buffer: AudioBuffer, row: AudioNode, run: GeometryRun,
  originFrame: number, fromFrame: number, sources: AudioScheduledSourceNode[],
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

function tap(ctx: AudioContext): AnalyserNode {
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  return analyser;
}

export async function playArrangement(
  engine: BrowserAudioEngine, project: BrowserProjectState, catalog: SceneCatalog, bpm: number,
  fromSeconds: number, signal: AbortSignal, ended: () => void,
): Promise<ArrangementPlayback> {
  if (!project.arrangement) throw Error('Start an arrangement first.');
  const lowered = lowerLiteral(project.arrangement, catalog);
  const ctx = engine.ensureContext();
  if (!ctx || await engine.resume() !== 'running') throw Error('Audio is unavailable. Try Play again.');
  signal.throwIfAborted();
  const out = engine.arrangementOutput();
  if (!out) throw Error('Master output unavailable.');
  const sampleRate = ctx.sampleRate;
  const geometry = planGeometry(lowered, catalog, { bpm, sampleRate });
  const total = geometry.totalFrames;
  if (!total) throw Error('Add a section to play the arrangement.');
  if (geometry.renderedOnly.length) throw Error('This arrangement needs desktop treatment rendering.');
  const store = getBrowserPluginStateStore();
  const byId = new Map(store.listAllTracks().map(t => [t.id, t]));
  const layers: Layer[] = [];
  for (const layer of geometry.layers) {
    const track = layer.trackId && byId.get(layer.trackId);
    if (!track || track.sceneId !== layer.sceneId) throw Error('An arrangement track has changed.');
    if (track.contentType !== 'midi') throw Error('This arrangement needs desktop audio track rendering.');
    if (!stemInputs(track).midiNotes?.length) continue;
    const buffer = await renderTrackStem(track, project.scenes[track.sceneId], bpm, sampleRate);
    signal.throwIfAborted();
    layers.push({ track, runs: layer.runs, buffer });
  }
  if (!layers.length) throw Error('Add notes to an arranged layer before playing.');

  const bus = ctx.createGain();
  const splitter = ctx.createChannelSplitter(2);
  const left = tap(ctx), right = tap(ctx);
  bus.connect(splitter);
  splitter.connect(left, 0);
  splitter.connect(right, 1);
  const rows = new Map<string, ActiveLayer>();
  // Each layer goes through its own scene's mix, as in Compose: its effects, its volume curve and animations, its panel's effects,
  // ducking, Motion and level, and the scene's level. As on Desktop, a panel's Mute and Solo are Compose's alone; the arrangement has its own on its rows.
  const mixers = new Map<string, BrowserMixer>();
  for (const sceneId of new Set(layers.map(({ track }) => track.sceneId))) {
    const scene = project.scenes[sceneId];
    const mixer = new BrowserMixer();
    mixer.attach(ctx, bus);
    mixer.setBuses(scene.panelBuses);
    mixer.setSceneLevel(scene.levelDb);
    mixer.setTrackFx(new Map(layers.filter(({ track }) => track.sceneId === sceneId)
      .map(({ track }) => [track.id, { pluginId: track.pluginId, fx: toPanelFxChain(track.meta?.fx) }])));
    mixers.set(sceneId, mixer);
  }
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
  const sources: AudioScheduledSourceNode[] = [];
  const mix = (silent: ReadonlySet<string>): void => {
    for (const [id, row] of rows) setCoreFader(ctx, row.fader, row.volume, row.pan, !silent.has(id), true);
    for (const [sceneId, mixer] of mixers) mixer.setShapes(songShapes(sceneId, mixer.busStates(), parts, lowered, geometry, silent));
  };
  /** One for each layer, before its effects. */
  const gates: GainNode[] = [];
  const fadeOut = ({ gain }: GainNode): void => {
    gain.setValueAtTime(1, ctx.currentTime);
    gain.linearRampToValueAtTime(0, ctx.currentTime + CUT_SECONDS);
  };
  const endNotes = (): void => {
    gates.forEach(fadeOut);
    for (const source of sources) {
      source.onended = null;
      source.stop(ctx.currentTime + CUT_SECONDS);
    }
    sources.length = gates.length = 0;
  };
  let ringing: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(ringing);
    endNotes();
    fadeOut(bus);
    setTimeout(close, CUT_MS);
  };
  const close = (): void => {
    for (const { fader } of rows.values()) disconnectCoreFader(fader);
    for (const mixer of mixers.values()) mixer.dispose();
    bus.disconnect();
    splitter.disconnect();
    rows.clear();
  };

  const requested = Math.round(fromSeconds * sampleRate);
  const from = requested >= total ? 0 : requested;
  let origin = 0;
  try {
    const inserts: AudioNode[] = [];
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
      inserts.push(gate);
    }
    // A compressor holds its scene back a little: the others wait as long, so the sections stay in time.
    const slowest = Math.max(...Array.from(mixers.values(), (mixer) => mixer.latency()));
    for (const mixer of mixers.values()) mixer.waitAtLeast(slowest);
    mix(new Set(lowered.silentStems));
    // As on Desktop, the fader is heard on top of the curve.
    for (const [sceneId, mixer] of mixers) {
      const { animations, timeSignature, bars } = project.scenes[sceneId];
      const barQn = barsToQn(1, timeSignature);
      // An animation may listen to a track of its scene that the song leaves out.
      const heard = new Map(Array.from(byId.values()).filter((track) => track.sceneId === sceneId).map((track) => [track.id, partOf(track, barQn)]));
      const animated = trackAnimations(toAnimations(animations), heard, { barQn, loopLengthQn: barsToQn(bars ?? 4, timeSignature), bpm });
      mixer.setLanes(songTrackShapes(parts.filter((part) => part.sceneId === sceneId), animated));
    }
    await Promise.all(Array.from(mixers.values(), (mixer) => mixer.shapesReady()));
    signal.throwIfAborted();
    origin = Math.ceil((ctx.currentTime + 0.05) * sampleRate) - from;
    layers.forEach(({ runs, buffer }, i) => {
      for (const run of runs) scheduleRun(ctx, buffer, inserts[i], run, origin, from, sources);
    });
    for (const mixer of mixers.values()) mixer.setClock({ parts: [{ frame: origin, qn: 0, bpm }], window: null });
    // An audio-clock completion event includes trailing silence and never
    // drives note timing or retriggers a layer.
    const end = ctx.createConstantSource();
    end.offset.value = 0;
    end.connect(bus);
    end.onended = ended;
    end.start((origin + from) / sampleRate);
    sources.push(end);
    end.stop((origin + total) / sampleRate);
    if (ctx.currentTime * sampleRate > origin + from) throw Error('Arrangement preparation ran late. Try Play again.');
    bus.connect(out);
  } catch (error) {
    stop();
    throw error;
  }

  const position = (): number =>
    Math.max(from, Math.min(total, Math.round(ctx.currentTime * sampleRate) - origin)) / sampleRate;
  const samples = new Float32Array(left.fftSize);
  const peak = (node: AnalyserNode): number => {
    node.getFloatTimeDomainData(samples);
    let amplitude = 0;
    for (const value of samples) amplitude = Math.max(amplitude, Math.abs(value));
    return linearToDbFloored(amplitude);
  };
  const levels = (): ArrangementLevelsEvent => {
    const tracks: ArrangementLevelsEvent['tracks'] = {};
    for (const { tap: meter, meterKey } of rows.values()) {
      const peakDb = peak(meter);
      tracks[meterKey] = { peakDb, clipped: peakDb >= 0 };
    }
    const buses: Record<string, StereoDb> = {};
    const scenes: Record<string, StereoDb> = {};
    for (const [sceneId, mixer] of mixers) {
      scenes[sceneId] = mixer.sceneLevel();
      for (const pluginId of mixer.busStates().keys()) buses[`${sceneId}|${pluginId}`] = mixer.busLevels(pluginId);
    }
    return { master: { leftDb: peak(left), rightDb: peak(right) }, tracks, buses, scenes, positionSeconds: position() };
  };
  const end = (wanted: () => boolean): void => {
    endNotes();
    const since = performance.now();
    let loud = since;
    ringing = setInterval(() => {
      const now = performance.now();
      if (Math.max(peak(left), peak(right)) > TAIL_FLOOR_DB) loud = now;
      if (!wanted() || now - loud > TAIL_QUIET_MS || now - since > TAIL_MOST_MS) stop();
    }, TAIL_STEP_MS);
  };
  return { position, levels, mix, end, stop };
}
