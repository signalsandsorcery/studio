import * as path from 'path';
import * as fs from 'fs';
import {
  PluginError,
  type PluginCuePoints,
  type PluginTrimWindow,
} from '../../../shared/types/plugin-sdk.types';
import { CuePointsSchema } from '../../../shared/types/audio-cue-points.types';
import { getConsistentUserDataPath } from '../../../shared/paths';
import type { PluginHostImplCore } from '../plugin-host-impl';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/**
 * The project audio folders a plugin may read with getAudioFileBytes, besides everything under `<userData>/audio`.
 * `vocal_renders` is where renderVocalLine writes (`<project dir>/vocal_renders/`, or `<userData>/audio/vocal_renders/`
 * with no project): without it a plugin could not read back the line the host had just rendered for it (S-451).
 */
export const PLUGIN_READABLE_AUDIO_FOLDERS = /[\\/](raw_audio|processed_audio|stems|samples|audio-textures|vocal_renders)[\\/]/i;

/**
 * The getAudioFileBytes sandbox: the normalised path (`..` segments folded first, so `vocal_renders/../x` is `x`) lies
 * under `<userData>/audio` or inside one of PLUGIN_READABLE_AUDIO_FOLDERS. Symlinks are not resolved.
 */
export function isPluginReadableAudioPath(resolvedPath: string, userDataAudioDir: string): boolean {
  const normalized = path.resolve(resolvedPath);
  return normalized.startsWith(path.resolve(userDataAudioDir)) || PLUGIN_READABLE_AUDIO_FOLDERS.test(normalized);
}

/**
 * S-472: the PluginError a plugin sees for a failed clip edit. VALIDATION → VALIDATION_ERROR, FILE_NOT_FOUND →
 * FILE_NOT_FOUND, ENGINE → ENGINE_ERROR carrying the engine's typed code and retry flag in `details`
 * (`{ reason, retryable }`, like the preview refusal), never the raw service error.
 */
export function audioClipEditPluginError(
  err: { code: 'VALIDATION' | 'FILE_NOT_FOUND' | 'ENGINE'; message: string; engineFailure?: { errorCode?: string; retryable?: boolean } },
  method: string,
): PluginError {
  const message = `${method}: ${err.message}`;
  if (err.code === 'VALIDATION') return new PluginError('VALIDATION_ERROR', message);
  if (err.code === 'FILE_NOT_FOUND') return new PluginError('FILE_NOT_FOUND', message);
  const failure = err.engineFailure;
  const details: Record<string, unknown> = {};
  if (failure?.errorCode !== undefined) details.reason = failure.errorCode;
  if (failure?.retryable !== undefined) details.retryable = failure.retryable;
  return new PluginError('ENGINE_ERROR', message, Object.keys(details).length > 0 ? details : undefined);
}

/**
 * Audio-clip cue-point / offset / raw-file / trim-window methods (Migration 060)
 * for PluginHostImpl, extracted as a mixin from plugin-host-impl.ts (god-file
 * split W8): set/getCuePoints, set/getAudioOffsetSamples, getAudioFileBytes,
 * set/getRawAudioFilePath, set/getRawCuePoints, set/getTrimWindow,
 * commitTrimWindow. Self-contained apart from Core helpers (getEngine,
 * assertOwned, resolvePluginDbId, requireDbId, writeAudioClip) reached via
 * protected/public members on PluginHostImplCore; placed low in the mixin chain
 * so the recording/stem groups can call into it.
 */
