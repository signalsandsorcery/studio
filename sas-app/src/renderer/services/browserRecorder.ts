/**
 * Recording a microphone in Web Studio: the input device, its level, and takes cut where the loop wraps.
 *
 * The microphone is open only while somebody looks at its level or a recording runs, never because the page loaded.
 * It is taken as it is: the browser's echo, noise and level processing are off, as they would change the sound.
 */
import { PluginError, type AudioInputDevice, type RecordingChunkFinalizedEvent, type RecordingEndedEvent, type RecordingInputReady } from '../../shared/types/plugin-sdk.types';
import type { RecordedPass, RecordingGap } from '../../shared/recording-gap';
import { outputDelay } from './browserFade';
import { BrowserTakes, takeWav, type MicrophoneBlock, type Take } from './browserTakes';

const INPUT_KEY = 'sas-web-audio-input';
const LATENCY_KEY = 'sas-web-recording-latency-samples';
/** Without a question about the level for this long, nobody looks at the meter and the microphone closes. */
const LEVEL_LEASE_MS = 2000;
/** A microphone that is not open by then is told, and the scene does not start. */
const OPENS_WITHIN_MS = 1000;
/** Opened for a take that does not come, it closes again after this long. */
const HELD_FOR_MS = 10_000;
const FLOOR_DB = -120;

export interface InputLevel { peakDb: number; peakLinear: number; clipped: boolean; active: boolean }

export interface RecorderHost {
  context(): AudioContext | null;
  /** The same, but only if it is there already: a page that has not been pressed yet makes none. */
  contextNow(): AudioContext | null;
  /** Keeps a finished file and answers the name a clip can be made from. */
  save(wav: Uint8Array<ArrayBuffer>): Promise<string>;
  /** Gives up what is only a second copy, because a file did not fit. */
  makeRoom?(recording: object): Promise<void>;
  /** The pass that plays, or the one that began at `wrapped`: its context time, and where in the scene it begins, in seconds. Null while nothing plays. */
  pass?(wrapped?: number): { at: number; from: number } | null;
  /** Why no recording can start now, or null. */
  refusal(): string | null;
}

interface Microphone {
  deviceId: string;
  stream: MediaStream;
  source: MediaStreamAudioSourceNode;
  tap: AudioWorkletNode;
}

interface Session {
  pluginId: string;
  takes: BrowserTakes;
  rate: number;
  saving: Promise<unknown>;
  kept: RecordingChunkFinalizedEvent[];
  /** What the browser had no room for. It is nowhere else. */
  unsaved: Int16Array[];
  passes: RecordedPass[];
  frames: number;
  failure: unknown;
  finishing: Promise<void> | null;
  stopped: boolean;
  /** Where in the scene each take begins, in frames. Undefined when nothing played, or after a cut that named no time. */
  places: (number | undefined)[];
}

interface Stopped { finalChunkPath: string; durationMs: number }
type TakeFinished = (pluginId: string, event: RecordingChunkFinalizedEvent, nextPlace: number | undefined, recording: object) => void;
type Sounding = (pluginId: string, samples: Int16Array, rate: number, place: number | undefined, recording: object) => void;
type Interrupted = (pluginId: string, event: RecordingEndedEvent, failure: unknown) => void;

/** The browser asks before it closes or reloads the page: what is being recorded is nowhere else yet. */
export const askBeforeLeaving = (event: BeforeUnloadEvent): void => {
  event.preventDefault();
  event.returnValue = '';
};

const NONE_CHOSEN = 'No microphone is chosen. Choose one in Settings, Audio In / Out.';

const denied = (message: string): PluginError => new PluginError('AUDIO_CAPTURE_DENIED', message);

const unplugged = (): PluginError => denied('The microphone was disconnected. Connect it again, or choose another one.');

function openFailure(error: unknown): PluginError {
  const name = error instanceof DOMException ? error.name : '';
  if (name === 'NotAllowedError') return denied('The browser does not let this page use the microphone. Allow it in the address bar, then try again.');
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return denied('The chosen microphone is not connected. Choose another one in Settings, Audio In / Out.');
  if (name === 'NotReadableError') return denied('Another app is using the microphone. Close it, then try again.');
  return denied(`The microphone could not be opened: ${error instanceof Error ? error.message : String(error)}`);
}

