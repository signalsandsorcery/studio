/**
 * The arrangement editor's playhead (S-061): a `PositionStore` in BEATS
 * (quarter notes from song start) that the shared ArrangerTimeline paints
 * without a React render per frame.
 *
 * While playing, a requestAnimationFrame loop extrapolates at the project tempo
 * (wrapping at the ruler loop's end). S-217 (D-092): it keeps in step with the
 * audio even when the machine is loaded:
 *  - `report` (play / stop / seek, a fresh view) is authoritative: it anchors;
 *  - `observe` (the ~15 Hz `arrangementLevels` stream) is advisory — under load
 *    those events arrive late and in bursts, and an event BEHIND the playhead is
 *    most likely stale, so it's ignored (the resync read catches a real lag);
 *    one at or ahead of it corrects;
 *  - `resync` reads the engine's REAL position (one read at a time, never piled
 *    up; half its round trip added): every ~0.75 s while playing, and on demand
 *    (window focus / visibility, a long frame gap). A read only counts when its
 *    error exceeds its own uncertainty, and replies older than the last anchor
 *    are dropped. S-228 (D-095): the periodic read is skipped while the stream
 *    itself agrees — an event at or ahead of the playhead arrived < 0.75 s ago.
 *    An event BEHIND it never counts (that is exactly the case the read decides).
 * Corrections over 50 ms snap; smaller ones glide over 300 ms.
 */
import type { PositionStore } from '@signalsandsorcery/arranger-ui';

export interface ArrangementPlayheadStore extends PositionStore {
  /** Authoritative: the position is this (seconds) — play / stop / seek. */
  report(positionSeconds: number): void;
  /** Advisory: the engine's level stream said this (it may arrive late). */
  observe(positionSeconds: number): void;
  setPlaying(playing: boolean): void;
  /**
   * S-245: the engine's audio really started moving here (its `transportAdvancing`): anchor exactly
   * there and start the line — the moment the sound starts, not the IPC reply (40–107 ms early). The line
   * holds at `fromSeconds`, where the sound began, until that is heard.
   */
  startAt(positionSeconds: number, fromSeconds?: number): void;
  /**
   * S-245: the device's output delay (seconds): while playing the line shows the HEARD position, this
   * much behind the engine's processing position (never before where play / a seek started). 0 = none.
   */
  setLatency(seconds: number): void;
  setBpm(bpm: number): void;
  /** The ruler loop (beats), or null: the extrapolation wraps at its end like the engine. */
  setLoop(loop: { startBeat: number; endBeat: number } | null): void;
  /** Read the engine's real position now (skipped while a read is in flight). */
  resync(): Promise<void>;
  /** Stop the animation loop, the resync timer, and drop listeners. */
  dispose(): void;
}

export interface PlayheadClock {
  now(): number;
  requestFrame(cb: () => void): number;
  cancelFrame(handle: number): void;
  /** Absent: no periodic resync (tests drive `resync` themselves). */
  setTimer?(cb: () => void, ms: number): number;
  clearTimer?(handle: number): void;
}

/** The engine's real position, read for a resync. */
export type PlayheadRead = () => Promise<{ positionSeconds: number; playing: boolean } | null>;

/** Corrections above this snap; smaller ones glide (seconds). */
export const PLAYHEAD_SNAP_SECONDS = 0.05;
/** A glide spreads its correction over this long. */
export const PLAYHEAD_GLIDE_MS = 300;
/** While playing, the engine position is read this often. */
export const PLAYHEAD_RESYNC_MS = 750;
/** A frame this late (the renderer stalled): resync now. */
export const PLAYHEAD_FRAME_GAP_MS = 250;
/** After an authoritative anchor (a seek), stream events are ignored this long (they predate it). */
export const PLAYHEAD_ANCHOR_QUIET_MS = 300;
/** S-228: a stream event that agreed this recently makes the periodic engine read unnecessary. */
export const PLAYHEAD_STREAM_FRESH_MS = 750;

const browserClock: PlayheadClock = {
  now: (): number => performance.now(),
  requestFrame: (cb: () => void): number => requestAnimationFrame(() => cb()),
  cancelFrame: (handle: number): void => cancelAnimationFrame(handle),
  setTimer: (cb: () => void, ms: number): number => window.setTimeout(cb, ms),
  clearTimer: (handle: number): void => window.clearTimeout(handle),
};

