/**
 * audio-clip-edit-service — shared core for audio-clip editing (offset
 * nudge, destructive trim commit, cue/state reads) on plugin audio tracks
 * (stems / loops / texture panels).
 *
 * Lane-B-style extraction (2026-07-26, Tier-B 3): the renderer panels reach
 * these operations through PluginHost methods (`setAudioOffsetSamples`,
 * `commitTrimWindow` in plugin-host-mixins/audio-clip.ts), which used to be
 * the ONLY implementation — welded to host-instance state (assertOwned,
 * dataService, activeSceneId). The agent tools need the same operations
 * without a PluginHost, so the bodies live HERE with an explicit
 * {@link AudioClipEditCtx}; the mixin methods delegate (ownership asserts +
 * ctx resolution stay host-side).
 *
 * State model (all scene-scoped plugin_data under the OWNING plugin):
 *   track:<dbId>:raw_audio_file_path — pristine source WAV (never edited)
 *   track:<dbId>:audio_file_path     — what the engine clip currently plays
 *   track:<dbId>:offset_samples      — signed alignment nudge (negative = the clip head skipped, S-474)
 *   track:<dbId>:raw_cue_points      — beats/downbeat in RAW coordinates
 *   track:<dbId>:cue_points          — beats/downbeat in CURRENT-clip coords
 *   track:<dbId>:trim_window         — last committed/staged trim rectangle
 *
 * ⚠ Coordinate discipline: cue samples are in the file's OWN sample domain
 * (cue_points.sample_rate); the offset is quantized in that same domain.
 * Trims cut the RAW file (raw cues shift by -startSample); the committed
 * clip always re-seats at position 0 with offset reset to 0.
 */

import * as fsSync from 'fs';
import * as path from 'path';
import type { EngineClient } from '../../audio-engine/engine-client';
import type { PluginCuePoints, PluginTrimWindow } from '../../shared/types/plugin-sdk.types';
import { CuePointsSchema } from '../../shared/types/audio-cue-points.types';
import { PluginDataService } from './plugin-data-service';
import { getConsistentUserDataPath } from '../../shared/paths';

export interface AudioClipEditCtx {
  projectId: string;
  /** Owning plugin id — namespaces every scene-data key. */
  pluginId: string;
  /** DB scene uuid the track lives in. */
  sceneId: string;
  /** tracks.id (DB uuid). */
  dbId: string;
  engineTrackId: string;
}

const key = (ctx: AudioClipEditCtx, suffix: string): string => `track:${ctx.dbId}:${suffix}`;

/** Injectable data-service seam: the PluginHost mixin passes ITS instance
 *  (identical pluginId/projectId scoping, but keeps the host's single source
 *  of truth); agent tools omit it and one is constructed from ctx. */
export interface AudioClipEditDeps {
  ds?: PluginDataService;
}

