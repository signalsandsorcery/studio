/** Cue points and trim windows of an audio file, for every host. Pure. */
import { CuePointsSchema } from '../types/audio-cue-points.types';
import type { PluginCuePoints, PluginTrimWindow } from '../types/plugin-sdk.types';

/** The cue points of a raw file, counted from the start of a trim window; those outside it are left out. */
export function shiftCuesForTrim(
  rawCues: PluginCuePoints | null,
  startSample: number,
  durationSamples: number,
): PluginCuePoints | null {
  if (!rawCues) return null;
  const beats = rawCues.beats
    .map((s) => s - startSample)
    .filter((s) => s >= 0 && s < durationSamples);
  const downbeat = rawCues.downbeat_sample - startSample;
  const downbeatInRange = downbeat >= 0 && downbeat < durationSamples;
  return parseCues({
    schema: 1,
    sample_rate: rawCues.sample_rate,
    detected_bpm: rawCues.detected_bpm,
    downbeat_sample: downbeatInRange ? downbeat : (beats[0] ?? 0),
    beats,
    detected_at: new Date().toISOString(),
  });
}

export function parseCues(raw: unknown): PluginCuePoints | null {
  const parsed = CuePointsSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function parseTrimWindow(raw: unknown): PluginTrimWindow | null {
  if (!raw || typeof raw !== 'object') return null;
  const { start_sample, duration_samples } = raw as Record<string, unknown>;
  if (!Number.isSafeInteger(start_sample) || !Number.isSafeInteger(duration_samples)) return null;
  const [start, length] = [Number(start_sample), Number(duration_samples)];
  return start >= 0 && length > 0 ? { start_sample: start, duration_samples: length } : null;
}
