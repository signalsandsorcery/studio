/**
 * Audio cue points — sidecar metadata for Lyria-generated audio clips.
 *
 * Persisted on `audio_tracks.cue_points_json` (Migration 060) as a JSON
 * blob. Surfaced from the audio tool's `trim` command, which
 * already runs librosa beat + downbeat detection during the
 * post-Lyria alignment pass.
 *
 * The cue points describe the **trimmed output** WAV (the file at
 * `processed_file_path`), not the raw Lyria response. They tell the
 * UI where bar 1 lands and where each beat sits inside the clip the
 * user actually hears.
 *
 * Used by the manual offset slider (`OffsetScrubber`) to draw tick
 * marks and to drive snap-to-beat / snap-to-downbeat behavior.
 */

import { z } from 'zod';

/** JSON schema version. Bump when the shape changes incompatibly. */
export const CUE_POINTS_SCHEMA_VERSION = 1;

/**
 * Zod schema for runtime validation of cue_points_json blobs read out
 * of the DB. Rejects malformed or version-mismatched data so callers
 * always work with a vetted shape.
 */
export const CuePointsSchema = z.object({
  /** Schema version. Currently 1. */
  schema: z.literal(CUE_POINTS_SCHEMA_VERSION),
  /** Sample rate the beat positions are expressed in (typically 44100). */
  sample_rate: z.number().int().positive(),
  /**
   * BPM detected by librosa. May differ from the project BPM — that
   * difference drives the "BPM mismatch" warning chip in the UI.
   * Null when detection failed or wasn't run.
   */
  detected_bpm: z.number().positive().nullable(),
  /**
   * Sample position of the downbeat (bar 1, beat 1). Always in `beats`
   * — it's beats[downbeatIndex] for some index.
   */
  downbeat_sample: z.number().int().nonnegative(),
  /**
   * Monotone-increasing array of beat positions in samples. Length
   * is typically `bars * meter` but may be shorter if detection
   * stopped early or the audio was shorter than expected.
   */
  beats: z.array(z.number().int().nonnegative()),
  /** ISO-8601 timestamp of when detection ran. */
  detected_at: z.string(),
});

export type CuePoints = z.infer<typeof CuePointsSchema>;

/**
 * Parse a JSON string from `audio_tracks.cue_points_json` into a
 * validated CuePoints object. Returns null on parse error or schema
 * mismatch — callers treat null as "no cue data available".
 */
export function parseCuePointsJson(json: string | null | undefined): CuePoints | null {
  if (!json) return null;
  try {
    const raw = JSON.parse(json);
    const parsed = CuePointsSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Serialize a CuePoints object for storage in cue_points_json. Validates
 * via the schema first to refuse malformed writes.
 */
export function serializeCuePoints(cues: CuePoints): string {
  return JSON.stringify(CuePointsSchema.parse(cues));
}
