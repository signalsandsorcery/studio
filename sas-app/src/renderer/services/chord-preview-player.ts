/**
 * ChordPreviewPlayer
 *
 * Lightweight in-renderer chord preview. Plays a progression once, one
 * chord per bar as a full-bar hold at scene BPM, using the Web Audio API
 * with the desktop piano sample or, on Web, the engine's own electric piano.
 *
 * Design notes:
 * - Runs in its own `AudioContext`, independent of the engine output —
 *   safe to play simultaneously with main-deck playback.
 * - Web plays the Warm Electric Piano preset with a voice of the engine, as a track with that preset would.
 *   A page built without the engine plays it with the browser's own oscillators.
 * - Desktop loads the sample lazily on first `play()` and caches the decoded
 *   `AudioBuffer` for the instance's lifetime.
 * - If the desktop sample asset is absent (dev environment, missing resource),
 *   `play()` resolves without throwing and calls `onError`. The UI
 *   should present a disabled / explanatory state.
 * - No polyphony cap beyond what the voicing produces (≤5 notes per
 *   chord in practice). Master gain at -9 dB prevents clipping.
 * - METER (Migration 078): segment positions are chord-grid SLOTS (one per
 *   denominator beat of the scene's meter). A bar spans `slotsPerBar`
 *   (= numerator) slots and one slot lasts `qnPerSlot × 60/bpm` seconds
 *   (BPM always counts quarter notes). The optional `timeSignature` play
 *   option defaults to '4/4', where slot = quarter note and the scheduling
 *   math is byte-identical to the pre-meter player.
 */

import { chordSymbolToMidi, midiToPlaybackRate } from './chord-to-pitches';
import { isBrowserShimActive } from './browserModeAuth';
import { observePreview, recordDiagnostic } from './browserDiagnostics';
import { playWebSynthChord, type WebSynthActiveSource } from './browserPolySynth';
import { getWebSynthPresetById } from '../../shared/audio/webSynthPresets';
import {
  DEFAULT_TIME_SIGNATURE,
  parseTimeSignature,
  tryParseTimeSignature,
} from '../../shared/utils/time-signature';

const DEFAULT_SAMPLE_URL = './chord-preview/piano-c4.mp3';
const SAMPLE_REFERENCE_MIDI = 60; // C4 — must match the bundled sample's pitch
const DEFAULT_VOICING_OCTAVE = 4;
const MASTER_GAIN_DB = -9;
const WEB_PRESET = 'keys-warm-ep';
const WEB_VELOCITY = 0.85;
/** The engine's voice through this is as loud as the preview has always been. */
const ENGINE_GAIN_DB = -4;
const VOICE_ATTACK_SEC = 0.005;
const VOICE_RELEASE_SEC = 0.4;

interface EngineVoice {
  node: AudioWorkletNode;
  fader: { output: AudioNode };
  close(): void;
}

/** A voice of the engine beside the scene's. Null: this page is built without the engine. */
async function openEngineVoice(context: AudioContext): Promise<EngineVoice | null> {
  // Loaded when needed: Desktop's window has no use for it.
  const { usesGrimoire } = await import('./browserGrimoireControl');
  return usesGrimoire() ? (await import('./browserGrimoireSampler')).openTrackVoice(context, WEB_PRESET) : null;
}

function dbToLinear(db: number): number {
  return Math.pow(10, db / 20);
}

/** State observer fired each time the ringing chord advances. */
export type ChordPreviewListener = (event: ChordPreviewEvent) => void;

export type ChordPreviewEvent =
  | { type: 'start'; barIndex: number; totalBars: number; startQn?: number }
  | { type: 'advance'; barIndex: number; totalBars: number; startQn?: number }
  | { type: 'stop' }
  | { type: 'error'; message: string };

/**
 * A collapsed chord segment spanning [startQn, endQn) in absolute chord-grid
 * SLOTS from the start of the progression (slot = one denominator beat of the
 * scene's meter; for 4/4 a slot IS a quarter note, hence the field names).
 * Segments may start and end at ANY integer slot — sub-bar harmony previews
 * at its exact slot.
 */
