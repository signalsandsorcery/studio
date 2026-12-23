/** Play in the Arranger: the song's mix on the live context, with its meters and its playhead. */
import type { SceneCatalog } from '@signalsandsorcery/arranger-contract';
import type { ArrangementLevelsEvent } from '../../shared/types/arrangement-editor.types';
import { linearToDbFloored } from '../../shared/utils/db-linear';
import type { BrowserAudioEngine } from './browserAudioEngine';
import type { StereoDb } from './browserMixer';
import type { BrowserProjectState } from './browserProjectPersistence';
import { CUT_DONE_SECONDS, cutOut } from './browserFade';
import { mixSong, prepareSong, tap } from './browserSongMix';

export interface ArrangementPlayback {
  /** What the musician should know about this Play, for example a layer whose file is not here. */
  notice?: string;
  position(): number;
  levels(): ArrangementLevelsEvent;
  mix(silent: ReadonlySet<string>): void;
  /** Ends the notes. What the effects still hold rings on until it is silent, or until `wanted` says no. */
  end(wanted: () => boolean): void;
  /** Ends all of it at once, without a click. */
  stop(): void;
}

/** A tail is over once it stayed under this level for as long; none rings longer than the last. */
const [TAIL_FLOOR_DB, TAIL_QUIET_MS, TAIL_MOST_MS, TAIL_STEP_MS] = [-90, 1000, 20_000, 100];

export async function playArrangement(
  engine: BrowserAudioEngine, project: BrowserProjectState, catalog: SceneCatalog, bpm: number,
  fromSeconds: number, signal: AbortSignal, ended: () => void,
): Promise<ArrangementPlayback> {
  const ctx = engine.ensureContext();
  if (!ctx || await engine.resume() !== 'running') throw Error('Audio is unavailable. Try Play again.');
  signal.throwIfAborted();
  const out = engine.arrangementOutput();
  if (!out) throw Error('Master output unavailable.');
  const sampleRate = ctx.sampleRate;
  const song = await prepareSong(project, catalog, bpm, sampleRate, signal, { withoutMissing: true });
  const total = song.frames;

  const bus = ctx.createGain();
  const splitter = ctx.createChannelSplitter(2);
  const left = tap(ctx), right = tap(ctx);
  bus.connect(splitter);
  splitter.connect(left, 0);
  splitter.connect(right, 1);
  const { rows, mixers, mix, ready, start, endNotes, close } = mixSong(ctx, bus, song);
  // An audio-clock completion event includes trailing silence and never
  // drives note timing or retriggers a layer.
  let last: ConstantSourceNode | null = null;
  const cutNotes = (): void => {
    endNotes();
    if (!last) return;
    last.onended = null;
    last.stop();
    last = null;
  };
  let ringing: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(ringing);
    cutNotes();
    const cut = cutOut(ctx, bus);
    setTimeout(() => {
      close();
      bus.disconnect();
      splitter.disconnect();
      cut.stop();
    }, CUT_DONE_SECONDS * 1000);
  };

  const requested = Math.round(fromSeconds * sampleRate);
  const from = requested >= total ? 0 : requested;
  let origin = 0;
  try {
    await ready();
    signal.throwIfAborted();
    origin = Math.ceil((ctx.currentTime + 0.05) * sampleRate) - from;
    start(origin, from);
    last = ctx.createConstantSource();
    last.offset.value = 0;
    last.connect(bus);
    last.onended = ended;
    last.start((origin + from) / sampleRate);
    last.stop((origin + total) / sampleRate);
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
    cutNotes();
    const since = performance.now();
    let loud = since;
    ringing = setInterval(() => {
      const now = performance.now();
      if (Math.max(peak(left), peak(right)) > TAIL_FLOOR_DB) loud = now;
      if (!wanted() || now - loud > TAIL_QUIET_MS || now - since > TAIL_MOST_MS) stop();
    }, TAIL_STEP_MS);
  };
  const notice = song.missing.map((one) => one.message).join(' ') || undefined;
  return { notice, position, levels, mix, end, stop };
}
