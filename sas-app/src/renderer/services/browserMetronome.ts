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