export interface ChordPreviewSegment {
  /** Chord symbol, e.g. "A:min", "G:7", "Am". */
  symbol: string;
  startQn: number;
  endQn: number;
}

export interface ChordPreviewPlayOptions {
  /**
   * Legacy shape: chord symbols, one per bar (each rings a whole note).
   * Ignored when `segments` is provided.
   */
  chords?: string[];
  /**
   * Preferred shape: collapsed chord segments with explicit beat ranges.
   * Long holds re-attack at each barline (matching how repeated per-bar
   * chords have always sounded — and a decaying piano sample would fall
   * silent across a multi-bar hold otherwise); sub-bar segments attack at
   * their exact beat.
   */
  segments?: ChordPreviewSegment[];
  /** Scene BPM (quarter-note BPM, for every meter). */
  bpm: number;
  /** Octave for the chord root. Defaults to 4 (C4 = 60). */
  voicingOctave?: number;
  /**
   * The scene's time signature (Migration 078). Sets the bar length in slots
   * (= the numerator) and the slot duration (`qnPerSlot × 60/bpm` seconds —
   * 0.25 s per slot for 6/8 at 120 BPM). Defaults to '4/4', which schedules
   * byte-identically to the pre-meter player; unparseable values fall back
   * to '4/4'.
   */
  timeSignature?: string;
}

/** One scheduled attack: a segment clipped to a single bar. */
interface PreviewSlice {
  symbol: string;
  startQn: number;
  endQn: number;
  barIndex: number;
}

/** Slots per bar in the default (4/4) meter. */
const DEFAULT_SLOTS_PER_BAR = 4;

/**
 * Split segments at barlines into per-bar attack slices. A 2-bar hold becomes
 * two whole-bar slices (re-attack per bar); "G:7 on slots 2-4 of bar 1" stays
 * one slice starting mid-bar. `slotsPerBar` is the meter's numerator
 * (default 4 = the legacy 4/4 barline grid). Exported for tests.
 */
export function sliceSegmentsAtBarlines(
  segments: readonly ChordPreviewSegment[],
  slotsPerBar: number = DEFAULT_SLOTS_PER_BAR,
): PreviewSlice[] {
  const out: PreviewSlice[] = [];
  for (const seg of segments) {
    if (!seg.symbol || seg.endQn <= seg.startQn) continue;
    let cursor = seg.startQn;
    while (cursor < seg.endQn) {
      const barEnd = Math.floor(cursor / slotsPerBar) * slotsPerBar + slotsPerBar;
      const end = Math.min(seg.endQn, barEnd);
      out.push({
        symbol: seg.symbol,
        startQn: cursor,
        endQn: end,
        barIndex: Math.floor(cursor / slotsPerBar),
      });
      cursor = end;
    }
  }
  return out;
}

export class ChordPreviewPlayer {
  private readonly audioContextFactory: () => AudioContext;
  private readonly sampleUrl: string;
  private audioContext: AudioContext | null = null;
  private sampleBufferPromise: Promise<AudioBuffer | null> | null = null;
  private activeSources: Pick<WebSynthActiveSource, 'stop' | 'disconnect'>[] = [];
  private masterGain: GainNode | null = null;
  private voice: EngineVoice | null = null;
  private detachProbe?: () => void;
  private generation = 0;
  private advanceTimers: ReturnType<typeof setTimeout>[] = [];
  private listeners = new Set<ChordPreviewListener>();
  private playing = false;

  constructor(options?: {
    audioContextFactory?: () => AudioContext;
    sampleUrl?: string;
  }) {
    this.audioContextFactory =
      options?.audioContextFactory ??
      ((): AudioContext => new (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)());
    this.sampleUrl = options?.sampleUrl ?? DEFAULT_SAMPLE_URL;
  }

  /** Subscribe to playback events (chord advance, stop, error). Returns unsubscribe. */
  addListener(listener: ChordPreviewListener): () => void {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  }

  /** Whether a preview is currently playing. */
  isPlaying(): boolean {
    return this.playing;
  }

