// Browser-mode Web Audio sample decoder cache & velocity/pitch player.
// Keeps AudioBuffer memory bounded (mobile Safari safe) and guarantees clean node teardown.

export interface SampleActiveSource {
  stop?: (when?: number) => void;
  disconnect?: () => void;
  onended?: (() => void) | null;
}

export interface PlaySampleOptions {
  /** Normalized velocity in [0, 1] (values <= 0 skip scheduling). */
  velocity?: number;
  /** Playback rate multiplier clamped to [0.25, 4.0]. */
  playbackRate?: number;
  /** AudioContext time in seconds (must be finite and >= 0). */
  when?: number;
  /** Optional playback duration cap in seconds (must be finite and > 0). */
  durationSec?: number;
  /** Stereo pan clamped to [-1, 1]. */
  pan?: number;
  /** Additional gain multiplier clamped to [0, 2]. */
  gainScale?: number;
  /** Optional lifecycle hook matching BrowserAudioEngine.trackSource. */
  trackSource?: (src: SampleActiveSource, extras?: SampleActiveSource[]) => void;
}

export const DEFAULT_MAX_BUFFER_CACHE_ENTRIES = 64;
export const MIN_PLAYBACK_RATE = 0.25;
export const MAX_PLAYBACK_RATE = 4.0;

function clampFinite(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

function disconnectSafely(node: SampleActiveSource): void {
  try {
    node.disconnect?.();
  } catch {
    // Ignore already-disconnected nodes.
  }
}

export class BrowserSampleBufferCache {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, AudioBuffer>();

  constructor(maxEntries = DEFAULT_MAX_BUFFER_CACHE_ENTRIES) {
    this.maxEntries =
      Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : DEFAULT_MAX_BUFFER_CACHE_ENTRIES;
  }

  public get size(): number {
    return this.entries.size;
  }

  public has(key: string): boolean {
    return this.entries.has(key);
  }

  public get(key: string): AudioBuffer | null {
    const hit = this.entries.get(key);
    if (!hit) return null;
    // Promote to most-recently-used
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit;
  }

  public delete(key: string): boolean {
    return this.entries.delete(key);
  }

  public clear(): void {
    this.entries.clear();
  }

  public async decode(
    ctx: AudioContext | null | undefined,
    key: string,
    bytes: Uint8Array | ArrayBuffer | null | undefined,
  ): Promise<AudioBuffer | null> {
    if (!ctx || typeof ctx.decodeAudioData !== 'function' || !key || !bytes) {
      return null;
    }
    const cached = this.get(key);
    if (cached) return cached;

    let copy: ArrayBuffer;
    if (bytes instanceof Uint8Array) {
      if (bytes.byteLength === 0) return null;
      copy = bytes.slice().buffer;
    } else {
      if (bytes.byteLength === 0) return null;
      copy = bytes.slice(0);
    }

    let decoded: AudioBuffer;
    try {
      decoded = await ctx.decodeAudioData(copy);
    } catch {
      return null;
    }
    if (!decoded) return null;

    this.entries.set(key, decoded);
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
    return decoded;
  }
}

export function playSample(
  ctx: AudioContext | null | undefined,
  out: AudioNode | null | undefined,
  buffer: AudioBuffer | null | undefined,
  options: PlaySampleOptions = {},
): number {
  if (!ctx || !out || !buffer || typeof ctx.createBufferSource !== 'function' || typeof ctx.createGain !== 'function') {
    return 0;
  }

  const when = options.when ?? ctx.currentTime ?? 0;
  if (typeof when !== 'number' || !Number.isFinite(when) || when < 0) {
    return 0;
  }

  const velocity = clampFinite(options.velocity, 0, 1, 1);
  const gainScale = clampFinite(options.gainScale, 0, 2, 1);
  const finalGain = velocity * gainScale;
  if (!Number.isFinite(finalGain) || finalGain <= 0) {
    return 0;
  }

  const playbackRate = clampFinite(
    options.playbackRate,
    MIN_PLAYBACK_RATE,
    MAX_PLAYBACK_RATE,
    1.0,
  );
  const pan = clampFinite(options.pan, -1, 1, 0);

  const src = ctx.createBufferSource();
  src.buffer = buffer;
  if (src.playbackRate) {
    if (typeof src.playbackRate.setValueAtTime === 'function') {
      src.playbackRate.setValueAtTime(playbackRate, when);
    } else {
      src.playbackRate.value = playbackRate;
    }
  }

  const gainNode = ctx.createGain();
  if (gainNode.gain) {
    if (typeof gainNode.gain.setValueAtTime === 'function') {
      gainNode.gain.setValueAtTime(finalGain, when);
    } else {
      gainNode.gain.value = finalGain;
    }
  }

  src.connect(gainNode);
  const extras: SampleActiveSource[] = [gainNode as unknown as SampleActiveSource];

  if (pan !== 0 && typeof ctx.createStereoPanner === 'function') {
    const panner = ctx.createStereoPanner();
    if (panner.pan) {
      if (typeof panner.pan.setValueAtTime === 'function') {
        panner.pan.setValueAtTime(pan, when);
      } else {
        panner.pan.value = pan;
      }
    }
    gainNode.connect(panner);
    panner.connect(out);
    extras.push(panner as unknown as SampleActiveSource);
  } else {
    gainNode.connect(out);
  }

  if (options.trackSource) {
    options.trackSource(src as unknown as SampleActiveSource, extras);
  } else {
    src.onended = () => {
      disconnectSafely(src as unknown as SampleActiveSource);
      for (const node of extras) disconnectSafely(node);
    };
  }

  src.start(when);

  if (
    typeof options.durationSec === 'number' &&
    Number.isFinite(options.durationSec) &&
    options.durationSec > 0
  ) {
    const stopAt = when + options.durationSec;
    if (
      gainNode.gain &&
      typeof gainNode.gain.setValueAtTime === 'function' &&
      typeof gainNode.gain.linearRampToValueAtTime === 'function'
    ) {
      const fadeLen = Math.min(0.005, options.durationSec * 0.25);
      gainNode.gain.setValueAtTime(finalGain, Math.max(when, stopAt - fadeLen));
      gainNode.gain.linearRampToValueAtTime(0.0001, stopAt);
    }
    src.stop(stopAt);
  }

  return 1;
}

let singletonCache: BrowserSampleBufferCache | null = null;
export function getBrowserSampleBufferCache(): BrowserSampleBufferCache {
  if (!singletonCache) {
    singletonCache = new BrowserSampleBufferCache();
  }
  return singletonCache;
}
