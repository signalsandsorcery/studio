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
import type { BrowserPluginTrack } from './browserPluginState';

export interface ArrangementPlayback {
  /** What the musician should know about this Play, for example a layer whose file is not here. */
  notice?: string;
  position(): number;
  levels(): ArrangementLevelsEvent;
  mix(silent: ReadonlySet<string>): void;
  /** Without: the scenes play at 0 dB, whatever their own levels are. */
  sceneLevels(without: boolean): void;
  /** The faders, effects and scene levels of the song as it is now. */
  setLevels(project: BrowserProjectState, tracks: readonly BrowserPluginTrack[]): void;
  /** Where the song is on the context's clock, for another making of it that takes over. */
  readonly timeline: Timeline;
  /** Another making of the song takes over at this frame of the context's clock. What sounds by then rings out. */
  leave(frame: number, wanted: () => boolean): void;
  /** Ends the notes. What the effects still hold rings on until it is silent, or until `wanted` says no. */
  end(wanted: () => boolean): void;
  /** Nothing of it sounds any more. */
  over(): boolean;
  /** Ends all of it at once, without a click. */
  stop(): void;
}

/** `origin`: the context's frame at which the song's first frame is heard, or would have been. `from`: where Play began. */
interface Timeline { origin: number; from: number; frames: number; loop: Span | null }

/** The song is longer or shorter than the one that plays, so it cannot take over in its place. */
export class OtherTimeline extends Error {}

/** The song was not ready in time to begin where it was to. */
export class RanLate extends Error {}

/** A tail is over once it stayed under this level for as long; none rings longer than the last. */
const [TAIL_FLOOR_DB, TAIL_QUIET_MS, TAIL_MOST_MS, TAIL_STEP_MS] = [-90, 1000, 20_000, 100];

/** Play begins when the parts of its first seconds are made. The others are made while it plays, this long before their turn. */
const [FIRST_SECONDS, AHEAD_SECONDS] = [2, 20];

/** A stretch of the song in frames, `start` in it and `end` not. */
interface Span { start: number; end: number }
/** One pass over the song or over the loop: the frames `start` to `end` are heard `shift` frames later than in the song. */
interface Pass extends Span { shift: number }
interface Turn { part: SongPart; pass: Pass; at: number }

/** The loop's bounds in whole frames inside the song, or null when nothing is left of it. */
export function loopSpan(loop: { startBeat: number; endBeat: number }, bpm: number, sampleRate: number, frames: number): Span | null {
  const at = (beat: number): number => Math.min(frames, Math.max(0, Math.round((beat * 60 * sampleRate) / bpm)));
  const span = { start: at(loop.startBeat), end: at(loop.endBeat) };
  return span.end > span.start ? span : null;
}

/**
 * `loop`, in quarter notes, repeats once the playhead gets to its end. A Play from behind it goes on to the end of the song.
 * `before` is the same song as it was before a change: it plays on until this one is made, then this one goes on in its place.
 */