export class BrowserRecorder {
  private readonly modules = new WeakMap<AudioContext, Promise<void>>();
  private opening: Promise<Microphone> | null = null;
  private microphone: Microphone | null = null;
  private session: Session | null = null;
  private starting = false;
  /** The answer for a panel that stops a recording which has just ended by itself. */
  private over: Stopped | null = null;
  /** Of the last microphone that was open: a panel asks after the take, when it is closed again. */
  private inputLatency = 0;
  private peak = 0;
  private clipped = false;
  private lastAsked = 0;
  private lease: ReturnType<typeof setInterval> | null = null;
  /** Until then the open microphone waits for the take it was opened for. */
  private heldUntil = 0;
  private readonly changed = new Set<(deviceId: string) => void>();
  private readonly interrupted = new Set<Interrupted>();
  private readonly unsaved = new Set<(parts: readonly Int16Array[], rate: number) => void>();
  private readonly began = new Set<(recording: object) => void>();
  private readonly ended = new Set<(takes: readonly RecordingChunkFinalizedEvent[], recording: object) => void>();
  private readonly finished = new Set<TakeFinished>();
  private readonly sounding = new Set<Sounding>();
  private readonly gaps = new Set<(gap: RecordingGap, rate: number, passes: readonly RecordedPass[]) => void>();

  constructor(private readonly host: RecorderHost, private readonly workletUrl: string) {
    // A microphone was plugged in or pulled out: the page asks again what there is.
    globalThis.navigator?.mediaDevices?.addEventListener?.('devicechange', () => this.tellChanged());
  }

  /** `nextPlace`: where in the scene the pass after this take begins, in frames, when that is known. */
  onTakeFinished(listener: TakeFinished): () => void {
    this.finished.add(listener);
    return () => { this.finished.delete(listener); };
  }

  /** The recording's sound as it comes in, without a hole. `place`: where in the scene its first pass begins, in frames. */
  onSound(listener: Sounding): () => void {
    this.sounding.add(listener);
    return () => { this.sounding.delete(listener); };
  }

  /** A recording ended by itself, after its takes were told. */
  onInterrupted(listener: Interrupted): () => void {
    this.interrupted.add(listener);
    return () => { this.interrupted.delete(listener); };
  }

  /** The recording is over, and this part of it could not be saved. */
  onUnsaved(listener: (parts: readonly Int16Array[], rate: number) => void): () => void {
    this.unsaved.add(listener);
    return () => { this.unsaved.delete(listener); };
  }

  /** A recording has begun. `recording` is the same object in every event of it. */
  onBegan(listener: (recording: object) => void): () => void {
    this.began.add(listener);
    return () => { this.began.delete(listener); };
  }

  /** A recording was stopped: all its takes, in order. */
  onEnded(listener: (takes: readonly RecordingChunkFinalizedEvent[], recording: object) => void): () => void {
    this.ended.add(listener);
    return () => { this.ended.delete(listener); };
  }

  /** The recording is over, and sound of the microphone is missing in it. */
  onGap(listener: (gap: RecordingGap, rate: number, passes: readonly RecordedPass[]) => void): () => void {
    this.gaps.add(listener);
    return () => { this.gaps.delete(listener); };
  }

  onInputChanged = (listener: (deviceId: string) => void): (() => void) => {
    this.changed.add(listener);
    return () => { this.changed.delete(listener); };
  };

  async inputs(): Promise<AudioInputDevice[]> {
    const media = globalThis.navigator?.mediaDevices;
    if (!media?.enumerateDevices) throw denied('This browser cannot record. It has no access to a microphone.');
    const found = (await media.enumerateDevices()).filter((d) => d.kind === 'audioinput');
    // Before permission a browser hides the names and gives an empty id: one entry then stands for "the microphone".
    return found.filter((d, i) => d.deviceId !== '' || i === 0).map((d, i) => ({
      deviceId: d.deviceId || 'default',
      label: d.label || (i === 0 ? 'Microphone' : `Microphone ${i + 1}`),
      isDefault: d.deviceId === 'default' || (i === 0 && !found.some((other) => other.deviceId === 'default')),
      channelCount: 1,
    }));
  }

  chosenInput(): string | null { return localStorage.getItem(INPUT_KEY) || null; }

  async currentInput(): Promise<AudioInputDevice | null> {
    const chosen = this.chosenInput();
    if (!chosen) return null;
    const device = (await this.inputs()).find((d) => d.deviceId === chosen);
    if (!device) throw denied('The chosen microphone is not connected. Choose another one in Settings, Audio In / Out.');
    return device;
  }

