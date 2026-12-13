/**
 * The phone's player (S-198, D-081 point 9): the plan's voices through Web
 * Audio. A tick (every TICK_MS) schedules what starts in the next LOOK_S of
 * playback, sample-exact, one AudioBufferSourceNode per voice part:
 *
 *   source → voice gain (static gain × the run's envelope, ramped point to
 *   point) → track gain (0 when the row is muted / soloed out / silenced in
 *   Compose — changes in ~5 ms, nothing rescheduled) → master → speakers.
 *
 * Time: a monotonic play clock q (frames since play / seek) maps to the
 * timeline through the loop (wrapping at its end); every wrap and every
 * (re)start also picks up the voices already sounding there, cut to start
 * mid-way. An edit or a seek replans and reschedules from the playhead. Only
 * stems near the playhead are decoded (StemCache pins them; the cap evicts the
 * rest); a voice whose stem isn't decoded yet is skipped, and the stem loads.
 *
 * The context is injected (a fake in tests). Created at the stems' rate and
 * resumed from a tap (iOS needs both); a hidden page (background, lock)
 * pauses, and the state says why.
 */
import { envelopeAt, liveVoices, voicesBetween, type LivePlan, type Voice } from './plan';
import type { StemCache, PcmBuffer } from './stemCache';
import { TreatmentCache } from './treatments';

export const LOOK_S = 1.0;
export const TICK_MS = 50;
/** How far ahead stems are decoded and kept (seconds of playback). */
export const PRELOAD_S = 20;
const START_LATENCY_S = 0.06;

/** The slice of AudioContext the engine uses (a real one satisfies it). */
export interface AudioContextLike {
  readonly currentTime: number;
  readonly sampleRate: number;
  readonly state: string;
  readonly destination: unknown;
  resume(): Promise<void>;
  suspend(): Promise<void>;
  createGain(): GainLike;
  createBufferSource(): SourceLike;
  createBuffer(channels: number, length: number, sampleRate: number): PcmBuffer & { copyToChannel?(data: Float32Array, channel: number): void };
  /** The artist's pan per row, where the platform has a stereo panner. */
  createStereoPanner?(): { pan: ParamLike; connect(target: unknown): unknown; disconnect(): unknown };
}
export interface ParamLike {
  value: number;
  setValueAtTime(value: number, time: number): unknown;
  linearRampToValueAtTime(value: number, time: number): unknown;
  setTargetAtTime(value: number, time: number, constant: number): unknown;
  cancelScheduledValues(time: number): unknown;
}
export interface GainLike {
  gain: ParamLike;
  connect(target: unknown): unknown;
  disconnect(): unknown;
}
export interface SourceLike {
  buffer: unknown;
  connect(target: unknown): unknown;
  disconnect(): unknown;
  start(when: number, offset?: number, duration?: number): void;
  stop(when?: number): void;
  onended: (() => void) | null;
}

export type LiveState = 'idle' | 'playing' | 'paused' | 'interrupted';

export interface LiveEngineDeps {
  context: AudioContextLike;
  stems: StemCache;
  /** The playhead, in timeline frames, each tick while playing (and on pause / seek). */
  onPosition?(frame: number): void;
  onState?(state: LiveState): void;
  /** A stem finished decoding (peaks, a repaint). */
  onStem?(hash: string, buffer: PcmBuffer): void;
  /** Timers (injected in tests). */
  setInterval?(fn: () => void, ms: number): unknown;
  clearInterval?(handle: unknown): void;
}

interface Active {
  source: SourceLike;
  gain: GainLike;
}

export class LiveEngine {
  private plan: LivePlan | null = null;
  private voices: Voice[] = [];
  private signature = '';
  private loop: { start: number; end: number } | null = null;
  private readonly master: GainLike;
  private readonly tracks = new Map<string, GainLike>();
  private readonly treatments = new TreatmentCache();
  /** Rendered treatment outputs as context buffers, by job key + output. */
  private readonly treatmentBuffers = new Map<string, PcmBuffer>();
  private readonly active = new Set<Active>();
  private timer: unknown = null;
  private stateValue: LiveState = 'idle';
  // The play clock: at context time t0 the timeline was at frame0; q frames have been scheduled since.
  private t0 = 0;
  private frame0 = 0;
  private scheduledQ = 0;
  /** The next window starts mid-way (a start, a seek, a loop wrap): voices already sounding join in. */
  private joinNext = true;
  private pausedAt = 0;