export function createPlayheadStore(initialBpm: number, clock: PlayheadClock = browserClock, read?: PlayheadRead): ArrangementPlayheadStore {
  let bpm = initialBpm > 0 ? initialBpm : 120;
  let anchorSeconds = 0;
  let anchorAt = clock.now();
  /** The glide still to absorb (seconds; 0 = none) and when it started. */
  let glideAmount = 0;
  let glideStart = 0;
  let playing = false;
  let loop: { start: number; end: number } | null = null; // seconds
  let loopBeats: { startBeat: number; endBeat: number } | null = null;
  let frame: number | null = null;
  let lastFrameAt = clock.now();
  let timer: number | null = null;
  let reading = false;
  /** Bumped by every authoritative anchor: a read sent before it is stale. */
  let generation = 0;
  let anchoredAt = Number.NEGATIVE_INFINITY;
  /** S-228: when a stream event last agreed with the playhead (at or ahead of it). */
  let streamAgreedAt = Number.NEGATIVE_INFINITY;
  let disposed = false;
  /** S-245: the heard delay (seconds) and the position the current run started from (the line holds there until heard). */
  let latency = 0;
  let heardFloor = 0;
  const listeners = new Set<(beat: number) => void>();

  const pending = (t: number): number => (glideAmount === 0 ? 0 : glideAmount * (1 - Math.min(1, (t - glideStart) / PLAYHEAD_GLIDE_MS)));
  /** Wrap a position at the ruler loop's end, as the engine does (only once inside it). */
  const wrap = (s: number): number => {
    if (!loop || s < loop.end || anchorSeconds >= loop.end) return s;
    const span = loop.end - loop.start;
    return span > 0 ? loop.start + ((s - loop.start) % span) : s;
  };
  const seconds = (): number => {
    const t = clock.now();
    return playing ? wrap(anchorSeconds + (t - anchorAt) / 1000 + pending(t)) : anchorSeconds + pending(t);
  };
  /**
   * S-245: what is HEARD now — the processing position less the output delay, while playing; it holds at
   * the run's start until that delay has passed (no line before the sound), and wraps at the loop end only
   * once the heard position gets there. Stopped: the true position. Corrections compare raw positions.
   */
  const heardSeconds = (): number => {
    if (!playing || latency <= 0) return seconds();
    const t = clock.now();
    const unwrapped = anchorSeconds + (t - anchorAt) / 1000 + pending(t) - latency;
    return unwrapped < heardFloor ? heardFloor : wrap(unwrapped);
  };
  const beat = (): number => (heardSeconds() * bpm) / 60;
  const emit = (): void => {
    const b = beat();
    for (const listener of listeners) listener(b);
  };
  /** Anchor exactly here (no glide). */
  const anchor = (s: number): void => {
    anchorSeconds = Math.max(0, s);
    anchorAt = clock.now();
    glideAmount = 0;
  };
  /**
   * Move the playhead by `err` seconds: snap when large, glide when small. `wrapTo` (S-224): the error
   * was folded across the loop's wrap — the engine already wrapped — so the playhead wraps too: it lands
   * on the reported position (never an anchor past the loop end, never a glide back across the loop).
   */
  const correct = (err: number, wrapTo: number | null = null): void => {
    if (wrapTo !== null) {
      anchor(wrapTo);
    } else if (Math.abs(err) > PLAYHEAD_SNAP_SECONDS) {
      anchor(seconds() + err);
    } else if (err !== 0) {
      const t = clock.now();
      const p = pending(t);
      const base = playing ? wrap(anchorSeconds + (t - anchorAt) / 1000) : anchorSeconds;
      anchorSeconds = Math.max(0, base + err); // re-based at now, on the target
      anchorAt = t;
      glideAmount = p - err; // the shown position doesn't move this instant
      glideStart = t;
    }
    emit();
  };
  /**
   * The error of a reported position against the shown one; across a loop wrap, the short way — but
   * only when BOTH are inside the loop. S-224 (D-096): a playhead rolling in from before the loop (or
   * playing past its end) is compared linearly; folding there flipped a 2-bar error into the wrong
   * direction, or zeroed a whole loop's, and the playhead looped out of step with the audio.
   */
  const errorOf = (s: number): { err: number; wrapTo: number | null } => {
    const shown = seconds();
    const err = s - shown;
    const range = loop;
    if (range && playing) {
      const span = range.end - range.start;
      const inside = (x: number): boolean => x >= range.start && x < range.end;
      if (span > 0 && inside(s) && inside(shown) && Math.abs(err) > span / 2) return { err: err - Math.sign(err) * span, wrapTo: s };
    }
    return { err, wrapTo: null };
  };

  const schedule = (): void => {
    if (timer !== null || !playing || disposed || !read || !clock.setTimer) return;
    timer = clock.setTimer(() => {
      timer = null;
      // S-228: the stream agreed a moment ago — the playhead is where the engine says; skip this read.
      if (clock.now() - streamAgreedAt < PLAYHEAD_STREAM_FRESH_MS) {
        schedule();
        return;
      }
      void resync().finally(schedule);
    }, PLAYHEAD_RESYNC_MS);
  };
  const unschedule = (): void => {
    if (timer !== null) clock.clearTimer?.(timer);
    timer = null;
  };

  const resync = async (): Promise<void> => {
    if (!read || reading || disposed) return; // single-flight: never pile up
    reading = true;
    const gen = generation;
    const sentAt = clock.now();
    try {
      const pos = await read();
      if (!pos || disposed || gen !== generation || !Number.isFinite(pos.positionSeconds)) return;
      if (sentAt - anchoredAt < PLAYHEAD_ANCHOR_QUIET_MS) return; // may predate the engine applying a seek
      const rtt = clock.now() - sentAt;
      if (pos.playing !== playing) {
        // A playing / stopped event never reached us: the engine is the truth.
        setPlayingState(pos.playing);
        anchor(pos.playing ? pos.positionSeconds + rtt / 2000 : pos.positionSeconds);
        emit();
        return;
      }
      if (!playing) {
        if (Math.abs(pos.positionSeconds - anchorSeconds) > PLAYHEAD_SNAP_SECONDS) {
          anchor(pos.positionSeconds);
          emit();
        }
        return;
      }
      // The engine read happened somewhere inside the round trip: assume the middle.
      const { err, wrapTo } = errorOf(wrap(pos.positionSeconds + rtt / 2000));
      if (Math.abs(err) <= rtt / 2000 && Math.abs(err) > PLAYHEAD_SNAP_SECONDS) return; // within its own uncertainty
      correct(err, wrapTo);
    } catch {
      // a failed read changes nothing; the next one tries again
    } finally {
      reading = false;
    }
  };

  /** Start / stop the motion (the frame loop and the resync timer); the anchor is the caller's. */
  const setPlayingState = (next: boolean): void => {
    playing = next;
    glideAmount = 0;
    if (!playing) {
      if (frame !== null) clock.cancelFrame(frame);
      frame = null;
      unschedule();
    } else {
      schedule();
      loopFrames();
    }
  };

  const tick = (): void => {
    frame = null;
    if (!playing) return;
    const t = clock.now();
    const gap = t - lastFrameAt;
    lastFrameAt = t;
    emit();
    frame = clock.requestFrame(tick);
    if (gap > PLAYHEAD_FRAME_GAP_MS) void resync(); // the renderer stalled: look at the engine
  };
  const loopFrames = (): void => {
    if (playing && frame === null && listeners.size > 0) {
      lastFrameAt = clock.now();
      frame = clock.requestFrame(tick);
    }
  };

  return {
    get: beat,
    subscribe(listener: (value: number) => void): () => void {
      listeners.add(listener);
      loopFrames();
      return (): void => {
        listeners.delete(listener);
      };
    },
    report(positionSeconds: number): void {
      if (!Number.isFinite(positionSeconds)) return;
      generation += 1;
      streamAgreedAt = Number.NEGATIVE_INFINITY;
      anchoredAt = clock.now();
      anchor(positionSeconds);
      heardFloor = anchorSeconds; // a seek: what is heard starts here, after the delay
      emit();
    },
    startAt(positionSeconds: number, fromSeconds: number = positionSeconds): void {
      if (!Number.isFinite(positionSeconds)) return;
      generation += 1;
      streamAgreedAt = Number.NEGATIVE_INFINITY;
      anchoredAt = clock.now();
      anchor(positionSeconds);
      heardFloor = Math.max(0, fromSeconds);
      if (!playing) setPlayingState(true);
      emit();
    },
    setLatency(next: number): void {
      latency = Number.isFinite(next) && next > 0 ? next : 0;
    },
    observe(positionSeconds: number): void {
      if (!Number.isFinite(positionSeconds)) return;
      if (!playing) return; // the stream only means anything while playing
      if (clock.now() - anchoredAt < PLAYHEAD_ANCHOR_QUIET_MS) return; // it predates the seek
      const { err, wrapTo } = errorOf(positionSeconds);
      if (err < -PLAYHEAD_SNAP_SECONDS) return; // behind: most likely late — the resync decides
      streamAgreedAt = clock.now();
      correct(err, wrapTo);
    },
    setPlaying(next: boolean): void {
      if (next === playing) return;
      anchorSeconds = seconds();
      anchorAt = clock.now();
      heardFloor = anchorSeconds;
      generation += 1;
      streamAgreedAt = Number.NEGATIVE_INFINITY;
      setPlayingState(next);
      emit();
      if (next) void resync(); // where the engine really starts
    },
    setBpm(next: number): void {
      if (next > 0 && next !== bpm) {
        anchorSeconds = seconds();
        anchorAt = clock.now();
        glideAmount = 0;
        bpm = next;
        if (loopBeats) loop = { start: (loopBeats.startBeat * 60) / bpm, end: (loopBeats.endBeat * 60) / bpm };
        emit();
      }
    },
    setLoop(next: { startBeat: number; endBeat: number } | null): void {
      loopBeats = next && next.endBeat > next.startBeat ? next : null;
      loop = loopBeats ? { start: (loopBeats.startBeat * 60) / bpm, end: (loopBeats.endBeat * 60) / bpm } : null;
    },
    resync,
    dispose(): void {
      disposed = true;
      if (frame !== null) clock.cancelFrame(frame);
      frame = null;
      unschedule();
      listeners.clear();
    },
  };
}
