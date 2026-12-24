/** Play in the Arranger: the song's mix on the live context, with its meters and its playhead. */
import type { SceneCatalog } from '@signalsandsorcery/arranger-contract';
import type { ArrangementLevelsEvent } from '../../shared/types/arrangement-editor.types';
import { linearToDbFloored } from '../../shared/utils/db-linear';
import type { BrowserAudioEngine } from './browserAudioEngine';
import type { StereoDb } from './browserMixer';
import type { BrowserProjectState } from './browserProjectPersistence';
import { toErrorMessage } from '../../shared/utils/error-message';
import { CUT_DONE_SECONDS, cutOut } from './browserFade';
import {
  makePart, mixSong, MOST_LATENCY_SECONDS, planSong, RING_SECONDS, songParts, tap, type SongMix, type SongPart,
} from './browserSongMix';
import type { TrackNotMade } from './browserLayerSound';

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

/** Play begins when the parts of its first seconds are made. The others are made while it plays, this long before their turn. */
const [FIRST_SECONDS, AHEAD_SECONDS] = [2, 20];

export async function playArrangement(
  engine: BrowserAudioEngine, project: BrowserProjectState, catalog: SceneCatalog, bpm: number,
  fromSeconds: number, signal: AbortSignal, ended: () => void, lacking: (what: string) => void,
): Promise<ArrangementPlayback> {
  const ctx = engine.ensureContext();
  if (!ctx || await engine.resume() !== 'running') throw Error('Audio is unavailable. Try Play again.');
  signal.throwIfAborted();
  const out = engine.arrangementOutput();
  if (!out) throw Error('Master output unavailable.');
  const sampleRate = ctx.sampleRate;
  const plan = planSong(project, catalog, bpm, sampleRate);
  const total = plan.frames;
  const requested = Math.round(fromSeconds * sampleRate);
  const from = requested >= total ? 0 : requested;

  const bus = ctx.createGain();
  const splitter = ctx.createChannelSplitter(2);
  const left = tap(ctx), right = tap(ctx);
  bus.connect(splitter);
  splitter.connect(left, 0);
  splitter.connect(right, 1);

  /** The parts that are not made yet, in order, and those in the graph now. */
  const waiting = songParts(plan).filter(({ end: last }) => last > from);
  const playing = new Set<{ part: SongPart; mix: SongMix }>();
  let silent: ReadonlySet<string> | null = null;
  const missing = new Map<string, TrackNotMade>();
  const making = new AbortController();
  const aborted = (): boolean => signal.aborted || making.signal.aborted;
  const lacks = (error: TrackNotMade): void => { missing.set(error.track.id, error); };
  /** The frame of the context at which the song's first frame is heard; null until the first parts are made. */
  let origin: number | null = null;
  const now = (): number => Math.ceil((ctx.currentTime + 0.05) * sampleRate);

  /** Put a part's sound in the graph. Late, it joins where the song is by now. */
  const put = async (part: SongPart, layers: Awaited<ReturnType<typeof makePart>>): Promise<(() => void) | null> => {
    if (!layers.length) return null;
    const mix = mixSong(ctx, bus, plan, layers);
    const entry = { part, mix };
    playing.add(entry);
    if (silent) mix.mix(silent);
    await mix.ready();
    return () => {
      if (origin === null || aborted()) return;
      // What its effects hold back is taken off, so every part is heard in its place.
      const own = origin - Math.round(mix.latency * sampleRate);
      mix.start(own, Math.max(from, now() - own));
    };
  };
  const clear = (all: boolean): void => {
    for (const entry of playing) {
      const over = origin !== null && ctx.currentTime * sampleRate > origin + entry.part.end + RING_SECONDS * sampleRate;
      if (!all && !over) continue;
      entry.mix.close();
      playing.delete(entry);
    }
  };
  /** Make the parts that begin before `until`, one after the other. */
  const make = async (until: number): Promise<(() => void)[]> => {
    const starts: (() => void)[] = [];
    while (waiting.length > 0 && waiting[0].start < until) {
      const part = waiting.shift()!;
      const layers = await makePart(plan, part, making.signal, lacks);
      signal.throwIfAborted();
      const start = await put(part, layers);
      if (start) starts.push(start);
    }
    return starts;
  };

  let last: ConstantSourceNode | null = null;
  let wake: ConstantSourceNode | null = null;
  const cutNotes = (): void => {
    making.abort();
    if (wake) wake.onended = null;
    wake?.stop();
    wake = null;
    for (const { mix } of playing) mix.endNotes();
    // An audio-clock completion event includes trailing silence and never
    // drives note timing or retriggers a layer.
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
      clear(true);
      bus.disconnect();
      splitter.disconnect();
      cut.stop();
    }, CUT_DONE_SECONDS * 1000);
  };

  let told = 0;
  try {
    let starts = await make(from + FIRST_SECONDS * sampleRate);
    // A song that begins with nothing that can be heard here still says so at once when that is all there is.
    if (!starts.length && !waiting.length) throw [...missing.values()][0] ?? Error('Add notes to an arranged layer before playing.');
    signal.throwIfAborted();
    told = missing.size;
    origin = now() + Math.ceil(MOST_LATENCY_SECONDS * sampleRate) - from;
    for (const start of starts) start();
    starts = [];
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

  let busy = false;
  const follow = async (): Promise<void> => {
    clear(false);
    if (busy || aborted() || origin === null) return;
    busy = true;
    try {
      const until = ctx.currentTime * sampleRate - origin + AHEAD_SECONDS * sampleRate;
      while (waiting.length > 0 && waiting[0].start < until) for (const start of await make(waiting[0].start + 1)) start();
      if (missing.size > told) {
        lacking([...missing.values()].slice(told).map((one) => one.message).join(' '));
        told = missing.size;
      }
    } catch (error) {
      if (!aborted()) lacking(`A part of the song could not be made: ${toErrorMessage(error)}`);
    } finally {
      busy = false;
    }
  };
  /** Looks ahead once a second by the clock of the sound. A hidden page's timers may stand still for a minute. */
  const lookAhead = (): void => {
    if (aborted()) return;
    void follow();
    wake = ctx.createConstantSource();
    wake.offset.value = 0;
    wake.connect(bus);
    wake.onended = lookAhead;
    wake.start();
    wake.stop(ctx.currentTime + 1);
  };
  lookAhead();

  const heardFrom = origin;
  const position = (): number =>
    Math.max(from, Math.min(total, Math.round(ctx.currentTime * sampleRate) - heardFrom)) / sampleRate;
  const samples = new Float32Array(left.fftSize);
  const peak = (node: AnalyserNode): number => {
    node.getFloatTimeDomainData(samples);
    let amplitude = 0;
    for (const value of samples) amplitude = Math.max(amplitude, Math.abs(value));
    return linearToDbFloored(amplitude);
  };
  const still = linearToDbFloored(0);
  const louder = (a: StereoDb | undefined, b: StereoDb): StereoDb => (a ? { ...b, leftDb: Math.max(a.leftDb, b.leftDb), rightDb: Math.max(a.rightDb, b.rightDb), clipped: a.clipped || b.clipped } : b);
  const levels = (): ArrangementLevelsEvent => {
    // A row that is not in the graph now is silent, and its meter says so.
    const tracks: ArrangementLevelsEvent['tracks'] = Object.fromEntries(
      plan.layers.map(({ track }) => [`${track.sceneId}|${track.id}`, { peakDb: still, clipped: false }]));
    const buses: Record<string, StereoDb> = {};
    const scenes: Record<string, StereoDb> = Object.fromEntries(plan.layers.map(({ track }) => [track.sceneId, { leftDb: still, rightDb: still, clipped: false }]));
    for (const { mix: { rows, mixers } } of playing) {
      for (const { tap: meter, meterKey } of rows.values()) {
        const peakDb = Math.max(peak(meter), tracks[meterKey]?.peakDb ?? still);
        tracks[meterKey] = { peakDb, clipped: peakDb >= 0 };
      }
      for (const [sceneId, mixer] of mixers) {
        scenes[sceneId] = louder(scenes[sceneId], mixer.sceneLevel());
        for (const pluginId of mixer.busStates().keys()) buses[`${sceneId}|${pluginId}`] = louder(buses[`${sceneId}|${pluginId}`], mixer.busLevels(pluginId));
      }
    }
    return { master: { leftDb: peak(left), rightDb: peak(right) }, tracks, buses, scenes, positionSeconds: position() };
  };
  const mix = (now: ReadonlySet<string>): void => {
    silent = now;
    for (const one of playing) one.mix.mix(now);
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
  const notice = [...missing.values()].slice(0, told).map((one) => one.message).join(' ') || undefined;
  return { notice, position, levels, mix, end, stop };
}