  constructor(private readonly deps: LiveEngineDeps) {
    this.master = deps.context.createGain();
    this.master.connect(deps.context.destination);
  }

  get state(): LiveState {
    return this.stateValue;
  }

  private setState(state: LiveState): void {
    if (state === this.stateValue) return;
    this.stateValue = state;
    this.deps.onState?.(state);
  }

  get sampleRate(): number {
    return this.deps.context.sampleRate;
  }

  /** A new plan (an edit, a sync): silences apply at once; while playing, everything reschedules from the playhead. */
  setPlan(plan: LivePlan): void {
    const voices = liveVoices(plan);
    const signature = voices.map((v) => `${v.id}:${v.startFrame}:${v.lengthFrames}:${v.offsetFrame}:${v.gain}`).join('|');
    const same = signature === this.signature;
    this.plan = plan;
    this.voices = voices;
    this.signature = signature;
    this.applySilence();
    // Only the silences changed (M / S, Compose — the blocks are identical): the track gains moved; nothing reschedules.
    if (same) return;
    if (this.stateValue === 'playing') this.restart(this.position());
    else this.preload(this.pausedAt);
  }

  /** The loop ([start, end) timeline frames) or none. */
  setLoop(loop: { start: number; end: number } | null): void {
    const same = loop?.start === this.loop?.start && loop?.end === this.loop?.end;
    if (same) return;
    const at = this.position();
    this.loop = loop && loop.end > loop.start ? loop : null;
    // Setting a loop moves playback into it (as the mix player does).
    if (this.stateValue === 'playing') this.restart(at);
    else if (this.loop && (this.pausedAt < this.loop.start || this.pausedAt >= this.loop.end)) {
      this.pausedAt = this.loop.start;
      this.deps.onPosition?.(this.pausedAt);
    }
  }

  /** Where the playhead is (timeline frames). */
  position(): number {
    if (this.stateValue !== 'playing') return this.pausedAt;
    const q = Math.max(0, (this.deps.context.currentTime - this.t0) * this.sampleRate);
    return this.frameAt(q);
  }

  /** From a tap (iOS unlocks the context only inside a gesture). */
  async play(fromFrame?: number): Promise<void> {
    if (this.deps.context.state !== 'running') await this.deps.context.resume();
    this.restart(fromFrame ?? this.pausedAt);
    this.setState('playing');
    if (this.timer === null) this.timer = (this.deps.setInterval ?? setInterval)(() => this.tick(), TICK_MS);
    this.tick(); // the first second, now
  }

  pause(reason: 'paused' | 'interrupted' = 'paused'): void {
    if (this.stateValue !== 'playing') {
      if (reason === 'interrupted' && this.stateValue === 'idle') return;
      return;
    }
    this.pausedAt = this.position();
    this.stopAll();
    if (this.timer !== null) (this.deps.clearInterval ?? clearInterval)(this.timer as ReturnType<typeof setInterval>);
    this.timer = null;
    this.setState(reason);
    this.deps.onPosition?.(this.pausedAt);
  }

  seek(frame: number): void {
    const to = Math.max(0, Math.min(frame, this.plan?.totalFrames ?? frame));
    if (this.stateValue === 'playing') this.restart(to);
    else {
      this.pausedAt = to;
      this.preload(to);
      this.deps.onPosition?.(to);
    }
  }

  /** A row's gain right now (1 heard, 0 silenced) — for a host's diagnostics and the e2e harness. */
  trackGainValue(trackId: string): number | null {
    return this.tracks.get(trackId)?.gain.value ?? null;
  }

  dispose(): void {
    this.pause();
    this.master.disconnect();
  }