  /**
   * Play a chord progression. Returns when scheduling completes (not when
   * playback finishes). Emits listener events as the chord advances.
   * Safe to call while already playing — previous playback is stopped first.
   */
  async play(options: ChordPreviewPlayOptions): Promise<void> {
    this.stop();
    const generation = this.generation;

    const { bpm, voicingOctave = DEFAULT_VOICING_OCTAVE } = options;

    // Meter (Migration 078): slot geometry for scheduling. 4/4 (the default
    // and the unparseable-input fallback) yields slotsPerBar=4, qnPerSlot=1 —
    // byte-identical to the pre-meter player.
    const meter =
      tryParseTimeSignature(options.timeSignature ?? DEFAULT_TIME_SIGNATURE) ??
      parseTimeSignature(DEFAULT_TIME_SIGNATURE);

    // Normalize input to segments: the legacy one-chord-per-bar array maps to
    // whole-bar segments, which the slicer then re-emits unchanged — so the
    // legacy path schedules exactly as it always has.
    const segments: ChordPreviewSegment[] = options.segments
      ?? (options.chords ?? []).map((symbol, i) => ({
        symbol,
        startQn: i * meter.slotsPerBar,
        endQn: (i + 1) * meter.slotsPerBar,
      }));

    const slices = sliceSegmentsAtBarlines(segments, meter.slotsPerBar);
    if (slices.length === 0 || bpm <= 0) {
      return;
    }

    const context = this.getContext();
    if (context.state === 'suspended') {
      // Autoplay policies: user-gesture wakes the context.
      await context.resume().catch(() => undefined);
    }

    const preset = isBrowserShimActive(window.electronAPI)
      ? getWebSynthPresetById(WEB_PRESET) : undefined;
    const buffer = preset ? null : await this.loadSample(context);
    const voice = preset ? await openEngineVoice(context) : null;
    if (generation !== this.generation) {
      voice?.close();
      return;
    }
    if (!preset && !buffer) {
      this.emit({ type: 'error', message: `Chord preview sample not available at ${this.sampleUrl}` });
      return;
    }

    // One SLOT lasts qnPerSlot quarter notes (1 for /4 meters, 0.5 for /8) —
    // for 4/4 this is the legacy 60/bpm quarter-note beat exactly.
    const beatDurationSec = meter.qnPerSlot * (60 / bpm);
    const startTime = context.currentTime + 0.05; // small head-start to avoid underrun
    const totalBars = Math.ceil(slices[slices.length - 1].endQn / meter.slotsPerBar);

    this.playing = true;
    this.emit({ type: 'start', barIndex: slices[0].barIndex, totalBars, startQn: slices[0].startQn });

    // Master bus: one GainNode for the whole preview so stop() can duck everything.
    const masterGain = context.createGain();
    masterGain.gain.value = dbToLinear(voice ? ENGINE_GAIN_DB : MASTER_GAIN_DB);
    masterGain.connect(context.destination);
    this.masterGain = masterGain;
    this.voice = voice;
    voice?.fader.output.connect(masterGain);
    const notes: { id: number; key: number; velocity: number; frame: number; end: number }[] = [];
    const frameAt = (seconds: number): number => Math.round(seconds * context.sampleRate);
    if (preset) {
      recordDiagnostic('preview_start', bpm);
      this.detachProbe = observePreview(masterGain);
    }

    for (let i = 0; i < slices.length; i++) {
      const slice = slices[i];
      const sliceStartSec = startTime + slice.startQn * beatDurationSec;
      const sliceDurationSec = (slice.endQn - slice.startQn) * beatDurationSec;
      const midiNotes = chordSymbolToMidi(slice.symbol, voicingOctave);

      if (voice) {
        for (const key of midiNotes) {
          notes.push({ id: notes.length + 1, key, velocity: WEB_VELOCITY, frame: frameAt(sliceStartSec), end: frameAt(sliceStartSec + sliceDurationSec) });
        }
      } else if (preset) {
        playWebSynthChord({
          ctx: context, out: masterGain, preset, midiNotes,
          when: sliceStartSec, durationSec: sliceDurationSec,
          trackSource: (source, extras = []) => {
            this.activeSources.push(source, ...extras);
          },
        });
      } else if (buffer) {
        for (const midi of midiNotes) {
          const source = context.createBufferSource();
          source.buffer = buffer;
          source.playbackRate.value = midiToPlaybackRate(midi, SAMPLE_REFERENCE_MIDI);

          const envelope = context.createGain();
          // Small attack so the sample's own transient isn't clipped; long
          // release matches the piano sample's natural decay into silence.
          envelope.gain.setValueAtTime(0, sliceStartSec);
          envelope.gain.linearRampToValueAtTime(1, sliceStartSec + VOICE_ATTACK_SEC);
          envelope.gain.setValueAtTime(1, sliceStartSec + sliceDurationSec);
          envelope.gain.linearRampToValueAtTime(
            0,
            sliceStartSec + sliceDurationSec + VOICE_RELEASE_SEC
          );

          source.connect(envelope).connect(masterGain);
          source.start(sliceStartSec);
          source.stop(sliceStartSec + sliceDurationSec + VOICE_RELEASE_SEC);
          this.activeSources.push(source);
        }
      }

      // Schedule an advance notification at each slice start (skip the first —
      // already emitted as 'start'). barIndex keeps the bar-level highlight
      // working; startQn lets beat-level UIs follow sub-bar changes.
      if (i > 0) {
        const timerDelayMs = Math.max(0, (sliceStartSec - context.currentTime) * 1000);
        const timer = setTimeout(() => {
          if (!this.playing) return;
          this.emit({ type: 'advance', barIndex: slice.barIndex, totalBars, startQn: slice.startQn });
        }, timerDelayMs);
        this.advanceTimers.push(timer);
      }
    }

    voice?.node.port.postMessage({ type: 'notes', notes });

    // Schedule end-of-progression stop emit.
    const lastEndQn = slices[slices.length - 1].endQn;
    const totalMs = (startTime - context.currentTime + lastEndQn * beatDurationSec + VOICE_RELEASE_SEC) * 1000;
    const endTimer = setTimeout(() => this.stop(), Math.max(0, totalMs));
    this.advanceTimers.push(endTimer);
  }