  /** Opens the new microphone once, so the browser asks for permission while the musician is choosing. */
  async chooseInput(deviceId: string): Promise<void> {
    if (this.session || this.starting) throw new PluginError('VALIDATION_ERROR', 'Stop recording before you change the microphone.');
    await this.close();
    if (deviceId) {
      this.lastAsked = Date.now();
      await this.open(deviceId);
      localStorage.setItem(INPUT_KEY, deviceId);
    } else {
      localStorage.removeItem(INPUT_KEY);
    }
    this.tellChanged();
  }

  /** Asking is what keeps the microphone open: it closes soon after the last meter is gone. */
  level(): InputLevel {
    this.lastAsked = Date.now();
    const chosen = this.chosenInput();
    if (chosen && !this.microphone && !this.opening && !this.starting) this.open(chosen).catch(() => undefined);
    const active = this.microphone !== null;
    const peakLinear = active ? this.peak : 0;
    this.peak = 0;
    return { active, peakLinear, peakDb: peakLinear > 0 ? Math.max(FLOOR_DB, 20 * Math.log10(peakLinear)) : FLOOR_DB, clipped: this.clipped };
  }

  clearClip(): void { this.clipped = false; }

  /** How late a sound played now comes back through the microphone. Measured by hand if set, else the browser's own figures. */
  latencySamples(): number {
    const set = Number(localStorage.getItem(LATENCY_KEY) ?? NaN);
    if (Number.isFinite(set)) return set;
    const ctx = this.host.contextNow();
    if (!ctx) return 0;
    return Math.round((outputDelay(ctx) + this.inputLatency) * ctx.sampleRate);
  }

  /** Whether that is the true figure. A browser says 0 for the way out while its sound has only just begun, and some always do. */
  latencyKnown(): boolean {
    return Number.isFinite(Number(localStorage.getItem(LATENCY_KEY) ?? NaN)) || (this.host.contextNow()?.outputLatency ?? 0) > 0;
  }

  setLatencySamples(samples: number): void {
    if (!Number.isFinite(samples)) throw new PluginError('VALIDATION_ERROR', 'The recording latency must be a number of samples.');
    localStorage.setItem(LATENCY_KEY, String(Math.round(samples)));
  }

  /** Opens the microphone for a take whose scene starts only when it is open. It stays open until `start`, `stop`, or ten seconds from now. */
  async prepare(deviceId?: string): Promise<RecordingInputReady> {
    const refused = (reason: string): RecordingInputReady => { this.heldUntil = 0; return { active: false, reason }; };
    if (this.session || this.starting) return { active: false, reason: 'A recording is already running.' };
    const refusal = this.host.refusal();
    if (refusal) return refused(refusal);
    const chosen = deviceId || this.chosenInput();
    if (!chosen) return refused(NONE_CHOSEN);
    this.heldUntil = Date.now() + HELD_FOR_MS;
    let late: ReturnType<typeof setTimeout> | undefined;
    try {
      const mic = await Promise.race([this.openOnly(chosen), new Promise<null>((done) => { late = setTimeout(() => done(null), OPENS_WITHIN_MS); })]);
      if (!mic) return refused('The microphone was not open after a second. If the browser asks whether this page may use it, allow it. Then record again.');
      return this.microphone === mic ? { active: true } : refused(unplugged().message);
    } catch (error) {
      return refused(error instanceof Error ? error.message : String(error));
    } finally {
      clearTimeout(late);
    }
  }

  /** This microphone and no other. */
  private async openOnly(deviceId: string): Promise<Microphone> {
    // The meter may be opening its own microphone at this moment.
    await this.opening?.catch(() => undefined);
    if (this.microphone && this.microphone.deviceId !== deviceId) await this.close();
    return this.open(deviceId);
  }