  /** One scheduling pass (the timer calls it; tests call it directly). */
  tick(): void {
    if (this.stateValue !== 'playing' || !this.plan) return;
    const sr = this.sampleRate;
    const nowQ = Math.max(0, (this.deps.context.currentTime - this.t0) * sr);
    const position = this.frameAt(nowQ);
    if (!this.loop && position >= this.plan.totalFrames) {
      this.pause();
      this.pausedAt = this.plan.totalFrames;
      this.deps.onPosition?.(this.pausedAt);
      return;
    }
    this.deps.onPosition?.(position);
    const target = nowQ + LOOK_S * sr;
    let guard = 0;
    while (this.scheduledQ < target && guard++ < 64) {
      const from = this.frameAt(this.scheduledQ);
      const stop = this.loop && from >= this.loop.start && from < this.loop.end ? this.loop.end : Infinity;
      const end = Math.min(stop, from + (target - this.scheduledQ), this.plan.totalFrames + 1);
      if (end <= from) break;
      this.scheduleWindow(from, end, this.t0 + this.scheduledQ / sr, this.joinNext);
      this.joinNext = false;
      this.scheduledQ += end - from;
      if (end === stop) this.joinNext = true; // wrapped: the loop start's sounding voices join
    }
    this.preload(position);
  }

  // --- internals ---------------------------------------------------------------------

  private restart(frame: number): void {
    this.stopAll();
    // Outside an active loop: into it, from its start.
    const into = this.loop && (frame < this.loop.start || frame >= this.loop.end) ? this.loop.start : frame;
    this.frame0 = Math.max(0, into);
    this.t0 = this.deps.context.currentTime + START_LATENCY_S;
    this.scheduledQ = 0;
    this.joinNext = true;
    this.pausedAt = this.frame0;
    this.preload(this.frame0);
    if (this.stateValue === 'playing' || this.timer !== null) this.tick();
  }

  /** Timeline frame at play-clock frame q (wrapping through the loop). */
  private frameAt(q: number): number {
    const f = this.frame0 + q;
    const loop = this.loop;
    if (!loop || this.frame0 >= loop.end || this.frame0 < loop.start || f < loop.end) return f;
    const span = loop.end - loop.start;
    return loop.start + ((f - loop.end) % span);
  }

  /** Voices starting in [from, to) — plus, when joining, those already sounding at `from` — at context time `at` for `from`. */
  private scheduleWindow(from: number, to: number, at: number, join: boolean): void {
    const sr = this.sampleRate;
    const loopEnd = this.loop && from >= this.loop.start && from < this.loop.end ? this.loop.end : Infinity;
    for (const voice of voicesBetween(this.voices, from, to)) {
      const starts = voice.startFrame >= from;
      if (!starts && !join) continue;
      const begin = Math.max(voice.startFrame, from);
      const finish = Math.min(voice.startFrame + voice.lengthFrames, loopEnd);
      if (finish <= begin) continue;
      const buffer = this.bufferFor(voice);
      if (!buffer) continue;
      const offset = voice.offsetFrame + (begin - voice.startFrame);
      if (offset >= buffer.length) continue;
      const when = at + (begin - from) / sr;
      const duration = Math.min(finish - begin, buffer.length - offset) / sr;
      this.start(voice, buffer, when, offset / sr, duration, begin, finish);
    }
  }

  private start(voice: Voice, buffer: unknown, when: number, offset: number, duration: number, begin: number, finish: number): void {
    const ctx = this.deps.context;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    const gain = ctx.createGain();
    const env = voice.envelope;
    if (env && env.length > 0) {
      const sr = this.sampleRate;
      gain.gain.setValueAtTime(voice.gain * envelopeAt(env, begin), when);
      for (const p of env) if (p.frame > begin && p.frame < finish) gain.gain.linearRampToValueAtTime(voice.gain * p.gain, when + (p.frame - begin) / sr);
      gain.gain.linearRampToValueAtTime(voice.gain * envelopeAt(env, finish), when + (finish - begin) / sr);
    } else {
      gain.gain.value = voice.gain;
    }
    source.connect(gain);
    gain.connect(this.trackGain(voice.trackId));
    const active: Active = { source, gain };
    source.onended = () => {
      this.active.delete(active);
      gain.disconnect();
    };
    this.active.add(active);
    source.start(Math.max(when, ctx.currentTime), offset, duration);
  }

