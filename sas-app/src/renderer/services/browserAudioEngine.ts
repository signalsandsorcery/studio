// Browser-mode Web Audio API engine for S-1108 Phase 2.
// The production WASM build schedules complete clips on the audio render clock.
// The standalone build without Grimoire retains the original Web Audio preview path.
// synthesized drum one-shot voices (kick/snare/hat), stereo L/R RMS & peak metering,
// per-track volume/pan/mute/solo controls, and clean master mute/stop silence.

import type { BrowserMasterFxStore } from './browserMasterFx';
import { recordDiagnostic } from './browserDiagnostics';
import type { WebAudioContextLike } from './browserMasterFxAudio';
import {
  readMetronomePreference,
  scheduleMetronomeClick,
  toggleMetronomeState,
  writeMetronomePreference,
} from './browserMetronome';
import { fetchFxRackAhead, loadFxRack, prepareFxRack } from './browserFxRack';
import { BrowserNoteAudition } from './browserNoteAudition';
import { playWebSynthNote } from './browserPolySynth';
import { tryParseTimeSignature } from '../../shared/utils/time-signature';
import {
  beatAt, clipLoopBeats, grimoireReady, initGrimoire, launchGrimoireScene, usesGrimoire,
  type RenderAnchor, type SceneSnapshot,
} from './browserGrimoireControl';
import { BrowserSamplers, NothingToHear, type FailedVoice } from './browserGrimoireSampler';
import { BrowserAltRotor } from './browserAltRotor';
import { passStart, wrapsBetween, type LoopWrap, type TempoStretch } from './browserLoopWraps';
import { clipLength, shownBeat, windowNotes, type LoopWindow } from './browserLoopWindow';
import { trackAudioOf, type TrackAudio } from './browserSamples';
import { type BusClock, type BusShape, type KickTrack } from './browserBusShape';
import type { AnimationSpec } from '../../shared/types/plugin-sdk.types';
import { toAnimations } from '../../shared/audio/animations';
import { trackAnimations } from './browserAnimations';
import { sceneShapes } from './browserSceneMix';
import { lanePlaces, toVolumeLane } from '../../shared/sasplay/volume-lane';
import { BrowserMixer, withBus, type StereoDb } from './browserMixer';
import { rampGain } from './browserCoreFader';
import { toPanelFxChain } from './browserPanelFx';
import { getBrowserSampleBufferCache, playSample } from './browserSamplePlayer';
import { parseOwnSound } from '../../shared/audio/own-sounds';
import { readTrackAudio } from './browserSamples';
import {
  getWebSynthPresetById,
  resolveDefaultWebSynthPreset,
  type WebSynthPreset,
} from '../../shared/audio/webSynthPresets';
import { clampSceneBars } from '../../shared/utils/bars-clamp';
import { SLIDER_UNITY, sliderToGain } from '../../shared/utils/volume-conversion';
import { safeEngineBpm } from '../../shared/utils/bpm-clamp';
import { clampMidiPitch, normalizeMidiVelocityUnit } from '../../shared/utils/midi-clamp';
import { linearToDbFloored } from '../../shared/utils/db-linear';
import { CoreBallistics, coefficients } from './browserCoreMeter';
import { LoadWatch } from './browserLoadWatch';
import { isTempoInRange } from '../../shared/constants/tempo-range';

export interface BrowserMidiNoteInput {
  pitch?: number;
  note?: number;
  midi?: number;
  velocity?: number;
  vel?: number;
  startBeat?: number;
  start?: number;
  time?: number;
  durationBeats?: number;
  duration?: number;
  length?: number;
}

export interface NormalizedMidiNote {
  pitch: number;
  velocity: number;
  startBeat: number;
  durationBeats: number;
}

export interface TrackControlState {
  volume: number;
  pan: number;
  /** The track's own buttons. `muted` and `solo` are what the mix uses: these with the panel bus's added. */
  ownMuted?: boolean;
  ownSolo?: boolean;
  muted: boolean;
  solo: boolean;
  role?: string;
  pluginId?: string;
  presetId?: string;
  /** The group of alternatives the track is in, and its place there. One place plays per loop. */
  altGroupId?: string;
  altOrder?: number;
  midiNotes?: NormalizedMidiNote[];
  loopBeats?: number;
  /** The scene's loop markers, while they are set. */
  window?: LoopWindow;
  /** The track's volume curve. While it has one, the curve is its fader. */
  lane?: BusShape['lane'];
  /** The curve is a fade of Animate's, not one the musician drew. */
  fades?: true;
  /** A sample track plays this file of the browser's storage in place of notes; null when it names none. */
  audio?: TrackAudio | null;
}

type ActiveAudioSource = {
  stop?: (when?: number) => void;
  disconnect?: () => void;
  onended?: (() => void) | null;
};

export interface StereoLevels {
  left: number;
  right: number;
  peakLeft: number;
  peakRight: number;
  leftDb: number;
  rightDb: number;
  active: boolean;
}

export interface PluginTrackSnapshot {
  name?: string;
  id: string;
  pluginId?: string;
  sceneId?: string;
  role?: string | null;
  volume?: number;
  pan?: number;
  muted?: boolean;
  soloed?: boolean;
  solo?: boolean;
  altGroupId?: string | null;
  altGroupOrder?: number | null;
  contentType?: string;
  meta?: Record<string, unknown>;
  midiNotes?: BrowserMidiNoteInput[];
}

export interface PluginTrackSource {
  listAllTracks(): PluginTrackSnapshot[];
  listSceneTracks?(id: string): PluginTrackSnapshot[];
  get?(pluginId: string, key: string, sceneId?: string | null): unknown;
}

/** What the rotation of alternatives asks and tells. */
export interface AltRotationHost {
  isPinned(groupId: string): boolean;
  /** These tracks began or stopped waiting for their turn. */
  changed(trackIds: readonly string[]): void;
}

// A page in the background may run its timers once a second: turns are on the audio clock this far ahead.
const TURNS_AHEAD_SECONDS = 10;

export function normalizeMidiNotes(raw: unknown): NormalizedMidiNote[] {
  const arr = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { notes?: unknown[] }).notes)
      ? (raw as { notes: unknown[] }).notes
      : [];
  const out: NormalizedMidiNote[] = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const n = item as BrowserMidiNoteInput;
    const rawPitch = n.pitch ?? n.note ?? n.midi;
    if (typeof rawPitch !== 'number' || !Number.isFinite(rawPitch)) continue;
    const pitch = clampMidiPitch(rawPitch);

    const rawVel = n.velocity ?? n.vel;
    let velocity = 0.85;
    if (typeof rawVel === 'number' && Number.isFinite(rawVel)) {
      velocity = normalizeMidiVelocityUnit(rawVel);
    }

    const rawStart = n.startBeat ?? n.start ?? n.time;
    const startBeat = typeof rawStart === 'number' && Number.isFinite(rawStart) && rawStart >= 0 ? rawStart : 0;

    const rawDur = n.durationBeats ?? n.duration ?? n.length;
    const durationBeats = typeof rawDur === 'number' && Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 0.5;

    out.push({ pitch, velocity, startBeat, durationBeats });
  }
  return out;
}

/** What Play answers: on a failure the state and, unless the musician cancelled it, the words to show. */
export interface PlayResult {
  success: boolean;
  state: string;
  error?: string;
}

function errorWords(error: unknown): string {
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return text.trim() || 'the audio engine failed';
}

/** How long after Stop the voices are let go: the longest effect tail has rung out by then. */
const REST_AFTER_MS = 20_000;

/** A failed Play, with words for every state but `cancelled` (a newer Play or Stop superseded it: nothing to show). */
export function playFailure(state: 'unsupported' | 'engine-unavailable' | 'transport-unavailable', cause?: unknown): PlayResult {
  switch (state) {
    case 'unsupported':
      return { success: false, state, error: 'This browser cannot play audio (no Web Audio support).' };
    case 'engine-unavailable':
      return { success: false, state, error: `The audio engine did not load (${errorWords(cause)}). Check the connection and press Play again.` };
    case 'transport-unavailable':
      return { success: false, state, error: `The scene could not start: ${errorWords(cause)}.` };
  }
}

/** The key a track's sample was recorded at. A drum of the musician's own sounds the same on every key. */
function recordedKey(presetId: string | undefined, pitch: number): number {
  const own = parseOwnSound(presetId);
  return own ? own.root ?? pitch : 60;
}

/** Without the sampler, a track's own sound is decoded before its first note. Names the tracks whose file is gone. */
async function loadOwnSounds(ctx: AudioContext, tracks: ReadonlyMap<string, TrackControlState>): Promise<FailedVoice[]> {
  const failed: FailedVoice[] = [];
  await Promise.all([...tracks].map(async ([trackId, { presetId }]) => {
    const own = parseOwnSound(presetId);
    if (!own || !presetId || getBrowserSampleBufferCache().get(presetId)) return;
    try {
      await getBrowserSampleBufferCache().decode(ctx, presetId, await readTrackAudio({ sha256: own.sha256, storage: 'opfs' }));
    } catch (error) {
      failed.push({ trackId, error: errorWords(error) });
    }
  }));
  return failed;
}

const RATE_KEY = 'sas-web-sound-rate';

export class BrowserAudioEngine {
  /** Where a sample preview plays: into the master, past the scene's own fader. */
  public previewOutput(): AudioNode | null {
    return this.voiceBus;
  }

  public arrangementOutput(): AudioNode | null {
    return this.voiceBus;
  }

  private ctx: AudioContext | null = null;
  private voiceBus: GainNode | null = null;
  private masterPan: StereoPannerNode | null = null;
  private masterGain: GainNode | null = null;
  private masterOutTap: GainNode | null = null;
  private masterFxStore: BrowserMasterFxStore | null = null;
  private pluginStateStore: PluginTrackSource | null = null;
  private sampleBufferResolver: ((key: string) => AudioBuffer | null) | null = null;
  private readonly createAudioContext?: () => AudioContext | null;

  constructor(createAudioContext?: () => AudioContext | null) {
    this.createAudioContext = createAudioContext;
    this.samplers.onSoundsLoaded = () => this.refreshTransport();
  }
  private meterSplitter: ChannelSplitterNode | null = null;
  private analyserL: AnalyserNode | null = null;
  private analyserR: AnalyserNode | null = null;
  private bufL: Float32Array<ArrayBuffer> = new Float32Array(new ArrayBuffer(2048 * 4));
  private bufR: Float32Array<ArrayBuffer> = new Float32Array(new ArrayBuffer(2048 * 4));
  private noiseBuffer: AudioBuffer | null = null;

  private playing = false;
  private muted = false;
  private metronomeEnabled = readMetronomePreference();
  // Core's master is 0 dB (#682 item 05). The limiter after it is a separate question.
  private masterVolume = 1;
  private masterPanValue = 0;
  private bpm = 120;
  private beatsPerBar = 4;
  private positionBeats = 0;
  private nextStepTime = 0;
  private currentStep = 0;
  private timerId: ReturnType<typeof setInterval> | null = null;
  private lastPeakL = 0;
  private lastPeakR = 0;
  // Core's meter motion (cantrips ballistics), advanced by audio-clock time between reads.
  private readonly meter = new CoreBallistics(2);
  private lastMeterTime: number | null = null;

  private tracks = new Map<string, TrackControlState>();
  private samplers = new BrowserSamplers((id, source) => this.mixer.trackInsert(id, source));
  private mixer = new BrowserMixer();
  private transportVersion = 0;
  private chordProgression: string[] = [];
  private activeSources = new Map<ActiveAudioSource, ActiveAudioSource[]>();
  private activeChordSources = new Set<ActiveAudioSource>();
  private stateListeners = new Set<(state: { playing: boolean; bpm: number; positionBeats: number }) => void>();

