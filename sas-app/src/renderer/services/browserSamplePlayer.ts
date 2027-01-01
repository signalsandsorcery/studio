// Browser-mode Web Audio sample decoder cache & velocity/pitch player.
// Keeps AudioBuffer memory bounded (mobile Safari safe) and guarantees clean node teardown.

import {
  DEFAULT_MAX_SAMPLE_PACK_BYTES,
  isSafeSamplePackId,
} from '../../shared/audio/webSamplePackManifest';
import {
  type BrowserSamplePackCache,
  getBrowserSamplePackCache,
} from './browserSamplePackCache';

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

export interface LoadLocalSampleOptions {
  /** AudioContext used to decode audio bytes. */
  ctx?: AudioContext | null;
  /** Optional custom decoded AudioBuffer cache (defaults to singleton). */
  bufferCache?: BrowserSampleBufferCache;
  /** Optional custom raw byte persistence cache (defaults to singleton). */
  packCache?: BrowserSamplePackCache;
  /** Maximum accepted file size in bytes (defaults to 15 MiB). */
  maxBytes?: number;
}

export type LoadLocalSampleErrorCode =
  | 'INVALID_KEY'
  | 'OVERSIZED'
  | 'EMPTY_FILE'
  | 'NO_AUDIO_CONTEXT'
  | 'DECODE_FAILED';

export type LoadLocalSampleResult =
  | {
      ok: true;
      key: string;
      buffer: AudioBuffer;
      byteSize: number;
      stored: 'opfs' | 'cache' | 'memory' | 'rejected';
    }
  | {
      ok: false;
      code: LoadLocalSampleErrorCode;
      error: string;
    };

function isBlobLike(value: unknown): value is { size: number; arrayBuffer: () => Promise<ArrayBuffer> } {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    typeof (value as { arrayBuffer?: unknown }).arrayBuffer === 'function' &&
    typeof (value as { size?: unknown }).size === 'number'
  );
}

function isLoadOptionsObject(value: unknown): value is LoadLocalSampleOptions {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    ('ctx' in (value as object) ||
      'bufferCache' in (value as object) ||
      'packCache' in (value as object) ||
      'maxBytes' in (value as object))
  );
}

const tooLarge = (maxBytes: number): string => `This file is too large. The limit is ${Math.floor(maxBytes / 1_000_000)} MB.`;

export async function loadLocalSampleIntoEngine(
  key: string,
  fileOrBytes: Blob | Uint8Array | ArrayBuffer,
  ctxOrOptions?: AudioContext | LoadLocalSampleOptions | null,
): Promise<LoadLocalSampleResult> {
  if (!isSafeSamplePackId(key)) {
    return {
      ok: false,
      code: 'INVALID_KEY',
      error: 'This sound cannot be loaded here.',
    };
  }

  const opts: LoadLocalSampleOptions = isLoadOptionsObject(ctxOrOptions)
    ? ctxOrOptions
    : { ctx: ctxOrOptions ?? null };
  const maxBytes =
    typeof opts.maxBytes === 'number' && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
      ? Math.floor(opts.maxBytes)
      : DEFAULT_MAX_SAMPLE_PACK_BYTES;

  let bytes: Uint8Array;
  if (isBlobLike(fileOrBytes)) {
    if (fileOrBytes.size <= 0) {
      return { ok: false, code: 'EMPTY_FILE', error: 'This file is empty.' };
    }
    if (fileOrBytes.size > maxBytes) {
      return {
        ok: false,
        code: 'OVERSIZED',
        error: tooLarge(maxBytes),
      };
    }
    bytes = new Uint8Array(await fileOrBytes.arrayBuffer());
  } else if (fileOrBytes instanceof Uint8Array) {
    bytes = fileOrBytes;
  } else if (fileOrBytes instanceof ArrayBuffer) {
    bytes = new Uint8Array(fileOrBytes);
  } else {
    return { ok: false, code: 'EMPTY_FILE', error: 'This is not a sound file.' };
  }

  if (bytes.byteLength <= 0) {
    return { ok: false, code: 'EMPTY_FILE', error: 'This file is empty.' };
  }
  if (bytes.byteLength > maxBytes) {
    return {
      ok: false,
      code: 'OVERSIZED',
      error: tooLarge(maxBytes),
    };
  }

  const ctx = opts.ctx ?? null;
  if (!ctx || typeof ctx.decodeAudioData !== 'function') {
    return {
      ok: false,
      code: 'NO_AUDIO_CONTEXT',
      error: 'The sound is not running yet. Press Play once, then load the file again.',
    };
  }

  const bufferCache = opts.bufferCache ?? getBrowserSampleBufferCache();
  const packCache = opts.packCache ?? getBrowserSamplePackCache();

  const decoded = await bufferCache.decode(ctx, key, bytes);
  if (!decoded) {
    return {
      ok: false,
      code: 'DECODE_FAILED',
      error: 'This file could not be read as sound. Try a WAV file.',
    };
  }

  // Persist raw bytes locally ($0 server cost) only after successful decode
  const persistKey = key.startsWith('local-') ? key : `local-${key}`;
  const { stored } = await packCache.put(persistKey, bytes);

  return {
    ok: true,
    key,
    buffer: decoded,
    byteSize: bytes.byteLength,
    stored,
  };
}

export interface RemoveLocalSampleOptions {
  /** Optional custom decoded AudioBuffer cache (defaults to singleton). */
  bufferCache?: BrowserSampleBufferCache;
  /** Optional custom raw byte persistence cache (defaults to singleton). */
  packCache?: BrowserSamplePackCache;
}

export type RemoveLocalSampleResult =
  | {
      ok: true;
      key: string;
      evictedBuffer: boolean;
      removedPersisted: boolean;
    }
  | {
      ok: false;
      code: 'INVALID_KEY';
      error: string;
    };

export async function removeLocalSampleFromEngine(
  key: string,
  options?: RemoveLocalSampleOptions,
): Promise<RemoveLocalSampleResult> {
  if (!isSafeSamplePackId(key)) {
    return {
      ok: false,
      code: 'INVALID_KEY',
      error: 'Invalid sample key',
    };
  }
  const bufferCache = options?.bufferCache ?? getBrowserSampleBufferCache();
  const packCache = options?.packCache ?? getBrowserSamplePackCache();

  const evictedBuffer = bufferCache.delete(key);
  const persistKey = key.startsWith('local-') ? key : `local-${key}`;
  const removedPersisted = await packCache.delete(persistKey);

  return {
    ok: true,
    key,
    evictedBuffer,
    removedPersisted,
  };
}