  async start(pluginId: string, deviceId?: string): Promise<void> {
    if (this.session || this.starting) throw new PluginError('VALIDATION_ERROR', 'A recording is already running.');
    const refusal = this.host.refusal();
    if (refusal) throw new PluginError('VALIDATION_ERROR', refusal);
    const chosen = deviceId || this.chosenInput();
    if (!chosen) throw denied(NONE_CHOSEN);
    this.starting = true;
    this.heldUntil = 0;
    try {
      const mic = await this.openOnly(chosen);
      if (this.microphone !== mic) throw unplugged();
      const { tap } = mic;
      this.over = null;
      const rate = tap.context.sampleRate;
      const session: Session = {
        pluginId, rate, saving: Promise.resolve(), kept: [], unsaved: [], passes: [], frames: 0, failure: null, finishing: null, stopped: false, places: [],
        takes: new BrowserTakes(rate, (take) => this.keep(session, take), () => {
          const pass = this.host.pass?.() ?? null;
          session.places = [pass ? Math.round(pass.from * rate) : undefined];
          return pass && Math.round(pass.at * rate);
        }, (samples) => { for (const listener of [...this.sounding]) listener(pluginId, samples, rate, session.places[0], session); }),
      };
      this.session = session;
      for (const listener of [...this.began]) listener(session);
      window.addEventListener('beforeunload', askBeforeLeaving);
    } finally {
      this.starting = false;
    }
  }

  /** The loop wrapped at this context time. Without one, the take is cut where the sound is now. */
  boundary(ns?: number): void {
    const now = (this.host.context()?.currentTime ?? 0) * 1e9;
    const { session } = this;
    if (!session) return;
    const exact = typeof ns === 'number' && ns >= 0;
    // Asked for this wrap: the loop markers may have been moved since the last one, or just after it.
    const pass = exact ? this.host.pass?.(ns / 1e9) : null;
    const place = !exact ? undefined : pass ? Math.round(pass.from * session.rate) : session.places.at(-1);
    session.takes.cutAt(exact ? ns : now, () => session.places.push(place));
  }

  async stop(): Promise<Stopped> {
    const { session, over } = this;
    // Prepared, and its scene did not start: there is no take, only a microphone that is no longer needed.
    if (!session && this.heldUntil > Date.now()) {
      this.heldUntil = 0;
      return { finalChunkPath: '', durationMs: 0 };
    }
    this.over = null;
    // It ended by itself a moment ago, and the panel closes it now.
    if (!session && over) return over;
    if (!session || session.stopped) throw new PluginError('VALIDATION_ERROR', 'No recording is running.');
    session.stopped = true;
    await this.finish(session);
    if (session.failure) throw session.failure;
    if (session.kept.length === 0) throw denied('The microphone gave no sound.');
    return this.answer(session);
  }

  private answer({ kept, frames, rate }: Session): Stopped {
    return { finalChunkPath: kept.at(-1)?.filePath ?? '', durationMs: Math.round((frames / rate) * 1000) };
  }

  /** Once for each recording, whoever ends it. */
  private finish(session: Session): Promise<void> {
    session.finishing ??= (async () => {
      await this.drain();
      this.session = null;
      session.takes.end();
      await session.saving;
      // A new recording may have started while the last take was saved.
      if (!this.session) window.removeEventListener('beforeunload', askBeforeLeaving);
      for (const listener of [...this.ended]) listener(session.kept, session);
      const { gap } = session.takes;
      if (gap) for (const listener of [...this.gaps]) listener(gap, session.rate, session.passes);
      if (session.unsaved.length > 0) for (const listener of [...this.unsaved]) listener(session.unsaved, session.rate);
    })();
    return session.finishing;
  }

  /** The recording cannot go on. What was heard until now is kept, as with Stop. */
  private async interrupt(session: Session, reason: string): Promise<void> {
    if (session.finishing) return;
    await this.finish(session);
    if (!session.stopped && !this.session && !this.starting) this.over = this.answer(session);
    const event = { reason, empty: session.kept.length === 0 };
    for (const listener of [...this.interrupted]) listener(session.pluginId, event, session.failure);
  }

  /** The microphone's last block, then a new tap for whoever still looks at the level. */
  private async drain(): Promise<void> {
    const mic = this.microphone;
    if (!mic) return;
    await new Promise<void>((resolve) => {
      const late = setTimeout(resolve, 500);
      mic.tap.port.addEventListener('message', (e: MessageEvent<{ end?: boolean }>) => {
        if (e.data.end) { clearTimeout(late); resolve(); }
      });
      mic.tap.port.postMessage('end');
    });
    await this.close();
  }