  public contextNow(): AudioContext | null {
    return this.ctx;
  }

  /** The loudspeaker's rate. Before anything was pressed it is the one of the last visit, because asking for it makes a context. */
  public soundRate(): number {
    const last = this.ctx ? NaN : Number(localStorage.getItem(RATE_KEY) ?? NaN);
    return last >= 8000 && last <= 384_000 ? last : this.ensureContext()?.sampleRate ?? 48_000;
  }

  public ensureContext(): AudioContext | null {
    if (this.ctx && this.ctx.state === 'closed') {
      this.ctx = null;
      this.voiceBus = null;
      this.masterPan = null;
      this.masterGain = null;
      this.masterOutTap = null;
      this.meterSplitter = null;
      this.analyserL = null;
      this.analyserR = null;
      this.noiseBuffer = null;
    }
    if (!this.ctx) {
      let created: AudioContext | null = null;
      if (this.createAudioContext) {
        created = this.createAudioContext();
      } else if (typeof window !== 'undefined') {
        const AudioCtor =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (AudioCtor) created = new AudioCtor();
      }
      if (!created) return null;
      this.ctx = created;
      this.watchContextState(created);
      try { localStorage.setItem(RATE_KEY, String(created.sampleRate)); } catch { /* the next visit asks again */ }
      void this.load.attach(created).catch((error: unknown) => console.warn('[load watch]', error));
      this.voiceBus = this.ctx.createGain();
      this.voiceBus.gain.value = 1;
      this.masterPan = typeof this.ctx.createStereoPanner === 'function' ? this.ctx.createStereoPanner() : null;
      if (this.masterPan) {
        this.masterPan.pan.value = this.masterPanValue;
      }
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.muted ? 0 : this.masterVolume;

      // No master limiter (#682, Mac A's ruling 2026-12-22): Core has none, and the DynamicsCompressorNode added
      // +0.68 dB makeup gain at every level without stopping clipping. Loudness protection, if wanted, is a Core
      // master insert both hosts run, so it is in the export too.

      const splitter = this.ctx.createChannelSplitter(2);
      this.meterSplitter = splitter;
      this.analyserL = this.ctx.createAnalyser();
      this.analyserR = this.ctx.createAnalyser();
      this.analyserL.fftSize = 2048;
      this.analyserR.fftSize = 2048;
      this.bufL = new Float32Array(new ArrayBuffer(this.analyserL.fftSize * 4));
      this.bufR = new Float32Array(new ArrayBuffer(this.analyserR.fftSize * 4));

      if (this.masterPan) {
        this.voiceBus.connect(this.masterPan);
        this.masterPan.connect(this.masterGain);
      } else {
        this.voiceBus.connect(this.masterGain);
      }
      const masterPostNode = this.masterGain;
      masterPostNode.connect(splitter);
      splitter.connect(this.analyserL, 0);
      splitter.connect(this.analyserR, 1);

      this.masterOutTap = this.ctx.createGain();
      this.masterOutTap.gain.value = 1;
      masterPostNode.connect(this.masterOutTap);
      if (this.masterFxStore) {
        this.masterFxStore.attachAudioContext(
          this.ctx as unknown as WebAudioContextLike,
          this.masterOutTap,
          this.ctx.destination,
        );
      } else {
        this.masterOutTap.connect(this.ctx.destination);
      }

      this.mixer.attach(this.ctx, this.voiceBus);
      this.noiseBuffer = this.buildNoiseBuffer(this.ctx);
    }
    return this.ctx;
  }

  public attachMasterFxStore(store: BrowserMasterFxStore | null): void {
    if (this.masterFxStore && this.masterFxStore !== store) {
      this.masterFxStore.detachAudioContext();
    }
    this.masterFxStore = store;
    if (!this.ctx || !this.masterOutTap) return;
    try {
      this.masterOutTap.disconnect();
    } catch {
      // Ignore if not connected.
    }
    if (store) {
      store.attachAudioContext(
        this.ctx as unknown as WebAudioContextLike,
        this.masterOutTap,
        this.ctx.destination,
      );
    } else {
      this.masterOutTap.connect(this.ctx.destination);
    }
  }

  public reset(): void {
    this.stop();
    this.suspendedWhilePlaying = null;
    this.samplers.prune(null, this.tracks);
    this.masterFxStore?.detachAudioContext();
    try {
      this.masterOutTap?.disconnect();
    } catch {
      // Ignore disconnect errors during reset.
    }
    try {
      const maybePromise = this.ctx?.close?.();
      if (maybePromise && typeof maybePromise.catch === 'function') {
        maybePromise.catch(() => {});
      }
    } catch {
      // Ignore close errors on suspended/closed AudioContext.
    }
    this.ctx = null;
    this.voiceBus = null;
    this.masterPan = null;
    this.masterGain = null;
    this.masterOutTap = null;
    this.meterSplitter = null;
    this.analyserL = null;
    this.analyserR = null;
    this.noiseBuffer = null;
  }

