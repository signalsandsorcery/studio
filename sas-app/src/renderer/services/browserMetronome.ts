// Browser-mode Web Audio metronome / count-in click helper.
// Accented downbeat (1200 Hz) and beat (800 Hz) with a crisp 25ms sine envelope,
// NaN/clamp safety, and automatic node teardown.

export interface MetronomeActiveSource {
  stop?: (when?: number) => void;
  disconnect?: () => void;
  onended?: (() => void) | null;
}

export interface MetronomeClickOptions {
  /** AudioContext time in seconds (must be finite and >= 0). */
  when?: number;
  /** True for bar downbeat (1200 Hz accent), false for other beats (800 Hz). */
  isDownbeat?: boolean;
  /** Peak gain clamped to [0, 1] (values <= 0 skip scheduling). */
  gain?: number;
  /** Click envelope duration in seconds clamped to [0.005, 0.25]. */
  durationSec?: number;
  /** Override downbeat frequency in Hz (default 1200 Hz). */
  downbeatHz?: number;
  /** Override regular beat frequency in Hz (default 800 Hz). */
  beatHz?: number;
  /** Optional lifecycle hook matching BrowserAudioEngine.trackSource. */
  trackSource?: (src: MetronomeActiveSource, extras?: MetronomeActiveSource[]) => void;
}

export const METRONOME_DOWNBEAT_HZ = 1200;
export const METRONOME_BEAT_HZ = 800;
export const METRONOME_CLICK_DURATION_SEC = 0.025;
export const METRONOME_DOWNBEAT_GAIN = 0.35;
export const METRONOME_BEAT_GAIN = 0.22;
export const METRONOME_CLICK_FLOOR_GAIN = 0.0001;
export const METRONOME_DOWNBEAT_NOTE = 86;
export const METRONOME_BEAT_NOTE = 79;
export const METRONOME_STORAGE_KEY = 'sas-studio-metronome-enabled';

export interface MetronomeClickWavOptions {
  /** Sample rate in Hz (clamped to [8000, 192000], integer, default 48000). */
  sampleRate: number;
  /** Tone frequency in Hz (clamped to [200, 4000]). */
  freqHz: number;
  /** Peak linear gain (clamped to [0, 1]). */
  peakGain: number;
  /** Click envelope duration in seconds (clamped to [0.005, 0.25], default 0.025). */
  durationSec?: number;
}

export interface MetronomeClickZone {
  low: number;
  high: number;
  root: number;
  bytes: ArrayBuffer;
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

/**
 * Synthesize a mono 16-bit PCM RIFF/WAVE click matching scheduleMetronomeClick:
 * exact sine frequency with exponential decay from peakGain to 0.0001 over durationSec.
 */
export function buildMetronomeClickWav(options: MetronomeClickWavOptions): ArrayBuffer {
  const sr = Math.round(clampFinite(options.sampleRate, 8000, 192000, 48000));
  const freqHz = clampFinite(options.freqHz, 200, 4000, METRONOME_BEAT_HZ);
  const peakGain = clampFinite(options.peakGain, 0, 1, METRONOME_BEAT_GAIN);
  const durationSec = clampFinite(options.durationSec, 0.005, 0.25, METRONOME_CLICK_DURATION_SEC);
  const numFrames = Math.max(1, Math.round(sr * durationSec));
  const dataSize = numFrames * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sr, true);
  view.setUint32(28, sr * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataSize, true);

  const hasEnvelope = peakGain > METRONOME_CLICK_FLOOR_GAIN;
  const decayRate = hasEnvelope
    ? Math.log(peakGain / METRONOME_CLICK_FLOOR_GAIN) / durationSec
    : 0;
  const twoPiFreq = 2 * Math.PI * freqHz;

  for (let i = 0; i < numFrames; i++) {
    if (!hasEnvelope || i === numFrames - 1) {
      view.setInt16(44 + i * 2, 0, true);
      continue;
    }
    const t = i / sr;
    const env = peakGain * Math.exp(-t * decayRate);
    const sample = Math.sin(twoPiFreq * t) * env;
    const pcm = Math.max(-32768, Math.min(32767, Math.round(sample * 32767)));
    view.setInt16(44 + i * 2, pcm, true);
  }

  return buffer;
}

/**
 * Build two non-overlapping drum-sampler zones for exact 1200 Hz (downbeat)
 * and 800 Hz (beat) metronome clicks played at native sample rate.
 */