  private stopAll(): void {
    for (const a of this.active) {
      a.source.onended = null;
      try {
        a.source.stop();
      } catch {
        // never started, or already stopped
      }
      a.gain.disconnect();
    }
    this.active.clear();
  }

  private trackGain(trackId: string | undefined): GainLike {
    const key = trackId ?? '';
    let node = this.tracks.get(key);
    if (!node) {
      node = this.deps.context.createGain();
      node.gain.value = trackId && this.plan?.silent.has(trackId as never) ? 0 : 1;
      const pan = trackId ? this.plan?.pan[trackId as never] : undefined;
      const panner = pan !== undefined && this.deps.context.createStereoPanner ? this.deps.context.createStereoPanner() : null;
      if (panner) {
        panner.pan.value = pan!;
        node.connect(panner);
        panner.connect(this.master);
      } else node.connect(this.master);
      this.tracks.set(key, node);
    }
    return node;
  }

  /** Mute / solo / Compose silences: the track gains move in ~5 ms; nothing reschedules. */
  private applySilence(): void {
    const now = this.deps.context.currentTime;
    // Every row has its gain from the start, so a mute holds even before its first note.
    for (const layer of this.plan?.geometry.layers ?? []) if (layer.trackId) this.trackGain(layer.trackId);
    for (const [trackId, node] of this.tracks) {
      const target = trackId && this.plan?.silent.has(trackId as never) ? 0 : 1;
      node.gain.cancelScheduledValues(now);
      node.gain.setTargetAtTime(target, now, 0.005);
    }
  }

  /** A voice's audio, if it's ready: the decoded stem, or the treatment's rendered output. */
  private bufferFor(voice: Voice): PcmBuffer | null {
    if (voice.hash) return this.deps.stems.get(voice.hash) ?? null;
    if (!voice.job || !voice.output || !this.plan) return null;
    const job = this.plan.geometry.treatments?.find((j) => j.key === voice.job);
    const hash = job ? this.plan.hashOf[job.stemRef] : undefined;
    const stem = hash ? this.deps.stems.get(hash) : undefined;
    if (!job || !stem) return null;
    const key = `${job.key}|${voice.output}`;
    const ready = this.treatmentBuffers.get(key);
    if (ready) return ready;
    const channels = this.treatments.render(job, stem).get(voice.output);
    if (!channels || channels[0].length === 0) return null;
    const buffer = this.deps.context.createBuffer(channels.length, channels[0].length, stem.sampleRate);
    channels.forEach((data, ch) => (buffer.copyToChannel ? buffer.copyToChannel(data, ch) : buffer.getChannelData(ch).set(data)));
    this.treatmentBuffers.set(key, buffer);
    if (this.treatmentBuffers.size > 256) this.treatmentBuffers.delete(this.treatmentBuffers.keys().next().value as string);
    return buffer;
  }

  /** Decode (and pin) the stems the next PRELOAD_S of playback needs; the cache evicts the rest. */
  private preload(frame: number): void {
    if (!this.plan) return;
    const sr = this.sampleRate;
    const span = PRELOAD_S * sr;
    const windows = this.loop && frame >= this.loop.start && frame < this.loop.end
      ? [{ from: this.loop.start, to: this.loop.end }]
      : [{ from: frame, to: frame + span }];
    const need = new Set<string>();
    for (const w of windows) {
      for (const v of voicesBetween(this.voices, w.from, w.to)) {
        if (v.hash) need.add(v.hash);
        else if (v.job) {
          const job = this.plan.geometry.treatments?.find((j) => j.key === v.job);
          const hash = job ? this.plan.hashOf[job.stemRef] : undefined;
          if (hash) need.add(hash);
        }
      }
    }
    this.deps.stems.pin(need);
    for (const hash of need) {
      if (this.deps.stems.has(hash)) continue;
      void this.deps.stems.load(hash).then((buffer) => {
        if (buffer) this.deps.onStem?.(hash, buffer);
      });
    }
  }
}