  private buildNoiseBuffer(ctx: AudioContext): AudioBuffer {
    const length = Math.floor(ctx.sampleRate * 0.25);
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i += 1) {
      data[i] = Math.random() * 2 - 1;
    }
    return buffer;
  }

  public async resume(): Promise<AudioContextState | 'unsupported'> {
    const ctx = this.ensureContext();
    if (!ctx) return 'unsupported';
    const ran = ctx.state === 'running';
    if (ctx.state === 'suspended' || (ctx.state as string) === 'interrupted') {
      try {
        await ctx.resume();
      } catch {
        // Ignore gesture-blocked resume until next user interaction
      }
    }
    if (!ran) this.startFxRackWhileSilent(); // it begins to run: nothing rings in it yet
    return ctx.state;
  }

  /** The contexts on which the effects' program was started from here. */
  private readonly fxRackStarted = new WeakSet<AudioContext>();
  /** Plays that were asked for and have not begun or failed yet. */
  private playsOnTheWay = 0;

  /** Nothing plays, and nothing is about to: no scene, no arrangement, and no Play on its way. */
  private silent(): boolean {
    return !this.playing && this.playsOnTheWay === 0 && !this.arranger?.plays() && !this.arranger?.starts();
  }

  /**
   * Starts the program that plays delay, chorus, filter, drive and tremolo at a moment when nothing plays, whether the
   * song has such an effect or not. Starting takes the program's memory on the sound's own thread, which plays nothing
   * meanwhile: a part of a block on a fast machine, and maybe a whole one on a slow one. So it is done where no one can
   * hear it: when a context begins to run and nothing plays, and when the voices are let go after a Pause or Stop, by
   * which time a reverb has rung out. Never while it plays, and never between a press on Play and its sound. Nothing
   * waits for it. What is left for a song that plays is the effect that is added before any of this came about: it
   * starts the program then, as it always did (browserFxInsert.ts).
   * If the program cannot start, nothing is said here: the effect that needs it asks again and tells the musician.
   */
  private startFxRackWhileSilent(): void {
    const ctx = this.ctx;
    const now = (): boolean => !!ctx && ctx.state === 'running' && !this.fxRackStarted.has(ctx) && this.silent();
    if (!ctx || !now()) return;
    // Fetching and reading the script take a while, and a Play may come meanwhile: so it is looked at again, and the
    // first node is made in the same turn of the page as that look. The next rest after a stop asks again.
    void prepareFxRack(ctx).then(() => {
      if (!now()) return undefined;
      this.fxRackStarted.add(ctx);
      return loadFxRack(ctx);
    }).catch(() => undefined);
  }

  private anchor?: RenderAnchor;
  private previousAnchor?: RenderAnchor;
  private clickStep = 1;

  private position() {
    if (!this.anchor || !this.ctx || !this.playing) return this.positionBeats;
    const frame = Math.round(this.ctx.currentTime * this.ctx.sampleRate);
    const anchor = frame < this.anchor.frame && this.previousAnchor ? this.previousAnchor : this.anchor;
    return beatAt(anchor, this.ctx.sampleRate, frame);
  }

  /** The AudioContext's state, or null before one is created (or after reset). */
  public contextState(): string | null {
    return this.ctx ? this.ctx.state : null;
  }

  private suspendedWhilePlaying: string | null = null;

  /**
   * Why the engine stopped: a context that was running became suspended or interrupted while a deck played (another
   * app took the audio, a call, a locked screen). Null before that and again after a Play succeeds. A context that is
   * suspended only because no gesture has come yet is not this: the engine is ready and starts on Play.
   */
  public stoppedBySuspension(): string | null {
    return this.suspendedWhilePlaying;
  }

  /** The Arranger plays through this engine's audio, not through its transport. */
  private arranger: { plays(): boolean; starts(): boolean; cut(): void } | null = null;
  public setArranger(arranger: { plays(): boolean; starts(): boolean; cut(): void }): void { this.arranger = arranger; }
  /** The Arranger plays again. */
  public arrangerStarted(): void { this.suspendedWhilePlaying = null; }

  private watchContextState(ctx: AudioContext): void {
    const onChange = (): void => {
      if (ctx !== this.ctx || !(this.playing || this.arranger?.plays() || this.arranger?.starts())) return;
      const state = ctx.state as string;
      if (state !== 'suspended' && state !== 'interrupted') return;
      const reason = state === 'interrupted'
        ? 'Playback stopped: the system interrupted audio (a call, another app or a locked screen). Press Play to resume.'
        : 'Playback stopped: the browser suspended audio. Press Play to resume.';
      this.suspendedWhilePlaying = reason;
      this.arranger?.cut();
      this.stop();
      this.notifyStoppedItself(reason);
    };
    if (typeof ctx.addEventListener === 'function') ctx.addEventListener('statechange', onChange);
    else (ctx as { onstatechange: (() => void) | null }).onstatechange = onChange;
  }

  public getState() {
    return {
      ready: true,
      contextState: this.ctx?.state ?? 'suspended',
      playing: this.playing,
      muted: this.muted,
      bpm: this.bpm,
      beatsPerBar: this.beatsPerBar,
      positionBeats: shownBeat(this.position(), this.loopWindow),
    };
  }

  private readonly load = new LoadWatch(() => this.playing || !!this.arranger?.plays());

  private voicesFailedListeners = new Set<(failed: readonly FailedVoice[]) => void>();
  private reportedFailures = '';

  /** Tracks left silent because their voice could not start, reported with each Play and once per change while it plays (an empty list clears it). */
  public onVoicesFailed(cb: (failed: readonly FailedVoice[]) => void): () => void {
    this.voicesFailedListeners.add(cb);
    return () => this.voicesFailedListeners.delete(cb);
  }

  private reportFailedVoices(failed: readonly FailedVoice[]): void {
    const key = JSON.stringify(failed);
    if (key === this.reportedFailures) return;
    this.reportedFailures = key;
    for (const cb of this.voicesFailedListeners) {
      try {
        cb(failed);
      } catch {
        // ignore listener errors
      }
    }
  }

  public onStateChanged(cb: (state: { playing: boolean; bpm: number; positionBeats: number }) => void): () => void {
    this.stateListeners.add(cb);
    return () => this.stateListeners.delete(cb);
  }

  private readonly rotor = new BrowserAltRotor();
  private altHost: AltRotationHost | null = null;
  private sceneBars = clampSceneBars(undefined);
  private planned = { loop: -1, until: 0, loopBeats: 0 };

  public setAltRotationHost(host: AltRotationHost | null): void {
    this.altHost = host;
    this.planTurns(true);
  }

  /** The track is an alternative and another one plays now. */
  public isWaitingForTurn(trackId: string): boolean { return this.rotor.isWaiting(trackId); }

  /** The active scene's length changed: the coming turns move with it. */
  public setSceneBars(bars: number): void {
    this.sceneBars = clampSceneBars(bars);
    this.planTurns(true);
  }

  /** A pin changed. Nothing restarts. */
  public refreshTurns(): void { this.planTurns(true); }

  /** Put the coming turns on the audio clock. The timers call this, so it does nothing until a loop or an edit asks. */
  private planTurns(stale = false): void {
    this.sendClock();
    const ctx = this.ctx;
    // Between loop markers, each round of the marked bars is a loop.
    const loopBeats = this.loopWindow?.beats ?? this.sceneBars * this.beatsPerBar;
    const rendered = usesGrimoire();
    const now = ctx?.currentTime ?? 0;
    let loop = -1;
    let at = 0;
    let beat = 0;
    let beatsPerSecond = 0;
    // A new tempo starts a moment ahead. Until then the loop is counted at the tempo that still plays.
    const old = ctx && rendered && this.anchor && now * ctx.sampleRate < this.anchor.frame ? this.previousAnchor : undefined;
    const oldAt = old && ctx ? old.frame / ctx.sampleRate : 0;
    const oldPerSecond = old ? safeEngineBpm(old.bpm) / 60 : 0;
    if (ctx && this.playing && !this.scenePending && (!rendered || this.anchor)) {
      at = rendered && this.anchor ? this.anchor.frame / ctx.sampleRate : this.nextStepTime;
      beat = rendered && this.anchor ? this.anchor.beat : this.positionBeats;
      beatsPerSecond = safeEngineBpm(rendered && this.anchor ? this.anchor.bpm : this.bpm) / 60;
      const heard = old ? old.beat + (now - oldAt) * oldPerSecond : beat + (now - at) * beatsPerSecond;
      loop = Math.max(0, Math.floor(heard / loopBeats + 1e-6));
    }
    const { planned } = this;
    if (!stale && loop === planned.loop && loopBeats === planned.loopBeats
      && (loop < 0 || now < planned.until - TURNS_AHEAD_SECONDS / 2)) return;
    if (loopBeats !== planned.loopBeats) this.rotor.restart();
    planned.loop = loop;
    planned.loopBeats = loopBeats;
    planned.until = now + TURNS_AHEAD_SECONDS;
    const nextBeat = (loop + 1) * loopBeats;
    const nextAt = old && nextBeat < beat
      ? oldAt + (nextBeat - old.beat) / oldPerSecond
      : at + (nextBeat - beat) / beatsPerSecond;
    const { turns, changed } = this.rotor.plan(this.tracks, id => this.altHost?.isPinned(id) === true, loop < 0 ? null : {
      loop, nextAt,
      loopSeconds: loopBeats / beatsPerSecond, until: planned.until,
    });
    for (const [id, turn] of turns) this.mixer.setTurns(id, turn);
    if (changed.length > 0) this.altHost?.changed(changed);
  }

  private wrapListeners = new Set<(wrap: LoopWrap) => void>();
  private wrapsToldUntil = 0;
  private wrapWakeTimer: ReturnType<typeof setTimeout> | null = null;
  private preWrapTimer: ReturnType<typeof setTimeout> | null = null;
  private queuedRetainedTracks = new Map<string, TrackControlState>();
  private queuedHandoverSpec: {
    targetSceneId: string;
    snapshot: SceneSnapshot;
    allTracks: PluginTrackSnapshot[];
    tracks: Map<string, TrackControlState>;
    beatsPerBar: number;
    clickStep: number;
    sceneBars: number;
    animations: AnimationSpec[];
    panelBuses: Record<string, unknown> | undefined;
    levelDb: number | undefined;
  } | null = null;
  private stagedHandover: {
    targetSceneId: string;
    boundaryFrame: number;
    nextTracks: Map<string, TrackControlState>;
    snapshot: SceneSnapshot;
    beatsPerBar: number;
    clickStep: number;
    sceneBars: number;
    animations: AnimationSpec[];
    panelBuses: Record<string, unknown> | undefined;
    levelDb: number | undefined;
    handle: { failed: FailedVoice[]; commit: () => void; cancel: () => void };
  } | null = null;
  private handoverGen = 0;
  private stagingTargetId: string | null = null;
  /** The passes that began at the last wraps, each with the loop markers of that moment. */
  private begun: { at: number; from: number }[] = [];

  /** The loop began again, told soon after it did with the exact context time of the wrap. */
  public onLoopWrapped(cb: (wrap: LoopWrap) => void): () => void {
    this.wrapListeners.add(cb);
    if (this.playing) this.scheduleNextWrapWake();
    return () => { this.wrapListeners.delete(cb); };
  }

  private clearWrapWake(): void {
    if (this.wrapWakeTimer !== null) {
      clearTimeout(this.wrapWakeTimer);
      this.wrapWakeTimer = null;
    }
  }

  private clearPreWrapTimer(): void {
    if (this.preWrapTimer !== null) {
      clearTimeout(this.preWrapTimer);
      this.preWrapTimer = null;
    }
  }

  private cancelStagedHandover(): void {
    this.handoverGen++;
    this.stagingTargetId = null;
    this.clearPreWrapTimer();
    if (this.stagedHandover) {
      this.stagedHandover.handle.cancel();
      this.stagedHandover = null;
    }
  }

  private scheduleNextWrapWake(): void {
    this.clearWrapWake();
    if (!this.playing || this.scenePending || !this.ctx || this.wrapListeners.size === 0) return;
    const lb = this.loopBeats();
    if (!(lb > 0) || !Number.isFinite(lb)) return;
    const pos = Math.max(0, this.position());
    const nextBeat = (Math.floor(pos / lb) + 1) * lb;
    const secLeft = ((nextBeat - pos) * 60) / safeEngineBpm(this.bpm);
    const delayMs = Math.max(4, Math.min(60_000, Math.ceil(secLeft * 1000) + 1));
    this.wrapWakeTimer = setTimeout(() => {
      this.wrapWakeTimer = null;
      if (this.playing) this.emitState();
    }, delayMs);
    this.schedulePreWrapHandover(secLeft, nextBeat);
  }

  private schedulePreWrapHandover(secLeft: number, nextBeat: number): void {
    this.clearPreWrapTimer();
    if (!this.queuedHandoverSpec || !this.playing || !this.ctx || !usesGrimoire()) return;
    if (this.stagingTargetId === this.queuedHandoverSpec.targetSceneId) return;
    if (this.stagedHandover?.targetSceneId === this.queuedHandoverSpec.targetSceneId) return;
    const delayMs = Math.max(0, Math.min(60_000, Math.floor((secLeft - 0.16) * 1000)));
    const gen = this.handoverGen;
    const ctx = this.ctx;
    const spec = this.queuedHandoverSpec;
    const nowSec = ctx.currentTime;
    // Match the exact sample frame where the active transport wraps (zero leaked downbeat samples).
    const boundaryFrame = this.anchor
      ? Math.round(this.anchor.frame + ((nextBeat - this.anchor.beat) * 60 * ctx.sampleRate) / safeEngineBpm(this.anchor.bpm))
      : Math.round((nowSec + secLeft) * ctx.sampleRate);
    this.preWrapTimer = setTimeout(() => {
      this.preWrapTimer = null;
      if (gen !== this.handoverGen || !this.playing || this.ctx !== ctx || !this.queuedHandoverSpec) return;
      if (this.stagingTargetId === spec.targetSceneId || this.stagedHandover?.targetSceneId === spec.targetSceneId) return;
      this.stagingTargetId = spec.targetSceneId;
      void this.samplers.stageHandover(
        ctx,
        this.tracks,
        spec.tracks,
        (id) => {
          const bus = this.voiceBus ?? this.masterGain;
          return id ? this.trackOutput(id, bus) : bus;
        },
        this.bpm,
        spec.beatsPerBar,
        spec.clickStep,
        this.metronomeEnabled,
        boundaryFrame,
        () => this.stop(),
        spec.snapshot,
      ).then((handle) => {
        if (!handle) return;
        if (gen !== this.handoverGen || !this.playing || this.ctx !== ctx) {
          handle.cancel();
          return;
        }
        this.stagedHandover = {
          targetSceneId: spec.targetSceneId,
          boundaryFrame,
          nextTracks: spec.tracks,
          snapshot: spec.snapshot,
          beatsPerBar: spec.beatsPerBar,
          clickStep: spec.clickStep,
          sceneBars: spec.sceneBars,
          animations: spec.animations,
          panelBuses: spec.panelBuses,
          levelDb: spec.levelDb,
          handle,
        };
      }).catch(() => undefined).finally(() => {
        if (gen === this.handoverGen) this.stagingTargetId = null;
      });
    }, delayMs);
  }

  private notifyWrapAt(wrap: LoopWrap): void {
    this.begun = [...this.begun.slice(-7), { at: wrap.at, from: this.passFrom() }];
    for (const cb of [...this.wrapListeners]) {
      try {
        cb(wrap);
      } catch {
        // ignore listener errors
      }
    }
  }

  private tellWraps(): void {
    const now = this.ctx?.currentTime ?? 0;
    const since = this.wrapsToldUntil;
    this.wrapsToldUntil = now;
    if (!this.playing || this.scenePending || this.wrapListeners.size === 0) return;
    for (const wrap of wrapsBetween(this.stretches(), this.loopBeats(), since, now)) {
      this.notifyWrapAt(wrap);
      if (!this.playing || this.scenePending) break;
    }
  }

  /** Where in the scene a pass begins, in seconds: at the first loop marker, or at the scene's start. */
  private passFrom(): number { return ((this.loopWindow?.startBeat ?? 0) * 60) / safeEngineBpm(this.bpm); }

  /** The loop markers were set, moved or taken off. A wrap before that is told first: its pass began between the old ones. */
  private moveMarkers(window: LoopWindow | null): void {
    if (window?.startBeat !== this.loopWindow?.startBeat || window?.beats !== this.loopWindow?.beats) this.tellWraps();
    this.loopWindow = window;
  }

  /**
   * The pass that plays now, or the one that began with the wrap at `wrapped`: the context time it began at, and where in
   * the scene that is, in seconds. Null while nothing plays.
   */
  public pass(wrapped?: number): { at: number; from: number } | null {
    const told = wrapped === undefined ? undefined : this.begun.find(({ at }) => Math.abs(at - wrapped) < 1e-6);
    if (told) return told;
    if (!this.ctx || !this.playing || this.scenePending) return null;
    const at = passStart(this.stretches(), this.loopBeats(), this.ctx.currentTime);
    return at === null ? null : { at, from: this.passFrom() };
  }

  private loopBeats(): number { return this.loopWindow?.beats ?? this.sceneBars * this.beatsPerBar; }

  private stretches(): TempoStretch[] {
    const { ctx, anchor, previousAnchor } = this;
    if (!ctx) return [];
    const stretch = (a: RenderAnchor, to: number): TempoStretch =>
      ({ at: a.frame / ctx.sampleRate, beat: a.beat, bpm: safeEngineBpm(a.bpm), from: a.frame / ctx.sampleRate, to });
    return anchor
      ? [...(previousAnchor ? [stretch(previousAnchor, anchor.frame / ctx.sampleRate)] : []), stretch(anchor, Infinity)]
      : [{ at: this.nextStepTime, beat: this.positionBeats, bpm: safeEngineBpm(this.bpm), from: 0, to: Infinity }];
  }

  private emitState(): void {
    this.planTurns();
    this.tellWraps();
    this.scheduleNextWrapWake();
    const snap = { playing: this.playing, bpm: this.bpm, positionBeats: shownBeat(this.position(), this.loopWindow) };
    for (const cb of this.stateListeners) {
      try {
        cb(snap);
      } catch {
        // ignore listener errors
      }
    }
  }

  public attachPluginStateStore(store: PluginTrackSource | null): void {
    this.pluginStateStore = store;
    if (store) {
      this.syncTracks(store.listAllTracks());
    }
  }

  public attachSampleBufferResolver(resolver: ((key: string) => AudioBuffer | null) | null): void {
    this.sampleBufferResolver = resolver;
  }

  private resolveSampleBuffer(keys: Array<string | undefined>): AudioBuffer | null {
    const lookup = this.sampleBufferResolver ?? ((k: string) => getBrowserSampleBufferCache().get(k));
    for (const key of keys) {
      if (!key) continue;
      const buf = lookup(key);
      if (buf) return buf;
    }
    return null;
  }

  private drumPitchRoleKey(pitch: number): string | undefined {
    if (pitch === 35 || pitch === 36) return 'kick';
    if (pitch === 37 || pitch === 38 || pitch === 39 || pitch === 40) return 'snare';
    if (pitch === 42 || pitch === 44 || pitch === 46) return 'hat';
    if (pitch === 41 || pitch === 43 || pitch === 45 || pitch === 47 || pitch === 48 || pitch === 50) {
      return 'tom';
    }
    return undefined;
  }

  private currentScene?: () => SceneSnapshot;
  private sceneKey?: string;
  private scenePending = false;
  private syncRevision = 0;

  private loopWindow: LoopWindow | null = null;
  private loopWindowOf: (sceneId: string) => LoopWindow | null = () => null;

  /** Where the scenes' loop markers are kept. */
  public bindLoopWindows(read: (sceneId: string) => LoopWindow | null): void {
    this.loopWindowOf = read;
  }

  public bindSceneSnapshot(read: () => SceneSnapshot): void {
    this.currentScene = read;
  }

  public syncTracks(tracks: PluginTrackSnapshot[]): void {
    const all = tracks;
    this.mixer.setTrackFx(new Map(tracks.map((t) => [t.id, { pluginId: t.pluginId, fx: toPanelFxChain(t.meta?.fx) }])));
    if (this.currentScene) {
      const snapshot = this.currentScene();
      const key = JSON.stringify([snapshot.projectId, snapshot.activeSceneId]);
      this.moveMarkers(snapshot.activeSceneId ? this.loopWindowOf(snapshot.activeSceneId) : null);
      if (usesGrimoire()) {
        const scene = snapshot.activeSceneId ? snapshot.scenes[snapshot.activeSceneId] : undefined;
        const meter = tryParseTimeSignature(scene?.timeSignature);
        this.beatsPerBar = meter?.quarterNotesPerBar ?? 4;
        this.clickStep = meter?.qnPerSlot ?? 1;
      }
      if (key !== this.sceneKey) {
        this.sceneKey = key;
        this.previousAnchor = this.anchor = undefined;
        this.scenePending = this.playing;
        this.stopActiveSources();
        this.samplers.reset();
        this.currentStep = this.positionBeats = 0;
      }
      try {
        tracks = usesGrimoire()
          ? launchGrimoireScene(snapshot, tracks)
          : this.pluginStateStore?.listSceneTracks?.(snapshot.activeSceneId ?? '') ?? [];
      } catch {
        this.stop();
        tracks = [];
      }
      const mixed = snapshot.activeSceneId ? snapshot.scenes[snapshot.activeSceneId] : undefined;
      this.mixer.setBuses(mixed?.panelBuses);
      this.mixer.setSceneLevel(mixed?.levelDb);
      this.sceneBars = clampSceneBars(mixed?.bars);
      this.animations = toAnimations(mixed?.animations);
    }
    this.tracks.clear();
    const faded = this.animated(new Map(tracks.map((t) => [t.id, {}])));
    for (const t of tracks) {
      if (!t || typeof t.id !== 'string' || !t.id) continue;
      let midiNotes: NormalizedMidiNote[] = [];
      let loopBeats = 0;
      if (Array.isArray(t.midiNotes)) {
        midiNotes = normalizeMidiNotes(t.midiNotes);
      } else if (this.pluginStateStore?.get && typeof t.pluginId === 'string' && t.pluginId) {
        const saved = this.pluginStateStore.get(t.pluginId, `track:${t.id}:midi`, t.sceneId);
        midiNotes = normalizeMidiNotes(saved);
        loopBeats = clipLoopBeats(saved, midiNotes);
      }
      const drawn = lanePlaces(toVolumeLane(t.meta?.volumeLane));
      const fade = drawn.length > 0 ? undefined : faded.get(t.id)?.lane;
      const lane = fade ?? drawn;
      this.tracks.set(t.id, {
        ...(lane.length > 0 ? { lane } : {}),
        ...(fade ? { fades: true as const } : {}),
        volume: lane.length > 0 ? 1 : sliderToGain(typeof t.volume === 'number' && Number.isFinite(t.volume) ? t.volume : SLIDER_UNITY),
        pan: typeof t.pan === 'number' && Number.isFinite(t.pan) ? Math.min(1, Math.max(-1, t.pan)) : 0,
        muted: false,
        solo: false,
        ownMuted: Boolean(t.muted),
        ownSolo: Boolean(t.soloed ?? t.solo),
        ...(typeof t.role === 'string' && t.role ? { role: t.role } : {}),
        ...(typeof t.pluginId === 'string' && t.pluginId ? { pluginId: t.pluginId } : {}),
        ...(t.meta && typeof t.meta.presetId === 'string' && t.meta.presetId ? { presetId: t.meta.presetId } : {}),
        ...(t.altGroupId && typeof t.altGroupOrder === 'number' ? { altGroupId: t.altGroupId, altOrder: t.altGroupOrder } : {}),
        ...(midiNotes.length > 0 ? { midiNotes, loopBeats } : {}),
        ...(this.loopWindow ? { window: this.loopWindow } : {}),
        ...(t.contentType !== 'midi' && (t.meta?.sample || t.meta?.audio) ? { audio: trackAudioOf(t.meta) ?? null } : {}),
      });
    }
    this.applyBuses();
    // A scene that waits for the end of the loop has its voices ready: they keep their mixer inputs too, or it starts silent.
    const kept = this.queuedRetainedTracks.size > 0 ? new Map([...this.queuedRetainedTracks, ...this.tracks]) : this.tracks;
    this.mixer.prune(kept);
    this.samplers.prune(this.ctx, kept);
    this.syncRevision++;
    if (this.playing && this.ctx) this.refreshTransport();
    this.refreshQueuedScene(all);
  }

  /** The scene that waits for the end of the loop, prepared again as it is now: it begins with what was made or changed meanwhile. */
  public refreshQueuedScene(all?: PluginTrackSnapshot[]): void {
    const waiting = this.queuedHandoverSpec;
    if (!waiting || !this.playing) return;
    const now = this.currentScene?.() ?? waiting.snapshot;
    this.warmQueuedScene({ ...now, activeSceneId: waiting.targetSceneId }, all ?? this.pluginStateStore?.listAllTracks() ?? waiting.allTracks);
  }

  /** Whether this track is only in the scene that waits: then its mix is that scene's, and nothing changes in the one that sounds. */
  private waits(trackId: string): boolean {
    if (this.tracks.has(trackId) || !this.queuedHandoverSpec?.tracks.has(trackId)) return false;
    this.refreshQueuedScene();
    return true;
  }

  /** Pre-buffer a queued scene's voices/samples and pre-stage a sample-accurate loop-boundary handover. */
  public warmQueuedScene(snapshot: SceneSnapshot, allTracks: PluginTrackSnapshot[]): void {
    const sid = snapshot.activeSceneId;
    if (!sid || !Object.hasOwn(snapshot.scenes, sid)) return;
    this.cancelStagedHandover();
    const scene = snapshot.scenes[sid];
    const meter = tryParseTimeSignature(scene?.timeSignature);
    const beatsPerBar = meter?.quarterNotesPerBar ?? 4;
    const clickStep = meter?.qnPerSlot ?? 1;
    const sceneBars = clampSceneBars(scene?.bars);
    const animations = toAnimations(scene?.animations);
    const window = this.loopWindowOf(sid);
    let sceneTracks: PluginTrackSnapshot[];
    try {
      sceneTracks = usesGrimoire()
        ? launchGrimoireScene(snapshot, allTracks)
        : this.pluginStateStore?.listSceneTracks?.(sid) ?? allTracks.filter((t) => t.sceneId === sid);
    } catch {
      sceneTracks = [];
    }
    const faded = trackAnimations(animations, new Map(sceneTracks.map((t) => [t.id, {}])), {
      barQn: beatsPerBar,
      loopLengthQn: sceneBars * beatsPerBar,
      bpm: this.bpm,
    });
    const map = new Map<string, TrackControlState>();
    for (const t of sceneTracks) {
      if (!t || typeof t.id !== 'string' || !t.id) continue;
      let midiNotes: NormalizedMidiNote[] = [];
      let loopBeats = 0;
      if (Array.isArray(t.midiNotes)) {
        midiNotes = normalizeMidiNotes(t.midiNotes);
      } else if (this.pluginStateStore?.get && typeof t.pluginId === 'string' && t.pluginId) {
        const saved = this.pluginStateStore.get(t.pluginId, `track:${t.id}:midi`, t.sceneId);
        midiNotes = normalizeMidiNotes(saved);
        loopBeats = clipLoopBeats(saved, midiNotes);
      }
      const drawn = lanePlaces(toVolumeLane(t.meta?.volumeLane));
      const fade = drawn.length > 0 ? undefined : faded.get(t.id)?.lane;
      const lane = fade ?? drawn;
      const ownMuted = Boolean(t.muted);
      const ownSolo = Boolean(t.soloed ?? t.solo);
      const rawBus = t.pluginId && scene?.panelBuses
        ? (scene.panelBuses[t.pluginId] as { volumeDb?: unknown; muted?: unknown; soloed?: unknown } | undefined)
        : undefined;
      const effectiveMix = withBus(
        { pluginId: t.pluginId, ownMuted, ownSolo },
        {
          volumeDb: typeof rawBus?.volumeDb === 'number' && Number.isFinite(rawBus.volumeDb) ? rawBus.volumeDb : 0,
          muted: Boolean(rawBus?.muted),
          soloed: Boolean(rawBus?.soloed),
        },
      );
      map.set(t.id, {
        ...(lane.length > 0 ? { lane } : {}),
        ...(fade ? { fades: true as const } : {}),
        volume: lane.length > 0 ? 1 : sliderToGain(typeof t.volume === 'number' && Number.isFinite(t.volume) ? t.volume : SLIDER_UNITY),
        pan: typeof t.pan === 'number' && Number.isFinite(t.pan) ? Math.min(1, Math.max(-1, t.pan)) : 0,
        muted: effectiveMix.muted,
        solo: effectiveMix.solo,
        ownMuted,
        ownSolo,
        ...(typeof t.role === 'string' && t.role ? { role: t.role } : {}),
        ...(typeof t.pluginId === 'string' && t.pluginId ? { pluginId: t.pluginId } : {}),
        ...(t.meta && typeof t.meta.presetId === 'string' && t.meta.presetId ? { presetId: t.meta.presetId } : {}),
        ...(t.altGroupId && typeof t.altGroupOrder === 'number' ? { altGroupId: t.altGroupId, altOrder: t.altGroupOrder } : {}),
        ...(midiNotes.length > 0 ? { midiNotes, loopBeats } : {}),
        ...(window ? { window } : {}),
        ...(t.contentType !== 'midi' && (t.meta?.sample || t.meta?.audio) ? { audio: trackAudioOf(t.meta) ?? null } : {}),
      });
    }
    this.queuedRetainedTracks = map;
    this.queuedHandoverSpec = {
      targetSceneId: sid,
      snapshot,
      allTracks,
      tracks: map,
      beatsPerBar,
      clickStep,
      sceneBars,
      animations,
      panelBuses: scene?.panelBuses,
      levelDb: scene?.levelDb,
    };
    if (!this.ctx) return;
    if (!usesGrimoire()) {
      void loadOwnSounds(this.ctx, map).catch(() => undefined);
    }
    void this.samplers.warm(
      this.ctx,
      map,
      (id) => this.trackOutput(id ?? '', this.voiceBus ?? this.masterGain),
      this.bpm,
      snapshot,
    ).then(() => {
      if (!this.playing || !this.queuedHandoverSpec || this.queuedHandoverSpec.targetSceneId !== sid) return;
      const lb = this.loopBeats();
      if (!(lb > 0) || !Number.isFinite(lb)) return;
      const pos = Math.max(0, this.position());
      const nextBeat = (Math.floor(pos / lb) + 1) * lb;
      const secLeft = ((nextBeat - pos) * 60) / safeEngineBpm(this.bpm);
      this.schedulePreWrapHandover(secLeft, nextBeat);
    }).catch(() => undefined);
  }

  /**
   * Commit a pre-staged sample-accurate scene handover at the loop boundary.
   * Returns `true` when the handover committed seamlessly (caller should skip `syncTracks`).
   */
  public commitQueuedHandoverIfReady(targetSceneId: string): boolean {
    const staged = this.stagedHandover;
    if (!staged || staged.targetSceneId !== targetSceneId) return false;
    this.stagedHandover = null;
    this.queuedHandoverSpec = null;
    // A new map: the old one is the list of tracks that plays from here on.
    this.queuedRetainedTracks = new Map();
    this.clearPreWrapTimer();
    staged.handle.commit();
    this.sceneKey = JSON.stringify([staged.snapshot.projectId, targetSceneId]);
    this.moveMarkers(this.loopWindowOf(targetSceneId));
    this.beatsPerBar = staged.beatsPerBar;
    this.clickStep = staged.clickStep;
    this.sceneBars = staged.sceneBars;
    this.animations = staged.animations;
    this.mixer.setBuses(staged.panelBuses);
    this.mixer.setSceneLevel(staged.levelDb);
    this.tracks = staged.nextTracks;
    this.previousAnchor = this.anchor;
    this.anchor = { frame: staged.boundaryFrame, beat: 0, bpm: this.bpm };
    this.currentStep = 0;
    this.positionBeats = 0;
    this.scenePending = false;
    this.applyBuses();
    this.mixer.prune(this.tracks);
    this.samplers.prune(this.ctx, this.tracks);
    this.reportFailedVoices(staged.handle.failed);
    this.syncRevision++;
    this.planTurns(true);
    return true;
  }

  public clearQueuedWarm(): void {
    this.cancelStagedHandover();
    this.queuedHandoverSpec = null;
    this.queuedRetainedTracks = new Map();
  }

  private applyBuses(): void {
    for (const t of this.tracks.values()) {
      const own = { pluginId: t.pluginId, ownMuted: t.ownMuted === true, ownSolo: t.ownSolo === true };
      Object.assign(t, withBus(own, this.mixer.busState(t.pluginId)));
    }
    const anySolo = Array.from(this.tracks.values()).some((t) => t.solo);
    for (const [id, t] of this.tracks) this.mixer.setHeard(id, !t.muted && (!anySolo || t.solo));
    this.applyShapes();
    this.planTurns(true);
  }

  private applyShapes(): void {
    const time = { barQn: this.beatsPerBar, sceneQn: this.sceneBars * this.beatsPerBar, bpm: this.bpm };
    const shapes = sceneShapes(this.tracks, this.mixer.busStates(), this.animations, time);
    this.mixer.setShapes(shapes.panels);
    this.mixer.setLanes(shapes.tracks);
  }

  private animations: AnimationSpec[] = [];
  /** What Animate does to each track of the scene as it is now. */
  private animated(parts: ReadonlyMap<string, Partial<KickTrack>>): Map<string, Partial<BusShape>> {
    return trackAnimations(this.animations, parts, { barQn: this.beatsPerBar, loopLengthQn: this.sceneBars * this.beatsPerBar, bpm: this.bpm });
  }

  private sentClock = '';
  /** Tell the buses where the loop is. The timers call this, so an unchanged clock is not sent again. */
  private sendClock(): void {
    const { ctx, anchor, previousAnchor } = this;
    let clock: BusClock | null = null;
    if (ctx && this.playing && !this.scenePending) {
      const part = (frame: number, qn: number, bpm: number): BusClock['parts'][number] => ({ frame, qn, bpm: safeEngineBpm(bpm) });
      const parts = anchor
        ? [...(previousAnchor ? [part(previousAnchor.frame, previousAnchor.beat, previousAnchor.bpm)] : []), part(anchor.frame, anchor.beat, anchor.bpm)]
        // The page's own voices count beats as they go: the same line as long as nobody seeks or changes the tempo.
        : [part(Math.round((this.nextStepTime - (this.positionBeats * 60) / safeEngineBpm(this.bpm)) * ctx.sampleRate), 0, this.bpm)];
      clock = { parts, window: this.loopWindow };
    }
    const key = JSON.stringify(clock);
    if (key === this.sentClock) return;
    this.sentClock = key;
    this.mixer.setClock(clock);
  }

  /** The active scene's panel buses, heard at once: no clip restarts. */
  public setPanelBuses(buses: Record<string, unknown> | undefined): void {
    this.mixer.setBuses(buses);
    this.applyBuses();
    this.samplers.mix(this.tracks);
  }

  /** The active scene's level, heard at once. */
  public setSceneLevel(levelDb: number): void {
    this.mixer.setSceneLevel(levelDb);
  }

  public getSceneLevel(): StereoDb {
    return this.mixer.sceneLevel();
  }

  /** One panel's track levels, for the strip meters. */
  public getTrackLevels(pluginId: string): Array<{ trackId: string; peakDb: number; clipped: boolean }> {
    return Array.from(this.tracks)
      .filter(([, t]) => t.pluginId === pluginId)
      .map(([id]) => this.mixer.trackLevel(id, this.samplers.tapOf(id)));
  }

  public getPanelBusLevels(pluginId: string): StereoDb {
    return this.mixer.busLevels(pluginId);
  }

  private refreshTransport() {
    const revision = ++this.syncRevision;
    if (!this.playing || !this.ctx || (!usesGrimoire() && !this.currentScene)) return;
    void this.arm(this.ctx, revision).catch((error: unknown) => {
      if (revision !== this.syncRevision) return;
      // The engine stops itself: say so, so the deck stops showing "playing" and the musician reads why.
      this.stop();
      this.notifyStoppedItself(`Playback stopped: ${errorWords(this.named(error))}`);
    });
  }

  private stoppedItselfListeners = new Set<(reason: string) => void>();

  /** The engine stopped on its own (a scene that can no longer be armed), with the words to show. */
  public onStoppedItself(cb: (reason: string) => void): () => void {
    this.stoppedItselfListeners.add(cb);
    return () => this.stoppedItselfListeners.delete(cb);
  }

  private notifyStoppedItself(reason: string): void {
    for (const cb of this.stoppedItselfListeners) {
      try {
        cb(reason);
      } catch {
        // ignore listener errors
      }
    }
  }

  private async arm(ctx: AudioContext, revision: number) {
    // In the development build without Grimoire, the same WAV player starts
    // on the first preview step. Skip its live MIDI in triggerStep below.
    if (!usesGrimoire()) {
      const silent = await loadOwnSounds(ctx, this.tracks);
      const stems = await this.samplers.frozen.prepare(ctx, this.tracks, this.bpm, this.currentScene?.());
      if (revision !== this.syncRevision) return;
      this.reportFailedVoices([...silent, ...this.samplers.frozen.missing]);
      if (!this.playing || this.scenePending) this.nextStepTime = ctx.currentTime + 0.02;
      this.samplers.frozen.launch(ctx, stems, this.tracks,
        id => this.trackOutput(id, this.voiceBus ?? this.masterGain),
        Math.round(this.nextStepTime * ctx.sampleRate), this.positionBeats, this.bpm);
      this.scenePending = false;
      this.planTurns(true);
      return;
    }
    const launch = await this.samplers.prepare(ctx, this.tracks, id => {
      const bus = this.voiceBus ?? this.masterGain;
      return id ? this.trackOutput(id, bus) : bus;
    }, this.bpm, this.beatsPerBar, this.clickStep, this.metronomeEnabled, () => this.stop(), this.currentScene?.());
    if (revision !== this.syncRevision || !launch) return;
    this.reportFailedVoices(this.samplers.failedVoices());
    // Only control changes cross the main thread. Align the common activation
    // to a future worklet block. Rust places the notes within each block.
    const now = Math.round(ctx.currentTime * ctx.sampleRate);
    // Rapid tempo edits replace the pending transition at the same boundary.
    // Until then the playhead still follows the previous tempo.
    const pending = this.anchor && this.anchor.frame > now ? this.anchor : undefined;
    const frame = pending?.frame ?? Math.ceil((now + 0.03 * ctx.sampleRate) / 128) * 128;
    const beat = this.anchor ? beatAt(this.anchor, ctx.sampleRate, frame) : this.positionBeats;
    const tempoOnly = !!this.anchor && this.anchor.bpm !== this.bpm;
    launch(frame, beat, tempoOnly);
    if (!this.anchor || tempoOnly) {
      if (!pending) this.previousAnchor = this.anchor;
      this.anchor = {frame, beat, bpm: this.bpm};
    }
    this.scenePending = false;
    this.planTurns(true);
  }

  public async play(): Promise<PlayResult> {
    this.playsOnTheWay += 1;
    try {
      return await this.begin();
    } finally {
      this.playsOnTheWay -= 1;
    }
  }

  private async begin(): Promise<PlayResult> {
    const version = ++this.transportVersion;
    const ctx = this.ensureContext();
    if (!ctx) return playFailure('unsupported');
    await this.resume();
    if (usesGrimoire() && !grimoireReady()) {
      try { await initGrimoire(); }
      catch (error: unknown) { return playFailure('engine-unavailable', error); }
    }
    if (version !== this.transportVersion) return { success: false, state: 'cancelled' };
    if (this.pluginStateStore) this.syncTracks(this.pluginStateStore.listAllTracks());
    if (this.playing) return { success: true, state: ctx.state };
    this.reportedFailures = ''; // each Play that leaves a track silent says so, not only the first
    if (usesGrimoire() || this.currentScene) {
      try {
        while (version === this.transportVersion) {
          const revision = ++this.syncRevision;
          await this.arm(ctx, revision);
          if (revision === this.syncRevision) break;
        }
      } catch (error: unknown) {
        if (version === this.transportVersion) this.stop();
        return playFailure('transport-unavailable', this.named(error));
      }
    }
    if (version !== this.transportVersion) return { success: false, state: 'cancelled' };
    if (this.timerId !== null) {
      clearInterval(this.timerId);
      this.timerId = null;
    }
    this.scenePending = false;
    this.playing = true;
    this.suspendedWhilePlaying = null;
    recordDiagnostic('deck_play');
    if (usesGrimoire()) {
      // UI telemetry only. Throttling or suspending this timer cannot change audio.
      this.timerId = setInterval(() => this.emitState(), 50);
    } else {
      if (!this.currentScene) this.nextStepTime = ctx.currentTime + 0.02;
      this.scheduler();
      this.timerId = setInterval(() => this.scheduler(), 25);
    }
    this.emitState();
    return { success: true, state: ctx.state };
  }

  /** A scene of a few tracks in which none could start: the reason, with their names. */
  private named(error: unknown): unknown {
    if (!(error instanceof NothingToHear) || error.failed.length > 3) return error;
    const tracks = this.pluginStateStore?.listAllTracks() ?? [];
    const names = error.failed.flatMap(({ trackId }) => tracks.find((track) => track.id === trackId)?.name ?? []);
    return names.length ? Error(`${names.join(', ')}: ${error.message}`) : error;
  }

  private restTimer: ReturnType<typeof setTimeout> | undefined;

  public pause(): { success: boolean } {
    const version = ++this.transportVersion;
    this.clearWrapWake();
    this.clearQueuedWarm();
    clearTimeout(this.restTimer);
    this.restTimer = setTimeout(() => {
      if (version !== this.transportVersion) return;
      this.samplers.rest();
      this.startFxRackWhileSilent(); // the tails have rung out
    }, REST_AFTER_MS);
    this.syncRevision++;
    this.tellWraps();
    this.positionBeats = this.position();
    this.previousAnchor = this.anchor = undefined;
    this.samplers.reset();
    this.playing = false;
    if (this.timerId !== null) {
      clearInterval(this.timerId);
      this.timerId = null;
    }
    this.stopActiveSources();
    this.emitState();
    return { success: true };
  }

  public stop(): { success: boolean } {
    if (this.playing) recordDiagnostic('deck_stop');
    this.pause();
    this.positionBeats = 0;
    this.currentStep = 0;
    this.lastPeakL = 0;
    this.lastPeakR = 0;
    this.meter.reset();
    this.lastMeterTime = null;
    this.emitState();
    return { success: true };
  }

  /**
   * Release active worklet nodes and suspend the idle AudioContext so mobile browsers
   * (especially Android Chrome) hand undisputed OS AudioFocus to HTML5 `<audio>` previews.
   */
  public suspendIdle(): void {
    if (this.playing || this.playsOnTheWay > 0 || this.arranger?.plays() || this.arranger?.starts()) return;
    clearTimeout(this.restTimer);
    this.restTimer = undefined;
    this.samplers.rest();
    const ctx = this.ctx;
    if (ctx && ctx.state === 'running' && typeof ctx.suspend === 'function') {
      void ctx.suspend().catch(() => { /* ignore suspend failure */ });
    }
  }

  private stopActiveSources(): void {
    for (const [src, extras] of this.activeSources.entries()) {
      src.onended = null;
      try {
        src.stop?.(0);
      } catch {
        // Ignore already-stopped nodes.
      }
      this.disconnectNodes(src, extras);
    }
    this.activeSources.clear();
    this.activeChordSources.clear();
  }

  private disconnectNodes(src: ActiveAudioSource, extras: ActiveAudioSource[]): void {
    try {
      src.disconnect?.();
    } catch {
      // Ignore disconnect errors.
    }
    for (const node of extras) {
      try {
        node.disconnect?.();
      } catch {
        // Ignore disconnect errors.
      }
    }
  }

  public seek(beats: number): { success: boolean; positionBeats: number } {
    if (Number.isFinite(beats) && beats >= 0) {
      this.cancelStagedHandover();
      this.previousAnchor = this.anchor = undefined;
      this.samplers.reset();
      this.syncRevision++;
      this.positionBeats = this.loopWindow ? Math.max(0, beats - this.loopWindow.startBeat) : beats;
      const totalSteps = Math.max(4, this.beatsPerBar * 4);
      this.currentStep = Math.floor(beats * 4) % totalSteps;
      if (this.playing && this.ctx) {
        if (!usesGrimoire() && this.currentScene) this.scenePending = true;
        this.nextStepTime = Math.max(0, this.ctx.currentTime) + 0.01;
        this.refreshTransport();
      }
    }
    this.emitState();
    return { success: true, positionBeats: shownBeat(this.positionBeats, this.loopWindow) };
  }

  public setTempo(nextBpm: number): { success: boolean; bpm: number } {
    if (isTempoInRange(nextBpm)) {
      const changed = this.bpm !== nextBpm;
      this.bpm = nextBpm;
      this.mixer.setTempo(nextBpm);
      if (changed && this.animations.length > 0) {
        // A fade is so many bars long, and its curve is in seconds.
        const faded = this.animated(new Map(Array.from(this.tracks.keys(), (id) => [id, {}])));
        for (const [id, t] of this.tracks) if (t.fades) t.lane = faded.get(id)?.lane ?? t.lane;
        this.applyShapes();
      }
      if (changed) this.refreshTransport();
      this.emitState();
    }
    return { success: true, bpm: this.bpm };
  }

  public setTimeSignature(beatsPerBar: number): { success: boolean } {
    if (Number.isInteger(beatsPerBar) && beatsPerBar >= 1 && beatsPerBar <= 16) {
      this.beatsPerBar = beatsPerBar;
      this.clickStep = 1;
      this.refreshTransport();
      const totalSteps = Math.max(4, this.beatsPerBar * 4);
      this.currentStep = ((this.currentStep % totalSteps) + totalSteps) % totalSteps;
    }
    return { success: true };
  }

  public setChordProgression(chords: string[]): { success: boolean; count: number } {
    const next = Array.isArray(chords)
      ? chords.filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
      : [];
    const changed =
      next.length !== this.chordProgression.length ||
      next.some((c, i) => c !== this.chordProgression[i]);
    this.chordProgression = next;
    if (changed && this.activeChordSources.size > 0) {
      for (const src of this.activeChordSources) {
        src.onended = null;
        try {
          src.stop?.(0);
        } catch {
          // Ignore already-stopped chord oscillators.
        }
        const extras = this.activeSources.get(src) ?? [];
        this.activeSources.delete(src);
        this.disconnectNodes(src, extras);
      }
      this.activeChordSources.clear();
    }
    return { success: true, count: this.chordProgression.length };
  }

  public setMuted(muted: boolean): { success: boolean; muted: boolean } {
    this.muted = muted;
    if (this.masterGain && this.ctx) {
      rampGain(this.ctx, this.masterGain.gain, muted ? 0 : this.masterVolume);
    }
    if (muted) {
      this.lastPeakL = 0;
      this.lastPeakR = 0;
      this.meter.reset();
      this.lastMeterTime = null;
    }
    return { success: true, muted: this.muted };
  }

  public setMetronomeEnabled(enabled: boolean): { success: boolean; enabled: boolean } {
    this.metronomeEnabled = Boolean(enabled);
    writeMetronomePreference(this.metronomeEnabled);
    this.refreshTransport();
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('sas:metronome-changed'));
    return { success: true, enabled: this.metronomeEnabled };
  }

  public toggleMetronome(): { success: boolean; enabled: boolean; persisted: boolean } {
    const { enabled, persisted } = toggleMetronomeState(this.metronomeEnabled);
    this.metronomeEnabled = enabled;
    this.refreshTransport();
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('sas:metronome-changed'));
    return { success: true, enabled, persisted };
  }

  public isMetronomeEnabled(): boolean {
    return this.metronomeEnabled;
  }

  public setMasterVolume(volume: number): { success: boolean; volume: number } {
    if (Number.isFinite(volume)) {
      this.masterVolume = Math.min(2, Math.max(0, volume));
      if (this.masterGain && this.ctx) {
        rampGain(this.ctx, this.masterGain.gain, this.muted ? 0 : this.masterVolume);
      }
    }
    return { success: true, volume: this.masterVolume };
  }

  public getMasterVolume(): number {
    return this.masterVolume;
  }

  public setMasterPan(pan: number): { success: boolean; pan: number } {
    if (Number.isFinite(pan)) {
      this.masterPanValue = Math.min(1, Math.max(-1, pan));
      if (this.masterPan && this.ctx) {
        rampGain(this.ctx, this.masterPan.pan, this.masterPanValue);
      }
    }
    return { success: true, pan: this.masterPanValue };
  }

  public getMasterPan(): number {
    return this.masterPanValue;
  }

  private getOrCreateTrack(trackId: string): TrackControlState {
    let t = this.tracks.get(trackId);
    if (!t) {
      t = { volume: 1, pan: 0, muted: false, solo: false };
      if (!this.currentScene) this.tracks.set(trackId, t);
    }
    return t;
  }

  public setTrackVolume(trackId: string, volume: number): { success: boolean } {
    if (this.waits(trackId)) return { success: true };
    const t = this.getOrCreateTrack(trackId);
    if (Number.isFinite(volume) && !t.lane) t.volume = sliderToGain(volume);
    this.samplers.mix(this.tracks);
    return { success: true };
  }

  public setTrackPan(trackId: string, pan: number): { success: boolean } {
    if (this.waits(trackId)) return { success: true };
    const t = this.getOrCreateTrack(trackId);
    t.pan = Number.isFinite(pan) ? Math.min(1, Math.max(-1, pan)) : t.pan;
    this.samplers.mix(this.tracks);
    return { success: true };
  }

  public setTrackMute(trackId: string, muted: boolean): { success: boolean } {
    if (this.waits(trackId)) return { success: true };
    const t = this.getOrCreateTrack(trackId);
    t.ownMuted = Boolean(muted);
    this.applyBuses();
    this.samplers.mix(this.tracks);
    return { success: true };
  }

  public setTrackSolo(trackId: string, solo: boolean): { success: boolean } {
    if (this.waits(trackId)) return { success: true };
    const t = this.getOrCreateTrack(trackId);
    t.ownSolo = Boolean(solo);
    this.applyBuses();
    this.samplers.mix(this.tracks);
    return { success: true };
  }

  public setTrackRole(trackId: string, role: string): { success: boolean } {
    const t = this.getOrCreateTrack(trackId);
    t.role = role;
    return { success: true };
  }

  public removeTrack(trackId: string): { success: boolean } {
    this.tracks.delete(trackId);
    this.samplers.prune(this.ctx, this.tracks);
    return { success: true };
  }

  private matchesVoiceRole(role: string | undefined, voice: 'kick' | 'snare' | 'hat'): boolean {
    if (!role) return false;
    const r = role.toLowerCase();
    if (voice === 'kick') return r.includes('kick');
    if (voice === 'snare') return r.includes('snare') || r.includes('clap');
    return r.includes('hat') || r.includes('cymbal');
  }

  private resolveVoiceMix(voice: 'kick' | 'snare' | 'hat'): { audible: boolean; volume: number; pan: number } {
    if (this.muted) return { audible: false, volume: 0, pan: 0 };
    // Never play phantom audio when the user has not added/generated any tracks.
    if (this.tracks.size === 0) return { audible: false, volume: 0, pan: 0 };

    const allTracks = Array.from(this.tracks.values());
    const anySolo = allTracks.some((t) => t.solo);
    const roleMatches = allTracks.filter((t) => this.matchesVoiceRole(t.role, voice));
    const pool = roleMatches.length > 0 ? roleMatches : allTracks;
    const active = pool.filter((t) => !t.muted && (!anySolo || t.solo));
    if (active.length === 0) return { audible: false, volume: 0, pan: 0 };

    const volume = active.reduce((acc, t) => acc + t.volume, 0) / active.length;
    const pan = active.reduce((acc, t) => acc + t.pan, 0) / active.length;
    return { audible: volume > 0, volume, pan };
  }

  private connectVoiceOut(
    ctx: AudioContext,
    gainNode: GainNode,
    out: AudioNode,
    pan: number,
  ): ActiveAudioSource[] {
    if (pan !== 0 && typeof ctx.createStereoPanner === 'function') {
      const panner = ctx.createStereoPanner();
      panner.pan.value = Math.min(1, Math.max(-1, pan));
      gainNode.connect(panner);
      panner.connect(out);
      return [panner as unknown as ActiveAudioSource];
    }
    gainNode.connect(out);
    return [];
  }

  private trackSource(
    src: ActiveAudioSource,
    extras: ActiveAudioSource[] = [],
    isChord = false,
  ): void {
    this.activeSources.set(src, extras);
    if (isChord) {
      this.activeChordSources.add(src);
    }
    src.onended = () => {
      this.activeSources.delete(src);
      this.activeChordSources.delete(src);
      this.disconnectNodes(src, extras);
    };
  }

  private scheduler(): void {
    const ctx = this.ctx;
    if (!this.playing || this.scenePending || !ctx || !this.masterGain) return;
    const now = Number.isFinite(ctx.currentTime) && ctx.currentTime >= 0 ? ctx.currentTime : 0;
    const safeBpm = safeEngineBpm(this.bpm);
    const lookaheadSec = 0.1;
    const stepSec = 60 / safeBpm / 4; // 16th note
    const totalSteps = Math.max(4, this.beatsPerBar * 4);
    if (!Number.isFinite(this.nextStepTime) || this.nextStepTime < now - stepSec) {
      this.nextStepTime = now;
      this.planTurns(true);
    }
    this.currentStep = ((this.currentStep % totalSteps) + totalSteps) % totalSteps;
    let advanced = false;
    while (this.nextStepTime < now + lookaheadSec) {
      const when = Math.max(0, this.nextStepTime);
      const lb = this.loopBeats();
      if (this.wrapListeners.size > 0 && lb > 0 && this.positionBeats > 0 && Math.abs(this.positionBeats % lb) < 1e-6) {
        this.wrapsToldUntil = Math.max(this.wrapsToldUntil, when + 1e-4);
        this.notifyWrapAt({ loop: Math.round(this.positionBeats / lb), at: when });
        if (!this.playing || this.scenePending) break;
      }
      this.triggerStep(this.currentStep, when);
      this.nextStepTime = when + stepSec;
      this.currentStep = (this.currentStep + 1) % totalSteps;
      this.positionBeats += 0.25;
      advanced = true;
    }
    if (advanced) {
      this.emitState();
    }
  }

  /** Where the page's own voices go: their fader is in the voice, so the track's effects come after it here. */
  private voiceOutput(id: string, master: GainNode | null): AudioNode | null {
    const out = this.trackOutput(id, master);
    const insert = out && this.mixer.trackInsert(id, 'live');
    if (!out || !insert) return out;
    insert.routeTo(out);
    return insert.input;
  }

  // Browser playback tests can meter individual voices before the master sum.
  // No analyser or extra audio node is created during normal playback.
  private trackOutput(id: string, master: GainNode | null): AudioNode | null {
    // A track of a scene that waits for the end of the loop belongs to its panel already.
    const track = this.tracks.get(id) ?? this.queuedRetainedTracks.get(id);
    const bus = (master && this.mixer.trackInput(id, track?.pluginId)) ?? master;
    if (!bus || typeof window === 'undefined') return bus;
    const probe = window as unknown as {
      __E2E_TEST_MODE__?: boolean;
      __SAS_TEST_TRACK_METER__?: (id: string, bus: AudioNode) => AudioNode;
    };
    return probe.__E2E_TEST_MODE__ ? probe.__SAS_TEST_TRACK_METER__?.(id, bus) ?? bus : bus;
  }

  private triggerStep(step: number, when: number): void {
    if (!Number.isFinite(when) || when < 0) return;
    if (this.metronomeEnabled && !this.muted && step % 4 === 0) {
      scheduleMetronomeClick(this.ctx, this.voiceBus ?? this.masterGain, {
        when,
        isDownbeat: step === 0,
        trackSource: (src, extras) => this.trackSource(src, extras),
      });
    }
    // Never play phantom audio when the user has no tracks or master is muted.
    if (this.tracks.size === 0 || this.muted) return;

    const safeBpm = safeEngineBpm(this.bpm);
    const beatSec = 60 / safeBpm;
    const stepBeatLen = 0.25;
    const barBeats = Math.max(1, this.beatsPerBar);

    // 0. Schedule ONLY actual stored drum MIDI hits (GM map).
    //    Never play a phantom default groove when tracks exist without generated clips.
    const played = <T extends Pick<TrackControlState, 'midiNotes' | 'loopBeats' | 'window'>>(track: T): T => (track.window && track.midiNotes
      ? { ...track, midiNotes: windowNotes(track.midiNotes, clipLength(track.midiNotes, track.loopBeats, barBeats), track.window) }
      : track);
    const allTrackEntries = Array.from(this.tracks, ([id, track]) => [id, played(track)] as const);
    const allTracks = allTrackEntries.map(([, t]) => t);
    const anySolo = allTracks.some((t) => t.solo);
    for (const [trackId, tr] of allTrackEntries) {
      if (this.samplers.frozen.has(trackId)) continue;
      if (!this.isDrumTrack(tr) || !tr.midiNotes || tr.midiNotes.length === 0) continue;
      if (tr.muted || (anySolo && !tr.solo)) continue;
      const loopLengthBeats = tr.window?.beats ?? clipLength(tr.midiNotes, tr.loopBeats, barBeats);
      const beatInLoop = ((this.positionBeats % loopLengthBeats) + loopLengthBeats) % loopLengthBeats;
      const stepEndBeat = beatInLoop + stepBeatLen;
      for (const n of tr.midiNotes) {
        if (n.startBeat >= beatInLoop && n.startBeat < stepEndBeat) {
          const offsetSec = (n.startBeat - beatInLoop) * beatSec;
          const vol = Math.min(2, Math.max(0, tr.volume * n.velocity));
          if (vol > 0) {
            // Electron's single-sample drum panel flattens all hits to middle C.
            // Preserve its MIDI and translate only for the Web drum synth.
            const pitch = n.pitch === 60 ? drumVoicePitch(tr.role) : n.pitch;
            const roleKey = this.drumPitchRoleKey(pitch);
            const sampleBuf = this.resolveSampleBuffer([
              tr.presetId,
              `${trackId}:${n.pitch}`,
              trackId,
              roleKey,
            ]);
            if (sampleBuf) {
              playSample(this.ctx, this.voiceOutput(trackId, this.voiceBus ?? this.masterGain), sampleBuf, {
                velocity: n.velocity,
                gainScale: tr.volume,
                pan: tr.pan,
                when: when + offsetSec,
                trackSource: (src, extras) => this.trackSource(src, extras),
              });
            } else {
              this.triggerDrumMidiNote(pitch, when + offsetSec, {
                trackId,
                audible: true,
                volume: vol,
                pan: tr.pan,
              });
            }
          }
        }
      }
    }

    const synthPresetTracks = this.resolveAudibleSynthTracks().map(played);

    // 1. Schedule actual stored MIDI clip notes (cached AudioBuffer sample if present, else Web Poly Synth).
    //    Tracks with no generated MIDI clip remain silent (no phantom chord pad / groove).
    for (const tr of synthPresetTracks) {
      if (this.samplers.frozen.has(tr.id)) continue;
      if (!tr.midiNotes || tr.midiNotes.length === 0) continue;
      const loopLengthBeats = tr.window?.beats ?? clipLength(tr.midiNotes, tr.loopBeats, barBeats);
      const beatInLoop = ((this.positionBeats % loopLengthBeats) + loopLengthBeats) % loopLengthBeats;
      const stepEndBeat = beatInLoop + stepBeatLen;
      for (const n of tr.midiNotes) {
        if (n.startBeat >= beatInLoop && n.startBeat < stepEndBeat) {
          const offsetSec = (n.startBeat - beatInLoop) * beatSec;
          const durationSec = Math.max(0.05, n.durationBeats * beatSec);
          const own = this.tracks.get(tr.id)?.presetId;
          const sampleBuf = this.resolveSampleBuffer([
            own,
            `${tr.id}:${n.pitch}`,
            tr.id,
            tr.role,
          ]);
          if (sampleBuf) {
            const playbackRate = Math.pow(2, (n.pitch - recordedKey(own, n.pitch)) / 12);
            playSample(this.ctx, this.voiceOutput(tr.id, this.voiceBus ?? this.masterGain), sampleBuf, {
              velocity: n.velocity,
              playbackRate,
              gainScale: tr.volume,
              pan: tr.pan,
              when: when + offsetSec,
              durationSec,
              trackSource: (src, extras) => this.trackSource(src, extras, true),
            });
          } else {
            playWebSynthNote({
              ctx: this.ctx,
              out: this.voiceOutput(tr.id, this.voiceBus ?? this.masterGain),
              preset: tr.preset,
              midiNote: n.pitch,
              velocity: n.velocity,
              when: when + offsetSec,
              durationSec,
              gainScale: tr.volume,
              pan: tr.pan,
              trackSource: (src, extras) => this.trackSource(src, extras, true),
            });
          }
        }
      }
    }

  }

  private audition = new BrowserNoteAudition();

  /** Plays one note as the track would play it, whether the scene plays or not. A muted track stays silent. */
  public async auditionNote(trackId: string, pitch: number, velocity: number, durationMs: number): Promise<void> {
    const track = this.tracks.get(trackId);
    if (!track) throw new Error('Cannot audition a note of an unknown track');
    const anySolo = Array.from(this.tracks.values()).some((t) => t.solo);
    if (track.muted || (anySolo && !track.solo)) return;
    const ctx = this.ensureContext();
    const bus = this.mixer.busInput(track.pluginId);
    const [note] = normalizeMidiNotes([{ pitch, velocity }]);
    if (!ctx || !bus || !note) return;
    if (!usesGrimoire()) await loadOwnSounds(ctx, new Map([[trackId, track]]));
    await this.audition.play({
      ctx, bus, track, effects: this.mixer.trackInsert(trackId, 'drawn'), note: { ...note, seconds: durationMs / 1000 },
      playWithoutGrimoire: (out, when, durationSec) => {
        const sample = this.resolveSampleBuffer([track.presetId, `${trackId}:${note.pitch}`, trackId, track.role]);
        if (sample) {
          playSample(ctx, out, sample, { velocity: note.velocity, playbackRate: Math.pow(2, (note.pitch - recordedKey(track.presetId, note.pitch)) / 12), when, durationSec });
        } else if (this.isDrumTrack(track)) {
          const drum = note.pitch === 60 ? drumVoicePitch(track.role) : note.pitch;
          this.triggerDrumMidiNote(drum, when, { trackId, audible: true, volume: track.volume * note.velocity, pan: track.pan });
        } else {
          const preset = getWebSynthPresetById(track.presetId) ?? resolveDefaultWebSynthPreset(track.pluginId, track.role);
          playWebSynthNote({ ctx, out, preset, midiNote: note.pitch, velocity: note.velocity, when, durationSec });
        }
      },
    });
  }

  private isDrumTrack(tr: TrackControlState): boolean {
    const pid = (tr.pluginId ?? '').toLowerCase();
    const role = (tr.role ?? '').toLowerCase();
    return (
      pid.includes('drum') ||
      role.includes('kick') ||
      role.includes('snare') ||
      role.includes('hat') ||
      role.includes('clap') ||
      role.includes('cymbal') ||
      role.includes('tom')
    );
  }

  private triggerDrumMidiNote(
    pitch: number,
    when: number,
    mix: { audible: boolean; volume: number; pan: number; trackId?: string },
  ): void {
    if (pitch === 35 || pitch === 36) {
      this.triggerKick(when, mix);
    } else if (pitch === 37 || pitch === 38 || pitch === 39 || pitch === 40) {
      this.triggerSnare(when, mix);
    } else if (pitch === 42 || pitch === 44 || pitch === 46) {
      this.triggerHat(when, mix);
    } else if (
      pitch === 41 ||
      pitch === 43 ||
      pitch === 45 ||
      pitch === 47 ||
      pitch === 48 ||
      pitch === 50
    ) {
      const tomFreqMap: Record<number, number> = {
        41: 90,
        43: 105,
        45: 125,
        47: 145,
        48: 165,
        50: 190,
      };
      this.triggerTom(when, tomFreqMap[pitch] ?? 120, mix);
    }
  }

  private resolveAudibleSynthTracks(): Array<{
    id: string;
    role?: string;
    pan: number;
    preset: WebSynthPreset;
    volume: number;
    midiNotes?: NormalizedMidiNote[];
    loopBeats?: number;
    window?: LoopWindow;
  }> {
    const anySolo = Array.from(this.tracks.values()).some((t) => t.solo);
    const out: Array<{
      id: string;
      role?: string;
      pan: number;
      preset: WebSynthPreset;
      volume: number;
      midiNotes?: NormalizedMidiNote[];
      loopBeats?: number;
      window?: LoopWindow;
    }> = [];
    for (const [id, tr] of this.tracks.entries()) {
      if (this.isDrumTrack(tr)) {
        continue;
      }
      const pid = (tr.pluginId ?? '').toLowerCase();
      const role = (tr.role ?? '').toLowerCase();
      if (!pid && !role && !tr.presetId && !tr.midiNotes?.length) continue;
      if (tr.muted || tr.volume <= 0 || (anySolo && !tr.solo)) continue;
      const preset = getWebSynthPresetById(tr.presetId) ?? resolveDefaultWebSynthPreset(tr.pluginId, tr.role);
      out.push({
        id,
        ...(tr.role ? { role: tr.role } : {}),
        pan: tr.pan,
        preset,
        volume: Number.isFinite(tr.volume) ? tr.volume : 1,
        ...(tr.midiNotes && tr.midiNotes.length > 0 ? { midiNotes: tr.midiNotes, loopBeats: tr.loopBeats } : {}),
        ...(tr.window ? { window: tr.window } : {}),
      });
    }
    return out;
  }

  private drumTuning(trackId?: string): number {
    const id = trackId && this.tracks.get(trackId)?.presetId;
    return id === 'web-drum-kit-deep' ? 0.72 : id === 'web-drum-kit-bright' ? 1.35 : 1;
  }

  private triggerKick(
    when: number,
    mixOverride?: { audible: boolean; volume: number; pan: number; trackId?: string },
  ): void {
    const ctx = this.ctx;
    const bus = this.voiceBus ?? this.masterGain;
    const out = bus && mixOverride?.trackId ? this.voiceOutput(mixOverride.trackId, bus) : bus;
    if (!ctx || !out) return;
    const mix = mixOverride ?? this.resolveVoiceMix('kick');
    if (!mix.audible) return;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    const tuning = this.drumTuning(mixOverride?.trackId);
    osc.frequency.setValueAtTime(140 * tuning, when);
    osc.frequency.exponentialRampToValueAtTime(42 * tuning, when + 0.12);
    gain.gain.setValueAtTime(Math.max(0.001, 0.9 * mix.volume), when);
    gain.gain.exponentialRampToValueAtTime(0.001, when + 0.18);
    osc.connect(gain);
    const outNodes = this.connectVoiceOut(ctx, gain, out, mix.pan);
    this.trackSource(osc as unknown as ActiveAudioSource, [
      gain as unknown as ActiveAudioSource,
      ...outNodes,
    ]);
    osc.start(when);
    osc.stop(when + 0.2);
  }

  private triggerSnare(
    when: number,
    mixOverride?: { audible: boolean; volume: number; pan: number; trackId?: string },
  ): void {
    const ctx = this.ctx;
    const bus = this.voiceBus ?? this.masterGain;
    const out = bus && mixOverride?.trackId ? this.voiceOutput(mixOverride.trackId, bus) : bus;
    if (!ctx || !out || !this.noiseBuffer) return;
    const mix = mixOverride ?? this.resolveVoiceMix('snare');
    if (!mix.audible) return;
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(1800 * this.drumTuning(mixOverride?.trackId), when);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(Math.max(0.001, 0.45 * mix.volume), when);
    gain.gain.exponentialRampToValueAtTime(0.001, when + 0.12);
    src.connect(filter);
    filter.connect(gain);
    const outNodes = this.connectVoiceOut(ctx, gain, out, mix.pan);
    this.trackSource(src as unknown as ActiveAudioSource, [
      filter as unknown as ActiveAudioSource,
      gain as unknown as ActiveAudioSource,
      ...outNodes,
    ]);
    src.start(when);
    src.stop(when + 0.14);
  }

  private triggerHat(
    when: number,
    mixOverride?: { audible: boolean; volume: number; pan: number; trackId?: string },
  ): void {
    const ctx = this.ctx;
    const bus = this.voiceBus ?? this.masterGain;
    const out = bus && mixOverride?.trackId ? this.voiceOutput(mixOverride.trackId, bus) : bus;
    if (!ctx || !out || !this.noiseBuffer) return;
    const mix = mixOverride ?? this.resolveVoiceMix('hat');
    if (!mix.audible) return;
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const filter = ctx.createBiquadFilter();
    filter.type = 'highpass';
    filter.frequency.setValueAtTime(7500 * this.drumTuning(mixOverride?.trackId), when);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(Math.max(0.001, 0.18 * mix.volume), when);
    gain.gain.exponentialRampToValueAtTime(0.001, when + 0.045);
    src.connect(filter);
    filter.connect(gain);
    const outNodes = this.connectVoiceOut(ctx, gain, out, mix.pan);
    this.trackSource(src as unknown as ActiveAudioSource, [
      filter as unknown as ActiveAudioSource,
      gain as unknown as ActiveAudioSource,
      ...outNodes,
    ]);
    src.start(when);
    src.stop(when + 0.05);
  }

  private triggerTom(
    when: number,
    baseFreqHz: number,
    mix: { audible: boolean; volume: number; pan: number; trackId?: string },
  ): void {
    const ctx = this.ctx;
    const bus = this.voiceBus ?? this.masterGain;
    const out = bus && mix?.trackId ? this.voiceOutput(mix.trackId, bus) : bus;
    if (!ctx || !out || !mix.audible) return;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    const startFreq = Math.max(60, Math.min(260, baseFreqHz * this.drumTuning(mix.trackId)));
    osc.frequency.setValueAtTime(startFreq, when);
    osc.frequency.exponentialRampToValueAtTime(Math.max(45, startFreq * 0.55), when + 0.14);
    gain.gain.setValueAtTime(Math.max(0.001, 0.65 * mix.volume), when);
    gain.gain.exponentialRampToValueAtTime(0.001, when + 0.2);
    osc.connect(gain);
    const outNodes = this.connectVoiceOut(ctx, gain, out, mix.pan);
    this.trackSource(osc as unknown as ActiveAudioSource, [
      gain as unknown as ActiveAudioSource,
      ...outNodes,
    ]);
    osc.start(when);
    osc.stop(when + 0.22);
  }

  /** What is at the output now, playing or stopped: a preview sounds while the deck stands still. */
  public getLevels(): StereoLevels {
    if (!this.analyserL || !this.analyserR || this.muted) {
      return {
        left: 0,
        right: 0,
        peakLeft: 0,
        peakRight: 0,
        leftDb: -96,
        rightDb: -96,
        active: false,
      };
    }
    this.analyserL.getFloatTimeDomainData(this.bufL);
    this.analyserR.getFloatTimeDomainData(this.bufR);
    let sumL = 0;
    let sumR = 0;
    let peakL = 0;
    let peakR = 0;
    for (let i = 0; i < this.bufL.length; i += 1) {
      const aL = Math.abs(this.bufL[i]);
      const aR = Math.abs(this.bufR[i]);
      sumL += aL * aL;
      sumR += aR * aR;
      if (aL > peakL) peakL = aL;
      if (aR > peakR) peakR = aR;
    }
    // The block is the audio time since the last read (the analyser window on the first read), so the motion
    // follows the audio clock, not the UI's polling rate.
    const now = this.ctx?.currentTime ?? 0;
    const rate = this.ctx?.sampleRate ?? 48000;
    const frames = this.lastMeterTime == null
      ? this.bufL.length
      : Math.max(0, Math.round((now - this.lastMeterTime) * rate));
    this.lastMeterTime = now;
    const reading = this.meter.process(
      [peakL, peakR], [sumL / this.bufL.length, sumR / this.bufR.length], coefficients(rate, frames),
    );
    const [rmsL, rmsR] = reading.rms;
    [this.lastPeakL, this.lastPeakR] = reading.peak;
    const leftDb = rmsL > 1e-5 ? linearToDbFloored(rmsL, -96) : -96;
    const rightDb = rmsR > 1e-5 ? linearToDbFloored(rmsR, -96) : -96;
    return {
      left: rmsL,
      right: rmsR,
      peakLeft: this.lastPeakL,
      peakRight: this.lastPeakR,
      leftDb,
      rightDb,
      active: this.playing || leftDb > -96 || rightDb > -96,
    };
  }
}