export function buildMetronomeClickZones(sampleRate: number): MetronomeClickZone[] {
  return [
    {
      low: METRONOME_DOWNBEAT_NOTE,
      high: METRONOME_DOWNBEAT_NOTE,
      root: METRONOME_DOWNBEAT_NOTE,
      bytes: buildMetronomeClickWav({
        sampleRate,
        freqHz: METRONOME_DOWNBEAT_HZ,
        peakGain: METRONOME_DOWNBEAT_GAIN,
        durationSec: METRONOME_CLICK_DURATION_SEC,
      }),
    },
    {
      low: METRONOME_BEAT_NOTE,
      high: METRONOME_BEAT_NOTE,
      root: METRONOME_BEAT_NOTE,
      bytes: buildMetronomeClickWav({
        sampleRate,
        freqHz: METRONOME_BEAT_HZ,
        peakGain: METRONOME_BEAT_GAIN,
        durationSec: METRONOME_CLICK_DURATION_SEC,
      }),
    },
  ];
}

function resolveStorage(
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null,
): Pick<Storage, 'getItem' | 'setItem'> | null {
  if (storage !== undefined) return storage;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Ignore SecurityError in sandboxed contexts.
  }
  return null;
}

export function readMetronomePreference(
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null,
): boolean {
  try {
    const store = resolveStorage(storage);
    if (!store) return false;
    const raw = store.getItem(METRONOME_STORAGE_KEY);
    return raw === '1' || raw === 'true';
  } catch {
    return false;
  }
}

export function writeMetronomePreference(
  enabled: boolean,
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null,
): boolean {
  try {
    const store = resolveStorage(storage);
    if (!store) return false;
    store.setItem(METRONOME_STORAGE_KEY, enabled ? '1' : '0');
    return true;
  } catch {
    return false;
  }
}

export function toggleMetronomeState(
  current: boolean,
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null,
): { enabled: boolean; persisted: boolean } {
  const next = !current;
  const persisted = writeMetronomePreference(next, storage);
  return { enabled: next, persisted };
}

function clampFinite(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

function disconnectSafely(node: MetronomeActiveSource): void {
  try {
    node.disconnect?.();
  } catch {
    // Ignore already-disconnected nodes.
  }
}

export function scheduleMetronomeClick(
  ctx: AudioContext | null | undefined,
  out: AudioNode | null | undefined,
  options: MetronomeClickOptions = {},
): number {
  if (
    !ctx ||
    !out ||
    typeof ctx.createOscillator !== 'function' ||
    typeof ctx.createGain !== 'function'
  ) {
    return 0;
  }

  const when = options.when ?? ctx.currentTime ?? 0;
  if (typeof when !== 'number' || !Number.isFinite(when) || when < 0) {
    return 0;
  }

  const isDownbeat = Boolean(options.isDownbeat);
  const defaultGain = isDownbeat ? METRONOME_DOWNBEAT_GAIN : METRONOME_BEAT_GAIN;
  const peakGain = clampFinite(options.gain, 0, 1, defaultGain);
  if (peakGain <= 0) {
    return 0;
  }

  const durationSec = clampFinite(options.durationSec, 0.005, 0.25, METRONOME_CLICK_DURATION_SEC);
  const rawFreq = isDownbeat
    ? clampFinite(options.downbeatHz, 200, 4000, METRONOME_DOWNBEAT_HZ)
    : clampFinite(options.beatHz, 200, 4000, METRONOME_BEAT_HZ);

  const osc = ctx.createOscillator();
  const gainNode = ctx.createGain();
  osc.type = 'sine';
  if (osc.frequency && typeof osc.frequency.setValueAtTime === 'function') {
    osc.frequency.setValueAtTime(rawFreq, when);
  } else if (osc.frequency) {
    osc.frequency.value = rawFreq;
  }

  const stopAt = when + durationSec;
  if (gainNode.gain && typeof gainNode.gain.setValueAtTime === 'function') {
    gainNode.gain.setValueAtTime(peakGain, when);
    if (typeof gainNode.gain.exponentialRampToValueAtTime === 'function') {
      gainNode.gain.exponentialRampToValueAtTime(0.0001, stopAt);
    }
  } else if (gainNode.gain) {
    gainNode.gain.value = peakGain;
  }

  osc.connect(gainNode);
  gainNode.connect(out);

  const extras: MetronomeActiveSource[] = [gainNode as unknown as MetronomeActiveSource];
  if (options.trackSource) {
    options.trackSource(osc as unknown as MetronomeActiveSource, extras);
  } else {
    osc.onended = () => {
      disconnectSafely(osc as unknown as MetronomeActiveSource);
      for (const node of extras) disconnectSafely(node);
    };
  }

  osc.start(when);
  osc.stop(stopAt + 0.002);
  return 1;
}