export async function playArrangement(
  engine: BrowserAudioEngine, project: BrowserProjectState, catalog: SceneCatalog, bpm: number,
  fromSeconds: number, signal: AbortSignal, ended: () => void, lacking: (what: string) => void,
  loop: { startBeat: number; endBeat: number } | null = null, before: ArrangementPlayback | null = null,
  wanted: () => boolean = () => false,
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
  const from = before?.timeline.from ?? (requested >= total ? 0 : requested);
  const asked = loop && loopSpan(loop, bpm, sampleRate, total);
  const again = asked && from < asked.end ? asked : null;
  if (before) {
    const { frames, loop: was } = before.timeline;
    if (frames !== total || was?.start !== again?.start || was?.end !== again?.end) throw new OtherTimeline('The song has another length now.');
  }

  const bus = ctx.createGain();
  const splitter = ctx.createChannelSplitter(2);
  const left = tap(ctx), right = tap(ctx);
  bus.connect(splitter);
  splitter.connect(left, 0);
  splitter.connect(right, 1);

  // The passes of a short loop are many: fewer of them wait in the graph.
  const ahead = sampleRate * (again ? Math.max(5, Math.min(AHEAD_SECONDS, (2 * (again.end - again.start)) / sampleRate)) : AHEAD_SECONDS);
  /** What is still to come, in order, and the parts in the graph now, each with the frame at which its last pass is over. */
  const parts = songParts(plan);
  const waiting: Turn[] = [];
  const playing = new Set<{ part: SongPart; mix: SongMix; until: number }>();
  let next: Pass | null = { start: from, end: again?.end ?? total, shift: 0 };
  /** How far the one before has come, in frames since the song's first. */
  const come = (): number => (before ? Math.round(ctx.currentTime * sampleRate) - before.timeline.origin : from);
  if (before) {
    const heard = come();
    if (again && heard >= again.end) {
      const round = again.end - again.start;
      next = { ...again, shift: (Math.floor((heard - again.end) / round) + 1) * round };
    }
    next.start = Math.max(next.start, heard - next.shift);
  }
  /** Line up the passes that begin before `until`. */
  const lineUp = (until: number): void => {
    while (next && next.start + next.shift < until) {
      const pass: Pass = next;
      waiting.push(...parts.filter((part) => part.end > pass.start && part.start < pass.end)
        .map((part) => ({ part, pass, at: Math.max(part.start, pass.start) + pass.shift })).sort((a, b) => a.at - b.at));
      next = again && { ...again, shift: pass.end + pass.shift - again.start };
    }
  };
  let silent: ReadonlySet<string> | null = null;
  let withoutLevels = false;
  const missing = new Map<string, TrackNotMade>();
  const making = new AbortController();
  const aborted = (): boolean => signal.aborted || making.signal.aborted;
  const lacks = (error: TrackNotMade): void => { missing.set(error.track.id, error); };
  /** The frame of the context at which the song's first frame is heard; null until the first parts are made. */
  let origin: number | null = null;
  /** The context's frame at which this one takes over from the one before. */
  let across: number | undefined;
  const now = (): number => Math.ceil((ctx.currentTime + 0.05) * sampleRate);
  /** Every sound whose turn is before this frame of the context is in the graph. */
  const reach = (): number => ctx.currentTime * sampleRate + ahead;

  /** Put a part's sound in the graph. Late, it joins where the song is by now. */
  const put = async ({ part, pass }: Turn): Promise<(() => void) | null> => {
    const until = Math.min(part.end, pass.end) + pass.shift;
    // In a loop a part is there already: its effects ring on into the next pass.
    let entry = [...playing].find((one) => one.part === part);
    if (!entry) {
      const layers = await makePart(plan, part, { signal: making.signal, turn: origin === null && !before ? 'first' : 'soon' }, lacks);
      signal.throwIfAborted();
      if (!layers.length) return null;
      entry = { part, mix: mixSong(ctx, bus, plan, layers), until };
      playing.add(entry);
      if (silent) entry.mix.mix(silent);
      if (withoutLevels) entry.mix.sceneLevels(true);
      await entry.mix.ready();
    }
    entry.until = Math.max(entry.until, until);
    const { mix } = entry;
    return () => {
      if (origin === null || aborted()) return;
      // What its effects hold back is taken off, so every part is heard in its place.
      const own = origin + pass.shift - Math.round(mix.latency * sampleRate);
      const at = across === undefined ? undefined : across - Math.round(mix.latency * sampleRate);
      mix.start(own, Math.max(pass.start, (at !== undefined && now() <= at ? at : now()) - own), again ? pass.end : undefined, at, reach());
    };
  };
  const clear = (all: boolean): void => {
    for (const entry of playing) {
      const over = origin !== null && ctx.currentTime * sampleRate > origin + entry.until + RING_SECONDS * sampleRate;
      if (!all && !over) continue;
      entry.mix.close();
      playing.delete(entry);
    }
  };
  /** Make what begins before `until`, one after the other. */
  const make = async (until: number): Promise<(() => void)[]> => {
    const starts: (() => void)[] = [];
    lineUp(until);
    while (waiting.length > 0 && waiting[0].at < until) {
      const start = await put(waiting.shift()!);
      signal.throwIfAborted();
      if (start) starts.push(start);
    }
    return starts;
  };

  let last: ConstantSourceNode | null = null;
  let wake: ConstantSourceNode | null = null;
  /** The song played to its end: what its last notes still sound is heard. */
  let over = false;
  const endMaking = (): void => {
    making.abort();
    if (wake) wake.onended = null;
    wake?.stop();
    wake = null;
    // An audio-clock completion event includes trailing silence and never
    // drives note timing or retriggers a layer.
    if (!last) return;
    last.onended = null;
    last.stop();
    last = null;
  };
  const cutNotes = (): void => {
    if (!over) for (const { mix } of playing) mix.endNotes();
    endMaking();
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
    let starts = await make(come() + FIRST_SECONDS * sampleRate);
    // Making them took its time, and the song has gone on: what it needs next must be here too.
    while (before && waiting.length + (next ? 1 : 0) > 0) {
      const until = come() + FIRST_SECONDS * sampleRate;
      lineUp(until);
      if (!waiting.length || waiting[0].at >= until) break;
      starts.push(...await make(until));
    }
    // A song that begins with nothing that can be heard here still says so at once when that is all there is.
    if (!starts.length && !waiting.length && (!again || missing.size > 0)) throw [...missing.values()][0] ?? Error('Add notes to an arranged layer before playing.');
    signal.throwIfAborted();
    told = missing.size;
    if (before) {
      origin = before.timeline.origin;
      across = now() + Math.ceil(2 * MOST_LATENCY_SECONDS * sampleRate);
    } else origin = now() + Math.ceil(MOST_LATENCY_SECONDS * sampleRate) - from;
    for (const start of starts) start();
    starts = [];
    if (!again) {
      last = ctx.createConstantSource();
      last.offset.value = 0;
      last.connect(bus);
      last.onended = () => { over = true; ended(); };
      last.start((across ?? origin + from) / sampleRate);
      last.stop((origin + total) / sampleRate);
    }
    const late = across === undefined ? origin + from : across - MOST_LATENCY_SECONDS * sampleRate;
    if (ctx.currentTime * sampleRate > late) throw new RanLate('Arrangement preparation ran late. Try Play again.');
    bus.connect(out);
    if (across !== undefined) before?.leave(across, wanted);
  } catch (error) {
    stop();
    throw error;
  }

  let busy = false;
  let toldLate = false;
  const follow = async (): Promise<void> => {
    clear(false);
    if (aborted() || origin === null) return;
    for (const { mix } of playing) mix.more(reach());
    if (busy) return;
    busy = true;
    try {
      const until = ctx.currentTime * sampleRate - origin + ahead;
      lineUp(until);
      while (waiting.length > 0 && waiting[0].at < until) {
        const { at } = waiting[0];
        const starts = await make(at + 1);
        // Silence without a word looks like a fault of the song.
        if (!toldLate && starts.length > 0 && ctx.currentTime * sampleRate > origin + at) {
          toldLate = true;
          lacking('This computer makes the sound of the next scene more slowly than the song plays, so its beginning is silent. Fewer tracks in a scene help. An exported file has all of the song.');
        }
        for (const start of starts) start();
      }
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
  const position = (): number => {
    const heard = Math.max(from, Math.round(ctx.currentTime * sampleRate) - heardFrom);
    const place = again && heard >= again.end ? again.start + ((heard - again.end) % (again.end - again.start)) : Math.min(total, heard);
    return place / sampleRate;
  };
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
  const sceneLevels = (without: boolean): void => {
    withoutLevels = without;
    for (const one of playing) one.mix.sceneLevels(without);
  };
  const ringOut = (wanted: () => boolean): void => {
    clearInterval(ringing);
    const since = performance.now();
    let loud = since;
    ringing = setInterval(() => {
      const now = performance.now();
      if (Math.max(peak(left), peak(right)) > TAIL_FLOOR_DB) loud = now;
      if (!wanted() || now - loud > TAIL_QUIET_MS || now - since > TAIL_MOST_MS) stop();
    }, TAIL_STEP_MS);
  };
  const end = (wanted: () => boolean): void => {
    cutNotes();
    ringOut(wanted);
  };
  const leave = (frame: number, wanted: () => boolean): void => {
    endMaking();
    for (const { mix } of playing) mix.leave(frame - Math.round(mix.latency * sampleRate));
    ringOut(wanted);
  };
  const setLevels = (project: BrowserProjectState, tracks: readonly BrowserPluginTrack[]): void => {
    plan.project = project;
    const byId = new Map(tracks.map((track) => [track.id, track]));
    // The parts still to be made share these.
    for (const { track } of plan.layers) {
      const { volume, pan, meta } = byId.get(track.id) ?? track;
      Object.assign(track, { volume, pan, meta: { ...track.meta, fx: meta?.fx } });
    }
    for (const one of playing) one.mix.levels();
  };
  const timeline: Timeline = { origin: heardFrom, from, frames: total, loop: again };
  const notice = [...missing.values()].slice(0, told).map((one) => one.message).join(' ') || undefined;
  return { notice, position, levels, mix, sceneLevels, setLevels, timeline, leave, end, over: () => stopped, stop };
}