  /** Cancel any scheduled sources and emit a stop event. */
  stop(): void {
    this.generation++;
    for (const timer of this.advanceTimers) clearTimeout(timer);
    this.advanceTimers = [];
    for (const source of this.activeSources) {
      try {
        source.stop?.();
      } catch {
        // Already stopped — ignore.
      }
      try {
        source.disconnect?.();
      } catch {
        // Already disconnected — ignore.
      }
    }
    this.activeSources = [];
    if (this.detachProbe) {
      this.detachProbe();
      this.detachProbe = undefined;
      recordDiagnostic('preview_stop');
    }
    this.masterGain?.disconnect();
    this.masterGain = null;
    this.voice?.close();
    this.voice = null;
    if (this.playing) {
      this.playing = false;
      this.emit({ type: 'stop' });
    }
  }

  /** Release the AudioContext and clear caches. Call when the owning component unmounts. */
  dispose(): void {
    this.stop();
    this.listeners.clear();
    if (this.audioContext) {
      this.audioContext.close().catch(() => undefined);
      this.audioContext = null;
    }
    this.sampleBufferPromise = null;
  }

  private getContext(): AudioContext {
    if (!this.audioContext) {
      this.audioContext = this.audioContextFactory();
    }
    return this.audioContext;
  }

  private async loadSample(context: AudioContext): Promise<AudioBuffer | null> {
    if (!this.sampleBufferPromise) {
      this.sampleBufferPromise = (async (): Promise<AudioBuffer | null> => {
        try {
          const response = await fetch(this.sampleUrl);
          if (!response.ok) return null;
          const arrayBuffer = await response.arrayBuffer();
          return await context.decodeAudioData(arrayBuffer);
        } catch {
          return null;
        }
      })();
    }
    return this.sampleBufferPromise;
  }

  private emit(event: ChordPreviewEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Listener errors shouldn't break playback scheduling.
      }
    }
  }
}