function pds(ctx: AudioClipEditCtx, deps?: AudioClipEditDeps): PluginDataService {
  return deps?.ds ?? new PluginDataService(ctx.pluginId, ctx.projectId);
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export interface AudioClipEditState {
  rawAudioFilePath: string | null;
  audioFilePath: string | null;
  offsetSamples: number;
  cuePoints: PluginCuePoints | null;
  rawCuePoints: PluginCuePoints | null;
  trimWindow: PluginTrimWindow | null;
}

function parseCues(raw: unknown): PluginCuePoints | null {
  if (raw == null) return null;
  const parsed = CuePointsSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function parseTrimWindow(raw: unknown): PluginTrimWindow | null {
  if (
    raw &&
    typeof raw === 'object' &&
    'start_sample' in raw &&
    'duration_samples' in raw
  ) {
    const v = raw as { start_sample: unknown; duration_samples: unknown };
    if (
      typeof v.start_sample === 'number' &&
      Number.isInteger(v.start_sample) &&
      v.start_sample >= 0 &&
      typeof v.duration_samples === 'number' &&
      Number.isInteger(v.duration_samples) &&
      v.duration_samples > 0
    ) {
      return { start_sample: v.start_sample, duration_samples: v.duration_samples };
    }
  }
  return null;
}

export function readClipEditState(
  ctx: AudioClipEditCtx,
  deps?: AudioClipEditDeps,
): AudioClipEditState {
  const ds = pds(ctx, deps);
  const rawPath = ds.get('scene', ctx.sceneId, key(ctx, 'raw_audio_file_path'));
  const audioPath = ds.get('scene', ctx.sceneId, key(ctx, 'audio_file_path'));
  const offsetRaw = ds.get('scene', ctx.sceneId, key(ctx, 'offset_samples'));
  return {
    rawAudioFilePath: typeof rawPath === 'string' && rawPath.length > 0 ? rawPath : null,
    audioFilePath: typeof audioPath === 'string' && audioPath.length > 0 ? audioPath : null,
    offsetSamples:
      typeof offsetRaw === 'number' && Number.isInteger(offsetRaw) ? offsetRaw : 0,
    cuePoints: parseCues(ds.get('scene', ctx.sceneId, key(ctx, 'cue_points'))),
    rawCuePoints: parseCues(ds.get('scene', ctx.sceneId, key(ctx, 'raw_cue_points'))),
    trimWindow: parseTrimWindow(ds.get('scene', ctx.sceneId, key(ctx, 'trim_window'))),
  };
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/**
 * Shift RAW-domain cue points into a trimmed clip's coordinate system:
 * beats outside [startSample, startSample+durationSamples) drop; survivors
 * shift by -startSample; the downbeat falls back to the first surviving
 * beat when it left the window. Returns null when nothing validates.
 * (Same rule as the panel commit — the trim-range DSP does not re-detect
 * beats; we already know where they are.)
 */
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
  const candidate: PluginCuePoints = {
    schema: 1,
    sample_rate: rawCues.sample_rate,
    detected_bpm: rawCues.detected_bpm,
    downbeat_sample: downbeatInRange ? downbeat : (beats[0] ?? 0),
    beats,
    detected_at: new Date().toISOString(),
  };
  const validated = CuePointsSchema.safeParse(candidate);
  return validated.success ? validated.data : null;
}

// ---------------------------------------------------------------------------
// Offset nudge
// ---------------------------------------------------------------------------

/** S-472: the failed engine call behind an `ENGINE` AudioClipEditError (its typed code survives to the caller). */
export interface AudioClipEngineFailure {
  error?: string;
  errorCode?: string;
  retryable?: boolean;
}

export class AudioClipEditError extends Error {
  constructor(
    readonly code: 'VALIDATION' | 'FILE_NOT_FOUND' | 'ENGINE',
    message: string,
    /** S-472: set when an engine call failed, so callers map its `errorCode` (not the message text). */
    readonly engineFailure?: AudioClipEngineFailure,
  ) {
    super(message);
    this.name = 'AudioClipEditError';
  }
}

/** S-472: the fields of a failed BridgeResult that callers map (error text, typed code, the engine's retry flag). */
function engineFailureOf(result: { error?: string; errorCode?: string; retryable?: boolean }): AudioClipEngineFailure {
  return {
    ...(result.error !== undefined ? { error: result.error } : {}),
    ...(result.errorCode !== undefined ? { errorCode: result.errorCode } : {}),
    ...(result.retryable !== undefined ? { retryable: result.retryable } : {}),
  };
}

/**
 * Persist a signed alignment offset and re-seat the engine clip: a positive offset places it that
 * many samples late; a negative one (S-474) places it at 0 and skips its first |offset| frames
 * (`appliedSamples` is the signed offset, or 0 on an engine older than S-475, which clamps). No-ops the engine round-trip when the
 * offset is unchanged — a transient add failure on a no-op save would
 * otherwise leave the track silent. Engine hiccups WARN, never throw
 * (the signed value persists either way; a reload re-applies it).
 */
export async function setAudioOffsetSamplesCore(
  engine: EngineClient,
  ctx: AudioClipEditCtx,
  offsetSamples: number,
  deps?: AudioClipEditDeps,
): Promise<{ changed: boolean; appliedSamples: number }> {
  if (!Number.isFinite(offsetSamples) || !Number.isInteger(offsetSamples)) {
    throw new AudioClipEditError(
      'VALIDATION',
      `offset must be a finite integer, got ${offsetSamples}`,
    );
  }
  const ds = pds(ctx, deps);
  const priorRaw = ds.get('scene', ctx.sceneId, key(ctx, 'offset_samples'));
  const priorOffset =
    typeof priorRaw === 'number' && Number.isInteger(priorRaw) ? priorRaw : 0;
  const clamped = Math.max(0, offsetSamples);
  if (priorOffset === offsetSamples) {
    ds.set('scene', ctx.sceneId, key(ctx, 'offset_samples'), offsetSamples);
    return { changed: false, appliedSamples: clamped };
  }

  // S-468 R4 (L5 audit §2 row 16): the engine has no per-clip remove, so the re-seat is clear +
  // add. A failed clear stops before the add (no stacked clip); a failed add puts the clip back at
  // the PREVIOUS offset. Either way the new offset is NOT saved and the caller hears ENGINE, so
  // nothing reports "playing at N" over a silent track. No clip to re-seat: the offset is saved.
  const audioFilePath = ds.get('scene', ctx.sceneId, key(ctx, 'audio_file_path'));
  const { resolveAudioPath } = await import('./audio-texture-service');
  const resolvedPath =
    typeof audioFilePath === 'string' && audioFilePath.length > 0 ? resolveAudioPath(audioFilePath, null) : null;
  if (resolvedPath && fsSync.existsSync(resolvedPath)) {
    const cues = parseCues(ds.get('scene', ctx.sceneId, key(ctx, 'cue_points')));
    // S-474: no stored cue rate = the engine's rate (was a flat 44100).
    const { offsetSampleRate } = await import('./engine-sample-rate');
    const sampleRate = await offsetSampleRate(cues, engine);
    const cleared = await engine.clearAudioClips(ctx.engineTrackId);
    if (!cleared.ok) {
      throw new AudioClipEditError(
        'ENGINE',
        `offset not applied: clearAudioClips failed: ${cleared.error ?? 'unknown'}`,
        engineFailureOf(cleared),
      );
    }
    // S-474 (b): a negative offset sits at 0 and skips its first |offset| frames (S-475
    // sourceOffsetSamples); a positive one is placed exactly as before.
    const addAt = (offset: number) =>
      offset < 0
        ? engine.addAudioClipAtSample(ctx.engineTrackId, resolvedPath, 0, sampleRate, { frames: -offset, sampleRate })
        : engine.addAudioClipAtSample(ctx.engineTrackId, resolvedPath, offset, sampleRate);
    const added = await addAt(offsetSamples);
    if (added.ok && offsetSamples < 0 && (added.sourceOffsetSamples ?? 0) > 0) {
      ds.set('scene', ctx.sceneId, key(ctx, 'offset_samples'), offsetSamples);
      return { changed: true, appliedSamples: offsetSamples };
    }
    if (!added.ok) {
      const back = await addAt(priorOffset);
      if (!back.ok) {
        console.error('[audio-clip-edit] offset: the clip could not be put back; the track has no clip now:', back.error);
      }
      throw new AudioClipEditError(
        'ENGINE',
        `offset not applied: addAudioClipAtSample failed (${added.error ?? 'unknown'}); ` +
          (back.ok ? `the clip stays at ${Math.max(0, priorOffset)} samples` : 'the clip could not be put back'),
        engineFailureOf(added),
      );
    }
  }
  ds.set('scene', ctx.sceneId, key(ctx, 'offset_samples'), offsetSamples);
  return { changed: true, appliedSamples: clamped };
}

// ---------------------------------------------------------------------------
// Trim commit
// ---------------------------------------------------------------------------

export interface CommitTrimResult {
  /** Project-relative path of the freshly written processed WAV. */
  filePath: string;
  cuePoints: PluginCuePoints | null;
}

/**
 * Destructively commit a trim window: slice [startSample, +durationSamples)
 * out of the RAW file into a new processed WAV (out-of-process
 * sas-audio-tool — no render lock), shift raw cues into the new coordinate
 * system, re-seat the engine clip at position 0, reset the offset to 0,
 * and persist audio_file_path / cue_points / trim_window.
 *
 * The RAW file is never modified — re-trimming from the original remains
 * possible via a new commit with a different window.
 */
export async function commitTrimWindowCore(
  engine: EngineClient,
  ctx: AudioClipEditCtx,
  startSample: number,
  durationSamples: number,
  opts?: { projectPath?: string | null } & AudioClipEditDeps,
): Promise<CommitTrimResult> {
  if (!Number.isInteger(startSample) || startSample < 0) {
    throw new AudioClipEditError(
      'VALIDATION',
      `startSample must be a non-negative integer, got ${startSample}`,
    );
  }
  if (!Number.isInteger(durationSamples) || durationSamples <= 0) {
    throw new AudioClipEditError(
      'VALIDATION',
      `durationSamples must be a positive integer, got ${durationSamples}`,
    );
  }
  const ds = pds(ctx, opts);
  const rawPathStored = ds.get('scene', ctx.sceneId, key(ctx, 'raw_audio_file_path'));
  const rawPath =
    typeof rawPathStored === 'string' && rawPathStored.length > 0 ? rawPathStored : null;
  if (!rawPath) {
    throw new AudioClipEditError(
      'VALIDATION',
      'no raw_audio_file_path persisted for this track (only stems/loops/texture audio tracks carry one)',
    );
  }

  const { resolveAudioPath, trimRangeBySamples, toRelativePath } = await import(
    './audio-texture-service'
  );
  const projectPath = opts?.projectPath ?? null;
  const projectDir = projectPath ? path.dirname(projectPath) : null;
  const resolvedRaw = resolveAudioPath(rawPath, projectDir);
  if (!resolvedRaw || !fsSync.existsSync(resolvedRaw)) {
    throw new AudioClipEditError('FILE_NOT_FOUND', `raw audio file missing: ${rawPath}`);
  }

  const processedDir = projectPath
    ? path.join(path.dirname(projectPath), 'processed_audio')
    : path.join(getConsistentUserDataPath(), 'audio', 'processed_audio');
  fsSync.mkdirSync(processedDir, { recursive: true });
  const runId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const rawBase = path.basename(resolvedRaw, path.extname(resolvedRaw));
  const outAbs = path.join(processedDir, `${rawBase}_processed_${runId}.wav`);

  const trimResult = await trimRangeBySamples({
    inputPath: resolvedRaw,
    outputPath: outAbs,
    startSample,
    durationSamples,
  });
  if (!trimResult.success) {
    throw new AudioClipEditError(
      'ENGINE',
      `trim-range failed: ${trimResult.error ?? 'unknown'}`,
    );
  }

  const rawCues = parseCues(ds.get('scene', ctx.sceneId, key(ctx, 'raw_cue_points')));
  const trimmedCues = shiftCuesForTrim(rawCues, startSample, durationSamples);
  const relativeProcessed = toRelativePath(outAbs, projectDir);

  // Re-seat the engine clip on the new slice at position 0. (The panel path
  // historically did writeAudioClip + a second offset re-add; the end state
  // is identical — clip at 0, offset key 0 — with one add instead of two.)
  const cleared = await engine.clearAudioClips(ctx.engineTrackId);
  if (!cleared.ok) {
    throw new AudioClipEditError('ENGINE', `clearAudioClips failed: ${cleared.error ?? 'unknown'}`, engineFailureOf(cleared));
  }
  const added = await engine.addAudioClip(ctx.engineTrackId, outAbs, 0);
  if (!added.ok) {
    throw new AudioClipEditError('ENGINE', `addAudioClip failed: ${added.error ?? 'unknown'}`, engineFailureOf(added));
  }

  ds.set('scene', ctx.sceneId, key(ctx, 'audio_file_path'), relativeProcessed);
  ds.set('scene', ctx.sceneId, key(ctx, 'offset_samples'), 0);
  if (trimmedCues) {
    ds.set('scene', ctx.sceneId, key(ctx, 'cue_points'), trimmedCues);
  } else {
    ds.delete('scene', ctx.sceneId, key(ctx, 'cue_points'));
  }
  ds.set('scene', ctx.sceneId, key(ctx, 'trim_window'), {
    start_sample: startSample,
    duration_samples: durationSamples,
  });

  return { filePath: relativeProcessed, cuePoints: trimmedCues };
}