  private keep(session: Session, take: Take): void {
    session.frames += take.samples.length;
    session.passes.push({ number: take.index + 1, start: take.start, end: take.end });
    const wav = takeWav(take.samples, session.rate);
    const deckPositionFrames = session.places[take.index];
    // One after the other: the panel hears of the takes in their order.
    session.saving = session.saving.then(async () => {
      const filePath = await this.host.save(wav).catch(async (error: unknown) => {
        if (!this.host.makeRoom) throw error;
        await this.host.makeRoom(session);
        return this.host.save(wav);
      });
      const event: RecordingChunkFinalizedEvent = {
        filePath, chunkIndex: take.index, durationMs: Math.round((take.samples.length / session.rate) * 1000),
        sampleRate: session.rate, channels: 1, recorderSampleStart: take.start, recorderSampleEnd: take.end,
        boundaryHostTimeNs: take.boundaryNs ?? -1,
        ...(deckPositionFrames === undefined ? {} : { deckPositionFrames }),
      };
      session.kept.push(event);
      for (const listener of [...this.finished]) listener(session.pluginId, event, session.places[take.index + 1], session);
    }).catch((error: unknown) => {
      session.failure ??= error;
      session.unsaved.push(take.samples);
      void this.interrupt(session, 'noSpace');
    });
  }

  private open(deviceId: string): Promise<Microphone> {
    if (this.microphone?.deviceId === deviceId) return Promise.resolve(this.microphone);
    this.opening ??= this.openNow(deviceId).finally(() => { this.opening = null; });
    return this.opening;
  }

  private async openNow(deviceId: string): Promise<Microphone> {
    const ctx = this.host.context();
    const media = globalThis.navigator?.mediaDevices;
    if (!ctx?.audioWorklet || !media?.getUserMedia) throw denied('This browser cannot record. It has no access to a microphone.');
    let loaded = this.modules.get(ctx);
    if (!loaded) {
      loaded = ctx.audioWorklet.addModule(this.workletUrl).catch((error: unknown) => {
        this.modules.delete(ctx);
        console.warn('The recorder was not loaded:', error);
        throw denied('The recorder could not be loaded. Check your connection, then record again.');
      });
      this.modules.set(ctx, loaded);
    }
    await loaded;
    let stream: MediaStream;
    try {
      stream = await media.getUserMedia({ audio: {
        ...(deviceId === 'default' ? {} : { deviceId: { exact: deviceId } }),
        channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false,
      } });
    } catch (error) {
      throw openFailure(error);
    }
    const [track] = stream.getAudioTracks();
    // It went while it was opened: its 'ended' has come and gone.
    if (track.readyState === 'ended') throw unplugged();
    const source = ctx.createMediaStreamSource(stream);
    const tap = new AudioWorkletNode(ctx, 'microphone-tap', {
      numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit',
    });
    const { latency } = track.getSettings() as MediaTrackSettings & { latency?: number };
    this.inputLatency = latency ?? 0;
    const mic: Microphone = { deviceId, stream, source, tap };
    tap.port.addEventListener('message', (e: MessageEvent<Partial<MicrophoneBlock>>) => {
      if (e.data.samples) this.heard(e.data as MicrophoneBlock);
    });
    tap.port.start();
    source.connect(tap);
    // A node that leads nowhere may not run. Its output is silent, so the microphone is never heard back.
    tap.connect(ctx.destination);
    track.addEventListener('ended', () => {
      if (this.microphone !== mic) return;
      if (this.session) void this.interrupt(this.session, 'deviceLost');
      else void this.close();
      this.tellChanged();
    });
    this.microphone = mic;
    this.lease ??= setInterval(() => {
      if (!this.needed() && Date.now() - this.lastAsked > LEVEL_LEASE_MS) void this.close();
    }, LEVEL_LEASE_MS / 2);
    return mic;
  }

  private heard(block: MicrophoneBlock): void {
    this.peak = Math.max(this.peak, block.peak);
    if (block.peak >= 0.999) this.clipped = true;
    this.session?.takes.add(block);
  }

  /** A recording has the microphone, or is about to. */
  private needed(): boolean { return this.session !== null || this.starting || this.heldUntil > Date.now(); }

  /** Closes the microphone now, unless a recording needs it. */
  async release(): Promise<void> {
    if (!this.needed()) await this.close();
  }

  private async close(): Promise<void> {
    await this.opening?.catch(() => undefined);
    const mic = this.microphone;
    this.microphone = null;
    this.peak = 0;
    if (this.lease) clearInterval(this.lease);
    this.lease = null;
    if (!mic) return;
    mic.source.disconnect();
    mic.tap.disconnect();
    mic.tap.port.close();
    for (const track of mic.stream.getTracks()) track.stop();
  }

  private tellChanged(): void {
    for (const listener of [...this.changed]) listener(this.chosenInput() ?? '');
  }
}