/** The effects' program is fetched when the page is idle, and after this time if it never is. */
const FX_RACK_FETCH_MS = 5_000;

let singleton: BrowserAudioEngine | null = null;

export function getBrowserAudioEngine(): BrowserAudioEngine {
  if (!singleton) {
    singleton = new BrowserAudioEngine();
    if (typeof window !== 'undefined') {
      // Fetched and compiled ahead, so that starting the program waits for neither (startFxRackWhileSilent).
      if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(() => fetchFxRackAhead(), { timeout: FX_RACK_FETCH_MS });
      else setTimeout(fetchFxRackAhead, FX_RACK_FETCH_MS);
      (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__ = {
        play: () => singleton!.play(),
        pause: () => singleton!.pause(),
        stop: () => singleton!.stop(),
        setMuted: (m: boolean) => singleton!.setMuted(m),
        setMasterPan: (pan: number) => singleton!.setMasterPan(pan),
        getMasterPan: () => singleton!.getMasterPan(),
        setTempo: (bpm: number) => singleton!.setTempo(bpm),
        setMetronomeEnabled: (enabled: boolean) => singleton!.setMetronomeEnabled(enabled),
        toggleMetronome: () => singleton!.toggleMetronome(),
        isMetronomeEnabled: () => singleton!.isMetronomeEnabled(),
        getState: () => singleton!.getState(),
        getLevels: () => singleton!.getLevels(),
      };
    }
  }
  return singleton;
}

function drumVoicePitch(role?: string | null): number {
  if (/snare|clap/i.test(role ?? '')) return 38;
  if (/hat|cymbal/i.test(role ?? '')) return 42;
  if (/tom/i.test(role ?? '')) return 45;
  return 36;
}
