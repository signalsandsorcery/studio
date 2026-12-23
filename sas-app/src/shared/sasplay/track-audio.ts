/** The audio file a track of a song names. Pure, for every host. */
/** Where a WAV of this browser is. */
export interface KeptAudio { sha256: string; storage: 'opfs' | 'idb' }
/**
 * What a track's `meta.audio` names. `offset` moves the file against the scene's start, in frames of its own `rate`:
 * later when it is positive, with that many first frames skipped when it is negative.
 */
export interface TrackAudio extends KeptAudio { rate?: number; frames?: number; offset?: number }

export function isTrackAudio(value: unknown): value is TrackAudio {
  if (!value || typeof value !== 'object') return false;
  const { sha256, storage } = value as Record<string, unknown>;
  return typeof sha256 === 'string' && /^[a-f0-9]{64}$/.test(sha256) && (storage === 'opfs' || storage === 'idb');
}

const MAX_RATE = 768_000;
/**
 * `meta.audio` of a song file. A place that is damaged or out of range is dropped, so the file plays from the scene's start.
 */
export function openedAudio(audio: unknown): unknown {
  if (!isTrackAudio(audio)) return audio;
  const { rate, frames, offset, ...file } = audio as unknown as Record<string, unknown>;
  if (rate === undefined && frames === undefined && offset === undefined) return audio;
  const whole = (n: unknown, from: number, to = Number.MAX_SAFE_INTEGER): n is number => Number.isSafeInteger(n) && Number(n) >= from && Number(n) <= to;
  return whole(rate, 1, MAX_RATE) && whole(frames, 1) && (offset === undefined || whole(offset, 1 - frames)) ? audio : file;
}