export function AudioClipMethods<TBase extends GConstructor<PluginHostImplCore>>(Base: TBase) {
  return class extends Base {

  async setAudioOffsetSamples(trackId: string, offsetSamples: number): Promise<void> {
    // Body extracted to audio-clip-edit-service (Tier-B 3, 2026-07-26) so the
    // agent tools share ONE implementation. This method keeps the host-side
    // contract: ownership assert, PluginError codes (validation FIRST — before
    // any resolution, matching the historical order), host dataService.
    this.assertOwned(trackId);
    if (!Number.isFinite(offsetSamples) || !Number.isInteger(offsetSamples)) {
      throw new PluginError(
        'VALIDATION_ERROR',
        `setAudioOffsetSamples: offset must be a finite integer, got ${offsetSamples}`
      );
    }
    const sceneId = this.activeSceneId;
    if (!sceneId) {
      throw new PluginError('NO_ACTIVE_SCENE', 'setAudioOffsetSamples requires an active scene');
    }
    if (!this.dataService) {
      throw new PluginError('ENGINE_ERROR', 'plugin data service unavailable');
    }
    const dbId = await this.resolvePluginDbId(trackId);
    if (!dbId) {
      throw new PluginError(
        'TRACK_NOT_FOUND',
        `setAudioOffsetSamples: no DB row for track ${trackId}`
      );
    }
    const { setAudioOffsetSamplesCore, AudioClipEditError } = await import(
      '../audio-clip-edit-service'
    );
    const engine = await this.getEngine();
    try {
      await setAudioOffsetSamplesCore(
        engine,
        {
          projectId: this.projectId ?? '',
          pluginId: this.pluginId,
          sceneId,
          dbId,
          engineTrackId: trackId,
        },
        offsetSamples,
        { ds: this.dataService },
      );
    } catch (err) {
      if (err instanceof AudioClipEditError) {
        // S-472: an engine failure used to reach the plugin as a bare Error (no PluginError code).
        throw audioClipEditPluginError(err, 'setAudioOffsetSamples');
      }
      throw err;
    }
  }

  async getAudioOffsetSamples(trackId: string): Promise<number> {
    this.assertOwned(trackId);
    const sceneId = this.activeSceneId;
    if (!sceneId || !this.dataService) return 0;
    const dbId = await this.resolvePluginDbId(trackId);
    if (!dbId) return 0;
    const raw = this.dataService.get('scene', sceneId, `track:${dbId}:offset_samples`);
    if (typeof raw === 'number' && Number.isInteger(raw)) return raw;
    return 0;
  }

  // -------------------------------------------------------------------------
  // Raw / pre-trim audio metadata (stems trim editor)
  // -------------------------------------------------------------------------

  async getAudioFileBytes(filePath: string): Promise<ArrayBuffer> {
    if (typeof filePath !== 'string' || filePath.length === 0) {
      throw new PluginError('VALIDATION_ERROR', 'getAudioFileBytes: filePath required');
    }
    const { resolveAudioPath } = await import('../audio-texture-service');
    const resolvedPath = resolveAudioPath(filePath, null);
    if (!resolvedPath || !fs.existsSync(resolvedPath)) {
      throw new PluginError('FILE_NOT_FOUND', `Audio file not found: ${filePath}`);
    }
    // Sandbox: only permit reads from the app's audio dir or a project's
    // audio subfolders (vocal_renders included: the host's own renderVocalLine
    // output). The plugin owns these files (it persisted the path itself, or
    // the host returned it), but we still verify the resolved path stays
    // inside an expected root so a malicious / corrupt plugin_data row can't
    // exfiltrate arbitrary files.
    // The read opens the same normalised path the check approved, so a
    // `..` behind a symlinked folder cannot land somewhere the check did not see.
    const userDataAudio = path.join(getConsistentUserDataPath(), 'audio');
    // S-637: on a core project a track's raw file is a blob of the open package (getRawAudioFilePath names it there)
    const { isOpenCorePackageAudioPath } = await import('../core-audio-clip-edit');
    if (!isPluginReadableAudioPath(resolvedPath, userDataAudio) && !isOpenCorePackageAudioPath(resolvedPath)) {
      throw new PluginError('VALIDATION_ERROR', `Path not allowed: ${resolvedPath}`);
    }
    const fsPromises = await import('fs/promises');
    const buf = await fsPromises.readFile(path.resolve(resolvedPath));
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
  }

  async setRawAudioFilePath(trackId: string, filePath: string | null): Promise<void> {
    this.assertOwned(trackId);
    const sceneId = this.assertActiveScene();
    const dataService = this.requireDataService();
    const dbId = await this.requireDbId(trackId, 'setRawAudioFilePath');
    const key = `track:${dbId}:raw_audio_file_path`;
    if (filePath === null || filePath === '') {
      dataService.delete('scene', sceneId, key);
      return;
    }
    if (typeof filePath !== 'string') {
      throw new PluginError(
        'VALIDATION_ERROR',
        `setRawAudioFilePath: filePath must be a string, got ${typeof filePath}`
      );
    }
    dataService.set('scene', sceneId, key, filePath);
  }

  async getRawAudioFilePath(trackId: string): Promise<string | null> {
    this.assertOwned(trackId);
    const sceneId = this.activeSceneId;
    if (!sceneId || !this.dataService) return null;
    const dbId = await this.resolvePluginDbId(trackId);
    if (!dbId) return null;
    const raw = this.dataService.get('scene', sceneId, `track:${dbId}:raw_audio_file_path`);
    return typeof raw === 'string' && raw.length > 0 ? raw : null;
  }

  async setRawCuePoints(trackId: string, cues: PluginCuePoints | null): Promise<void> {
    this.assertOwned(trackId);
    const sceneId = this.assertActiveScene();
    const dataService = this.requireDataService();
    const dbId = await this.requireDbId(trackId, 'setRawCuePoints');
    const key = `track:${dbId}:raw_cue_points`;
    if (cues === null) {
      dataService.delete('scene', sceneId, key);
      return;
    }
    const validated = CuePointsSchema.safeParse(cues);
    if (!validated.success) {
      throw new PluginError(
        'VALIDATION_ERROR',
        `setRawCuePoints: invalid cue-points payload: ${validated.error.message}`
      );
    }
    dataService.set('scene', sceneId, key, validated.data);
  }

  async getRawCuePoints(trackId: string): Promise<PluginCuePoints | null> {
    this.assertOwned(trackId);
    const sceneId = this.activeSceneId;
    if (!sceneId || !this.dataService) return null;
    const dbId = await this.resolvePluginDbId(trackId);
    if (!dbId) return null;
    const raw = this.dataService.get('scene', sceneId, `track:${dbId}:raw_cue_points`);
    if (raw == null) return null;
    const parsed = CuePointsSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  }

  async setTrimWindow(trackId: string, window: PluginTrimWindow | null): Promise<void> {
    this.assertOwned(trackId);
    const sceneId = this.assertActiveScene();
    const dataService = this.requireDataService();
    const dbId = await this.requireDbId(trackId, 'setTrimWindow');
    const key = `track:${dbId}:trim_window`;
    if (window === null) {
      dataService.delete('scene', sceneId, key);
      return;
    }
    if (
      !Number.isInteger(window.start_sample) ||
      window.start_sample < 0 ||
      !Number.isInteger(window.duration_samples) ||
      window.duration_samples <= 0
    ) {
      throw new PluginError(
        'VALIDATION_ERROR',
        `setTrimWindow: start_sample must be a non-negative integer and ` +
        `duration_samples a positive integer`
      );
    }
    dataService.set('scene', sceneId, key, {
      start_sample: window.start_sample,
      duration_samples: window.duration_samples,
    });
  }

  async getTrimWindow(trackId: string): Promise<PluginTrimWindow | null> {
    this.assertOwned(trackId);
    const sceneId = this.activeSceneId;
    if (!sceneId || !this.dataService) return null;
    const dbId = await this.resolvePluginDbId(trackId);
    if (!dbId) return null;
    const raw = this.dataService.get('scene', sceneId, `track:${dbId}:trim_window`);
    if (
      raw &&
      typeof raw === 'object' &&
      'start_sample' in raw &&
      'duration_samples' in raw &&
      typeof (raw as { start_sample: unknown }).start_sample === 'number' &&
      typeof (raw as { duration_samples: unknown }).duration_samples === 'number'
    ) {
      const v = raw as PluginTrimWindow;
      if (
        Number.isInteger(v.start_sample) &&
        v.start_sample >= 0 &&
        Number.isInteger(v.duration_samples) &&
        v.duration_samples > 0
      ) {
        return { start_sample: v.start_sample, duration_samples: v.duration_samples };
      }
    }
    return null;
  }

  async commitTrimWindow(
    trackId: string,
    startSample: number,
    durationSamples: number,
  ): Promise<{ filePath: string; cuePoints: PluginCuePoints | null }> {
    // Body extracted to audio-clip-edit-service (Tier-B 3, 2026-07-26) so
    // the agent tools share ONE implementation (slice raw → shift cues →
    // re-seat clip at 0 → reset offset → persist keys). Host-side contract
    // preserved: ownership assert, active-scene assert, PluginError codes.
    // Note: the extraction re-seats the clip with a single engine add at
    // position 0 (the old body's writeAudioClip + offset-reset pair did two
    // adds for the identical end state).
    this.assertOwned(trackId);
    if (!Number.isInteger(startSample) || startSample < 0) {
      throw new PluginError(
        'VALIDATION_ERROR',
        `commitTrimWindow: startSample must be a non-negative integer, got ${startSample}`
      );
    }
    if (!Number.isInteger(durationSamples) || durationSamples <= 0) {
      throw new PluginError(
        'VALIDATION_ERROR',
        `commitTrimWindow: durationSamples must be a positive integer, got ${durationSamples}`
      );
    }
    const sceneId = this.assertActiveScene();
    const dataService = this.requireDataService();
    const dbId = await this.requireDbId(trackId, 'commitTrimWindow');
    void sceneId;

    const { commitTrimWindowCore, AudioClipEditError } = await import(
      '../audio-clip-edit-service'
    );
    const { projectBindingService } = await import(
      '../../../music-engine/services/project-binding-service'
    );
    const project = projectBindingService.getCurrentProject();
    const engine = await this.getEngine();
    try {
      return await commitTrimWindowCore(
        engine,
        {
          projectId: this.projectId ?? '',
          pluginId: this.pluginId,
          sceneId: this.assertActiveScene(),
          dbId,
          engineTrackId: trackId,
        },
        startSample,
        durationSamples,
        { projectPath: project?.projectPath ?? null, ds: dataService },
      );
    } catch (err) {
      if (err instanceof AudioClipEditError) {
        throw audioClipEditPluginError(err, 'commitTrimWindow');
      }
      throw err;
    }
  }
  };
}
