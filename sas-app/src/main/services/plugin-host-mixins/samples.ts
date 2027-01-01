import * as fs from 'fs';
import * as path from 'path';
import {
  PluginError,
  type PluginSampleFilter,
  type PluginSampleInfo,
  type PluginSampleImportResult,
  type PluginImportedSample,
  type PluginTrackHandle,
  type PluginSampleTrackInfo,
  type PluginAudioFileInfo,
  type PluginAudioTextureRequest,
  type PluginAudioTextureResult,
} from '../../../shared/types/plugin-sdk.types';
import { barsToSeconds } from '../../../shared/utils/time-signature';
import { toPosixPath } from '../../../shared/paths';
import type { PluginHostImplCore } from '../plugin-host-impl';
import { matchEngineTrackByAppId, matchEngineTrackByName } from '../engine-track-match';
import { showToast as mainProcessShowToast } from '../../toast-helper';
import type {
  RenderVocalLineRequest as VocalRenderRequest,
  RenderVocalLineResult as VocalRenderResult,
  SystemVoice as VocalSystemVoice,
} from '../vocal-synth-service';
import type { VocalModelStatus as VocalModelStatusInfo } from '../vocal-model-installer';
import type { DbSample } from '../../../shared/types/sample-library.types';
import {
  FILE_TOO_LONG_FOR_PREVIEW,
  PREVIEW_TOO_LONG_MESSAGE,
  previewTooLong,
} from '../preview-file-too-long';
import { AiServiceError, panelErrorOf } from '../ai-refusal';
import { engineCause } from '../engine-refusal';
import { LegacyDatabaseRetiredError } from '../../../music-engine/legacy-db-retirement';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/** D-686: the refusal code (in `details.reason`) and words of the retired timeStretchSample host method. */
export const TIME_STRETCH_SAMPLE_RETIRED_CODE = 'RETIRED';
export const TIME_STRETCH_SAMPLE_RETIRED_MESSAGE =
  'timeStretchSample is retired; fit the sample to the scene with fitSampleToScene instead';

/**
 * A stored `created_at` as ISO-8601. Rows written by `createSample` already
 * are; SQLite's `datetime('now')` default is UTC WITHOUT a zone
 * ('YYYY-MM-DD HH:MM:SS'), which must not be parsed as local time.
 */
export function toIsoTimestamp(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const zoned = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(value)
    ? `${value.replace(' ', 'T')}Z`
    : value;
  const ms = Date.parse(zoned);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

/**
 * Library row → PluginSampleInfo — the ONE builder for every PluginSampleInfo
 * the host returns (SDK 3.18.0 fields filled consistently):
 *   - `importedAt`: the last time the user brought the file in
 *     (`imported_at`, stamped by a re-import) else when the row was created;
 *   - `origin`: the stored Migration-085 value, omitted for a variant
 *     `derived` from another library row (fit / stretch / effect render),
 *     which entered the library neither way and must stay out of
 *     "Recently imported".
 */
export function toPluginSampleInfo(s: DbSample, derived: boolean): PluginSampleInfo {
  const importedAt = toIsoTimestamp(s.importedAt ?? s.createdAt);
  return {
    id: s.id,
    filename: s.filename,
    filePath: toPosixPath(s.filePath),
    category: s.category,
    bpm: s.bpm,
    keyTonic: s.keyTonic,
    keyMode: s.keyMode,
    durationSeconds: s.durationSeconds,
    fileSizeBytes: s.fileSizeBytes,
    tags: s.tags,
    ...(importedAt ? { importedAt } : {}),
    ...(s.origin && !derived ? { origin: s.origin } : {}),
  };
}

/**
 * True when `s` was made FROM another library row: the fit, stretch and
 * effect-render services all point `original_path` at their source row's
 * file. A structural link, not a name test; a failed lookup reads as "not
 * derived".
 */
function isDerivedSample(
  svc: { getSampleByFilePath(filePath: string): DbSample | null },
  s: DbSample
): boolean {
  if (!s.originalPath) return false;
  try {
    return !!svc.getSampleByFilePath(s.originalPath);
  } catch {
    return false;
  }
}

/**
 * Sample-library + sample-track + audio-texture methods (Phase 2) for
 * PluginHostImpl, extracted as a mixin from plugin-host-impl.ts (god-file split
 * W8). Reaches shared state + helpers (getEngine, assertActiveScene,
 * getMusicalContext) via the protected/public members on PluginHostImplCore.
 */
export function SampleMethods<TBase extends GConstructor<PluginHostImplCore>>(Base: TBase) {
  return class extends Base {

  async getSamples(filter?: PluginSampleFilter): Promise<PluginSampleInfo[]> {
    try {
      const { getSampleLibraryService } = await import('../sample-library-service');
      const svc = getSampleLibraryService();
      const all = svc.getAllSamples();
      const samples = filter ? svc.getFilteredSamples(filter) : all;
      // A row made FROM another library row (bar fit, stretch, effect render)
      // points original_path at that row's file — it entered the library
      // neither by import nor by pack, so it reports no origin (SDK 3.18.0).
      const libraryFiles = new Set((all ?? []).map((s: DbSample): string => s.filePath));

      // A file the user brought in is kept in the project, not in the library, and is listed with it.
      const { projectSamplesListed } = await import('../core-project-samples');
      return [...samples.map((s: DbSample): PluginSampleInfo =>
        toPluginSampleInfo(s, !!s.originalPath && libraryFiles.has(s.originalPath))
      ), ...await projectSamplesListed(filter)];
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new PluginError('ENGINE_ERROR', `Failed to get samples: ${msg}`);
    }
  }

  async getSampleById(id: string): Promise<PluginSampleInfo | null> {
    try {
      const { getSampleLibraryService } = await import('../sample-library-service');
      const svc = getSampleLibraryService();
      const s = svc.getSampleById(id);

      if (!s) return null;

      return toPluginSampleInfo(s, isDerivedSample(svc, s));
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new PluginError('ENGINE_ERROR', `Failed to get sample: ${msg}`);
    }
  }

  async importSamples(filePaths: string[]): Promise<PluginSampleImportResult> {
    try {
      const { getSampleIngestionService } = await import('../sample-ingestion-service');
      const svc = getSampleIngestionService();

      let imported = 0;
      let skipped = 0;
      const errors: string[] = [];
      // SDK 3.18.0: one entry per file that resolved to a library sample, in
      // input order. `duplicate` comes from the ingestion branch that
      // resolved the file (md5 match vs. new row) — never from logs or names.
      const samples: PluginImportedSample[] = [];

      for (const filePath of filePaths) {
        try {
          let duplicate = false;
          const result = await svc.importSingleFile(filePath, undefined, (outcome) => {
            duplicate = outcome.duplicate;
          });
          if (result) {
            imported++;
            samples.push({ id: result.id, sourcePath: filePath, duplicate });
          } else {
            skipped++;
          }
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`${filePath}: ${msg}`);
        }
      }

      return { imported, skipped, errors, samples };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new PluginError('ENGINE_ERROR', `Failed to import samples: ${msg}`);
    }
  }

  async getSampleTrackInfo(
    dbId: string,
  ): Promise<{ sampleId: string; fileName?: string; bpm?: number; key?: string } | null> {
    const { getSampleLibraryService } = await import('../sample-library-service');
    const svc = getSampleLibraryService();
    const track = svc.getSampleTrackById(dbId);
    if (!track || !track.sampleId) return null;
    const sample = svc.getSampleById(track.sampleId);
    const key = sample?.keyTonic
      ? `${sample.keyTonic}${sample.keyMode ? ` ${sample.keyMode}` : ''}`
      : undefined;
    return {
      sampleId: track.sampleId,
      fileName: sample?.filename,
      bpm: sample?.bpm ?? undefined,
      key,
    };
  }

  async renderSampleEffect(
    sampleId: string,
    spec: {
      effect: 'stutter' | 'chopped' | 'filter' | 'tape-stop' | 'delay';
      bars: number;
      bpm: number;
      repeats?: number;
      slices?: number;
      filterType?: 'highpass' | 'lowpass';
      startHz?: number;
      endHz?: number;
      tapeDirection?: 'stop' | 'start';
      tapeSpanSeconds?: number;
      delayBeats?: number;
      feedback?: number;
      mix?: number;
    },
  ): Promise<PluginSampleInfo> {
    // Delegates to the extracted renderSampleEffectToLibrary (Phase T) so the
    // loops panel and the transition_add_fade agent tool render through ONE
    // implementation — same pattern as track-sound-read.ts. Error surface
    // (PluginError FILE_NOT_FOUND / ENGINE_ERROR) is unchanged.
    const { renderSampleEffectToLibrary } = await import('../sample-effect-render');
    const sample = await renderSampleEffectToLibrary(sampleId, spec);
    const { getSampleLibraryService } = await import('../sample-library-service');
    return {
      ...toPluginSampleInfo(sample, isDerivedSample(getSampleLibraryService(), sample)),
      filePath: sample.filePath, // unchanged: this method has always returned the native path
    };
  }

  async createSampleTrack(sampleId: string, options?: { name?: string }): Promise<PluginTrackHandle> {
    const sceneId = this.assertActiveScene();
    // Meter gate (SDK 2.50.0): sample placement persists a fit sized to the
    // scene's bar grid — refuse in scenes the plugin's manifest doesn't cover.
    await this.assertSceneMeterSupported(sceneId);

    try {
      // Delegates to the extracted createSampleTrackInScene (Phase T) so the
      // loops panel and the Transition Designer agent tools place loops
      // through ONE implementation — same pattern as track-sound-read.ts.
      // The mixin keeps ONLY the host bookkeeping (ownership registration).
      const { createSampleTrackInScene } = await import('../sample-track-create');
      const created = await createSampleTrackInScene({
        projectId: this.projectId ?? '',
        sceneId,
        sampleId,
        name: options?.name,
        // Loops are meant to FILL the scene. Scenes can be 2/4/8/16 bars
        // (Migration 061) while the shipped library is authored at 4, so
        // without a fit an 8-bar scene gets 4 bars of audio + 4 of silence.
        // Riser one-shots and the Transition Designer opt out (see the flag's
        // docs) — they position or pre-fit deliberately.
        autoFit: true,
      });

      // Register ownership (engine ID, consistent with synth tracks)
      this.ownedTrackIds.add(created.engineTrackId);
      this.engineIdToDbId.set(created.engineTrackId, created.dbId);

      console.log(
        `[PluginHost:${this.pluginId}] Created sample track: ${created.displayName} (db: ${created.dbId}, engine: ${created.engineTrackId})`
      );

      return {
        id: created.engineTrackId,
        name: created.displayName,
        dbId: created.dbId,
      };
    } catch (error: unknown) {
      if (error instanceof PluginError) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      throw new PluginError('ENGINE_ERROR', `Failed to create sample track: ${msg}`);
    }
  }

  async deleteSampleTrack(trackId: string): Promise<void> {
    try {
      const { getSampleLibraryService } = await import('../sample-library-service');
      const svc = getSampleLibraryService();

      // trackId is now an engine track ID per PluginTrackHandle contract.
      // Resolve to DB UUID for database operations.
      const dbUuid = this.engineIdToDbId.get(trackId) ?? trackId;

      // 1. Look up engine_track_id BEFORE deleting DB record. After a project
      // reload the stored id can be NULL/stale (the engine re-creates tracks with
      // new ids); re-resolve by name so we don't hand the engine a dead id.
      const trackData = svc.getSampleTrackById(dbUuid);
      let engineTrackId =
        trackData?.engineTrackId ??
        (await this.reresolveSampleEngineId(dbUuid, trackData?.displayName)) ??
        trackId;

      // 2. Delete from engine first (MUST succeed before DB/UI changes)
      if (engineTrackId) {
        const engine = await this.getEngine();
        let result = await engine.deleteTrack(engineTrackId);

        // Self-heal: a stale stored id won't exist in the reloaded engine.
        // Re-resolve by display_name once and retry before surfacing the failure.
        if (engineCause(result) === 'trackNotFound') {
          const fresh = await this.reresolveSampleEngineId(dbUuid, trackData?.displayName);
          if (fresh && fresh !== engineTrackId) {
            engineTrackId = fresh;
            result = await engine.deleteTrack(engineTrackId);
          }
        }

        if (!result.ok) {
          throw new PluginError(
            'ENGINE_ERROR',
            `Failed to delete engine track: ${result.error ?? 'Unknown error'}`,
            { pluginId: this.pluginId, trackId, engineTrackId }
          );
        }

        // 3. Clear track ID mapping
        const { clearSingleSampleTrackIdMapping } = await import('../../ipc');
        clearSingleSampleTrackIdMapping(engineTrackId);
      }

      // 4. Only delete from DB after engine confirms deletion
      svc.deleteSampleTrack(dbUuid);
      this.ownedTrackIds.delete(trackId);
      this.engineIdToDbId.delete(trackId);

      console.log(
        `[PluginHost:${this.pluginId}] Deleted sample track: ${dbUuid} (engine: ${engineTrackId ?? 'none'})`
      );
    } catch (error: unknown) {
      if (error instanceof PluginError) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      throw new PluginError('ENGINE_ERROR', `Failed to delete sample track: ${msg}`);
    }
  }

  /**
   * Re-resolve a sample track's engine id by matching the live engine track list
   * by display_name, then persist it. Used as a self-heal when the stored
   * engine_track_id is missing/stale — e.g. a project opened before the on-load
   * resync ran, or a track the resync couldn't match. The engine track list only
   * holds the current project's tracks, so the name match is implicitly
   * project-scoped. Returns the matched engine id, or null if no name match.
   */
  async reresolveSampleEngineId(dbUuid: string, displayName: string | undefined): Promise<string | null> {
    const engine = await this.getEngine();
    const listResult = await engine.getTrackList();
    if (!listResult.ok || !listResult.data) return null;
    const tracks = listResult.data;

    // Primary: the stable app id (DB UUID) stamped on the engine track —
    // immune to name truncation/renames. Fall back to a unique,
    // truncation-tolerant name match ONLY for legacy tracks created before
    // sasTrackId existed (no id stamped yet).
    let matchedId = matchEngineTrackByAppId(tracks, dbUuid);
    let healedByName = false;
    if (!matchedId) {
      matchedId = matchEngineTrackByName(tracks, displayName);
      healedByName = matchedId !== null;
    }
    if (!matchedId) return null;

    // Migrate the legacy track onto the stable id so future opens skip the
    // fragile name match entirely.
    if (healedByName) {
      try {
        await engine.setTrackAppId(matchedId, dbUuid);
      } catch (stampError) {
        console.warn(`[PluginHost:${this.pluginId}] Failed to stamp sasTrackId on healed sample track ${dbUuid}:`, stampError);
      }
    }

    try {
      const { getSampleLibraryService } = await import('../sample-library-service');
      getSampleLibraryService().updateSampleTrack(dbUuid, { engineTrackId: matchedId });
      const { registerSampleTrackIdMapping } = await import('../../ipc');
      registerSampleTrackIdMapping(matchedId, dbUuid);
      this.engineIdToDbId.set(matchedId, dbUuid);
    } catch (persistError) {
      console.warn(`[PluginHost:${this.pluginId}] Failed to persist re-resolved sample engine id:`, persistError);
    }
    return matchedId;
  }

  async getPluginSampleTracks(): Promise<PluginSampleTrackInfo[]> {
    const sceneId = this.assertActiveScene();
    const projectId = this.projectId;
    if (!projectId) {
      throw new PluginError('NO_PROJECT', 'No project bound');
    }

    try {
      const { getSampleLibraryService } = await import('../sample-library-service');
      const svc = getSampleLibraryService();
      const tracks = svc.getSampleTracksForScene(sceneId, projectId);
      const result: PluginSampleTrackInfo[] = [];

      for (const t of tracks) {
        const sample = svc.getSampleById(t.sampleId);
        if (!sample) continue;

        // Self-heal a missing engine id (e.g. NULLed on project open before the
        // dynamic SampleTrackLoader re-set it): re-resolve by name against the live
        // engine track list so the loop stays visible/usable instead of being
        // dropped. The track is present in the engine if it plays back.
        let engineId = t.engineTrackId;
        if (!engineId) {
          engineId = await this.reresolveSampleEngineId(t.id, t.displayName);
        }
        if (!engineId) {
          console.warn(`[PluginHost:${this.pluginId}] Sample track ${t.id} has no engine_track_id and no live engine match, skipping`);
          continue;
        }

        // Re-establish ownership using engine ID (consistent with synth tracks)
        this.ownedTrackIds.add(engineId);
        this.engineIdToDbId.set(engineId, t.id);
        result.push({
          track: { id: engineId, name: t.displayName, dbId: t.id },
          sample: toPluginSampleInfo(sample, isDerivedSample(svc, sample)),
          volume: t.volume ?? 0.75,
          pan: t.pan ?? 0,
        });
      }
      return result;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new PluginError('ENGINE_ERROR', `Failed to get sample tracks: ${msg}`);
    }
  }

  async fitSampleToScene(
    sampleId: string,
    options?: { forceRecompute?: boolean },
  ): Promise<PluginSampleInfo> {
    // Meter gate (SDK 2.50.0): the library's duration_bars are 4/4-relative,
    // so a bars-fit only means anything in a meter the plugin declares
    // (undeclared ⇒ 4/4-only). See the PluginHost.fitSampleToScene doc.
    await this.assertSceneMeterSupported();
    try {
      const { getSampleLibraryService } = await import('../sample-library-service');
      const svc = getSampleLibraryService();
      const original = svc.getSampleById(sampleId);
      if (!original) {
        throw new PluginError('FILE_NOT_FOUND', `Sample not found: ${sampleId}`);
      }

      // Resolve the active scene's (bpm, bars) via the same MusicalContext
      // path the rest of the SDK uses. This guarantees plugin and host
      // agree on what "the scene's bars" means.
      const ctx = await this.getMusicalContext();
      const targetBpm = ctx.bpm;
      const targetBars = ctx.bars;
      if (![2, 4, 8, 16].includes(targetBars)) {
        throw new PluginError(
          'ENGINE_ERROR',
          `Active scene has bars=${targetBars}; expected one of {2, 4, 8, 16}`,
        );
      }

      const { fitSampleToBars } = await import('../sample-bars-fit-service');
      const result = await fitSampleToBars(original, targetBpm, targetBars as 2 | 4 | 8 | 16, {
        forceRecompute: options?.forceRecompute,
      });
      if (!result.success || !result.sample) {
        throw new PluginError('ENGINE_ERROR', result.error ?? 'Bars-fit failed');
      }
      // Tempo not confident (S-009) → the sample is placed UNFITTED (no
      // stretch / pad / trim). Tell the user instead of silently dropping an
      // off-tempo loop into the scene.
      if (result.warning) {
        mainProcessShowToast({ type: 'warning', title: 'Loop added unfitted', message: result.warning });
      }
      console.log(
        `[PluginHost:${this.pluginId}] fitSampleToScene: sample=${original.id} → ${result.sample.id} (op=${result.operation}, bars=${targetBars}, bpm=${targetBpm})`
      );
      // A fitted copy is derived (no origin); an unfitted / exact result may
      // be the original row itself, which keeps its origin.
      return toPluginSampleInfo(result.sample, isDerivedSample(svc, result.sample));
    } catch (error: unknown) {
      if (error instanceof PluginError) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      throw new PluginError('ENGINE_ERROR', `fitSampleToScene failed: ${msg}`);
    }
  }

  /**
   * D-686 (Steve: "Retire both (Recommended)"): the timeStretchSample panel method is retired. It stays on the SDK's
   * PluginHost contract (sas-plugin-sdk owns that), so the host answers every call with a named refusal before any
   * library read or write; no panel calls it. A panel fits a sample with fitSampleToScene.
   */
  async timeStretchSample(_sampleId: string, _targetBpm: number): Promise<PluginSampleInfo> {
    throw new PluginError('NOT_IMPLEMENTED', TIME_STRETCH_SAMPLE_RETIRED_MESSAGE, {
      reason: TIME_STRETCH_SAMPLE_RETIRED_CODE,
      decision: 'D-686',
    });
  }

  // -------------------------------------------------------------------------
  // Sample Preview (lightweight one-shot audition through the output)
  // -------------------------------------------------------------------------
  // These delegate to the dedicated preview SimpleLoopPlayer instance via
  // the C++ engine's preview.* JSON-RPC methods. No track/clip is created;
  // playback is independent of loop-b and plays on the routing output pair.

  async previewSample(filePath: string): Promise<void> {
    if (!filePath || filePath.length === 0) {
      throw new PluginError('FILE_NOT_FOUND', 'filePath is required');
    }
    try {
      const { getSharedEngine } = await import('../../../audio-engine/engine-client');
      const engine = await getSharedEngine();
      const { cancelPendingPreviewStart, deferPreviewStart, secondsUntilNextBoundary } =
        await import('../preview-quantize');

      // Supersede any preview still waiting for its musical boundary, then stop
      // whatever is currently sounding so rapid clicks switch cleanly.
      cancelPendingPreviewStart();
      await engine.previewStopAndReset();

      const loadResult = await engine.previewLoadFile(filePath);
      // S-512 (D-384): the core refuses a file over its player cap by name; the panel shows Steve's sentence.
      const tooLong = previewTooLong(loadResult);
      if (tooLong) {
        throw new PluginError('INVALID_FORMAT', PREVIEW_TOO_LONG_MESSAGE, {
          reason: FILE_TOO_LONG_FOR_PREVIEW,
          ...(tooLong.decodedBytes !== undefined ? { decodedBytes: tooLong.decodedBytes } : {}),
          ...(tooLong.limit !== undefined ? { limit: tooLong.limit } : {}),
        });
      }
      if (!loadResult.ok) {
        throw new PluginError('ENGINE_ERROR', loadResult.error ?? 'Failed to load preview file');
      }
      if (!loadResult.data?.success) {
        throw new PluginError('ENGINE_ERROR', 'Failed to load preview file');
      }

      // Quantize the start to the composition deck (loop-a) when it is playing,
      // so the auditioned loop drops in on the next bar instead of sounding
      // instantly mid-bar. When loop-a is stopped there is no clock to sync to,
      // so `secondsUntilNextBoundary` returns 0 and the preview plays now.
      let delaySeconds = 0;
      try {
        const deckState = await engine.deckGetState('loop-a');
        if (deckState.ok && deckState.data) {
          delaySeconds = secondsUntilNextBoundary(deckState.data.state);
        }
      } catch (err: unknown) {
        // The clock query is best-effort; on any failure fall back to immediate
        // playback rather than blocking the audition.
        console.warn('[PluginHost] preview quantize query failed, playing immediately:', err);
      }

      const { previewStartError, reportDeferredPreviewStart } = await import('../preview-start-refusal');

      if (delaySeconds > 0) {
        // Resolve once the start is armed; the deferred play fires on the
        // boundary. The caller has already returned, so a refused start is
        // reported there (S-333: a render running → a notice, never dropped).
        deferPreviewStart(
          delaySeconds,
          async (): Promise<void> => {
            reportDeferredPreviewStart(await engine.previewPlay());
          },
          (err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            console.warn('[PluginHost] deferred preview start failed:', msg);
          }
        );
      } else {
        const playResult = await engine.previewPlay();
        // S-333: a render running → reason RENDER_IN_PROGRESS, retryable (busy, not broken).
        if (!playResult.ok) throw previewStartError(playResult);
      }
    } catch (error: unknown) {
      if (error instanceof PluginError) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      throw new PluginError('ENGINE_ERROR', `previewSample failed: ${msg}`);
    }
  }

  async stopPreview(): Promise<void> {
    try {
      // Cancel a still-armed quantized start before stopping the player, so a
      // toggle-off (or the panel closing) during the wait never fires late.
      const { cancelPendingPreviewStart } = await import('../preview-quantize');
      cancelPendingPreviewStart();
      const { getSharedEngine } = await import('../../../audio-engine/engine-client');
      const engine = await getSharedEngine();
      await engine.previewStopAndReset();
    } catch (error: unknown) {
      // Stop is best-effort — never throw from a stop call
      const msg = error instanceof Error ? error.message : String(error);
      console.warn('[PluginHost] stopPreview failed:', msg);
    }
  }

  async getAudioFileInfo(filePath: string): Promise<PluginAudioFileInfo> {
    if (typeof filePath !== 'string' || filePath.length === 0 || !fs.existsSync(filePath)) {
      throw new PluginError('VALIDATION_ERROR', `getAudioFileInfo: file not found: ${filePath}`);
    }
    const { extractAudioFeatures } = await import('../audio-feature-service');
    const probe = await extractAudioFeatures(filePath);
    if (!probe.success || !probe.features) {
      throw new PluginError(
        'ENGINE_ERROR',
        `getAudioFileInfo: could not analyze ${filePath}${probe.error ? ` (${probe.error})` : ''}`
      );
    }
    return {
      durationSeconds: probe.features.durationSeconds,
      sampleRate: probe.features.sampleRate,
      channels: probe.features.channels,
    };
  }

  // -------------------------------------------------------------------------
  // Audio Generation (Phase 2)
  // -------------------------------------------------------------------------

  async generateAudioTexture(request: PluginAudioTextureRequest): Promise<PluginAudioTextureResult> {
    const sceneId = this.activeSceneId;
    try {
      const { generateAndSaveAudioTexture, computeLyriaChunkBars } = await import('../audio-texture-service');

      const context = await this.getMusicalContext();
      const bpm = request.bpm ?? context.bpm;
      const targetBars = context.bars;

      // Pass the user's prompt directly as the description.
      // The gateway already adds BPM, key, and time signature to the Lyria prompt.
      // Genre is intentionally omitted — it tends to dominate the generation
      // and override the user's specific instrument/sound request.
      const description = request.prompt;

      // Get project path for saving
      const projectPath: string | null = null;
      if (this.projectId) {
        try {
          // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
          throw new LegacyDatabaseRetiredError('samples: the music DB rows');
        } catch { /* fallback to null */ }
      }

      const isSong = request.generation === 'song';
      const effectiveTargetBars = typeof request.barCount === 'number' && request.barCount >= 1
        ? Math.min(256, Math.round(request.barCount))
        : targetBars;
      const { formatLyriaChordSymbol } = await import('../../../shared/audio/lyria-chord-timeline');
      const { chunkBars, repeatCount } = isSong
        ? { chunkBars: effectiveTargetBars, repeatCount: 1 }
        : computeLyriaChunkBars(effectiveTargetBars, bpm, context.timeSignature);
      const chordTimeline = isSong
        ? (request.chordTimeline ?? (context.chordProgression ?? []).map((c) => ({
            symbol: formatLyriaChordSymbol(c.symbol),
            start_qn: c.startQn,
            end_qn: c.endQn,
          })).filter((c) => c.symbol && c.end_qn > c.start_qn))
        : undefined;

      const lyriaRequest = {
        bpm,
        key: `${context.key} ${context.mode}`,
        chords: [] as string[],  // Omit raw chords in clip mode — Lyria's language filter rejects structured chord notation
        description,
        bar_count: chunkBars,
        time_sig: context.timeSignature,
        ...(request.negativePrompt?.trim() ? { negative_prompt: request.negativePrompt.trim() } : {}),
        ...(isSong
          ? {
              generation: 'song' as const,
              instrumental: request.instrumental !== false,
              ...(chordTimeline && chordTimeline.length > 0 ? { chord_timeline: chordTimeline } : {}),
              ...(request.sections && request.sections.length > 0 ? { sections: request.sections } : {}),
            }
          : {}),
      };

      console.log(`[PluginHost:${this.pluginId}] generateAudioTexture request → Lyria:`, {
        bpm: lyriaRequest.bpm,
        key: lyriaRequest.key,
        chunkBars: lyriaRequest.bar_count,
        targetBars: effectiveTargetBars,
        repeatCount,
        generation: isSong ? 'song' : 'clip',
        time_sig: lyriaRequest.time_sig,
        description: lyriaRequest.description,
      });

      const result = await generateAndSaveAudioTexture(
        lyriaRequest,
        projectPath,
        this.projectId ?? undefined,
        sceneId ?? undefined,
        effectiveTargetBars,
      );

      if (!result.success) {
        if (result.refused) throw panelErrorOf(new AiServiceError(result.refused, result.error ?? 'Audio generation was refused'), 'Audio generation failed');
        throw new PluginError('ENGINE_ERROR', `Audio generation failed: ${result.error ?? 'Unknown error'}`);
      }

      const filePath = result.processedFilePath ?? result.rawFilePath ?? '';
      console.log(`[PluginHost:${this.pluginId}] generateAudioTexture result:`, {
        rawFilePath: result.rawFilePath ?? '(none)',
        processedFilePath: result.processedFilePath ?? '(none)',
        fileUsedForEngine: filePath,
        cuePointsBeats: result.cuePoints?.beats.length ?? 0,
      });
      const durationSeconds =
        request.durationSeconds ?? result.durationSeconds ?? barsToSeconds(effectiveTargetBars, bpm, context.timeSignature);

      // Cue points only apply when we used the processed file (the trim
      // output the beats were detected against). If we fell back to the
      // raw file, the beat positions wouldn't line up.
      const cuePoints = (result.processedFilePath && result.cuePoints) ? result.cuePoints : null;
      // Raw cue points + raw file path drive the trim editor. Only meaningful
      // when both the raw file and the input-domain beats are present.
      const rawFilePath = result.rawFilePath ?? null;
      const rawCuePoints = (rawFilePath && result.rawCuePoints) ? result.rawCuePoints : null;
      const inputStartSample = result.inputStartSample ?? null;

      return {
        filePath,
        durationSeconds,
        cuePoints,
        rawFilePath,
        rawCuePoints,
        inputStartSample,
        generation: result.generation ?? (isSong ? 'song' : 'clip'),
        model: result.model ?? null,
        songPlan: result.songPlan ?? null,
        promptUsed: result.promptUsed ?? null,
        audioUsageInfo: result.audio_usage_info
          ? {
              dailyUsed: result.audio_usage_info.daily_used,
              dailyLimit: result.audio_usage_info.daily_limit,
              dailyRemaining: result.audio_usage_info.daily_remaining,
              monthlyUsed: result.audio_usage_info.monthly_used,
              monthlyLimit: result.audio_usage_info.monthly_limit,
              monthlyRemaining: result.audio_usage_info.monthly_remaining,
              dailySongsUsed: result.audio_usage_info.daily_songs_used ?? null,
              dailySongLimit: result.audio_usage_info.daily_song_limit ?? null,
            }
          : null,
      };
    } catch (error: unknown) {
      if (error instanceof PluginError) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      throw new PluginError('ENGINE_ERROR', `Failed to generate audio texture: ${msg}`);
    }
  }
  // -------------------------------------------------------------------------
  // Vocal rendering (@since SDK 3.4.0)
  // -------------------------------------------------------------------------

  /**
   * Speech voices installed on this machine. The roster is the OS's, so it
   * differs between macOS and Windows and between machines — callers enumerate
   * at runtime rather than hardcoding a list. Never throws: a missing speech
   * subsystem yields an empty roster, which the panel shows as "Default voice".
   */
  async listSystemVoices(): Promise<VocalSystemVoice[]> {
    const { listSystemVoices } = await import('../vocal-synth-service');
    const { getConsistentUserDataPath } = await import('../../../shared/paths');
    // OS voices first (the default), installed model voices appended.
    return listSystemVoices(getConsistentUserDataPath());
  }

  /**
   * Speak each syllable with a system voice and force its pitch to the MIDI
   * note it was given, returning one rendered WAV for the whole line.
   *
   * No ownership check: this renders a FILE and touches no track. The caller
   * places it with `writeAudioClip`, which does assert ownership.
   */
  async renderVocalLine(request: VocalRenderRequest): Promise<VocalRenderResult> {
    try {
      // Same save-location convention as generated audio textures: alongside
      // the project when there is one, else the shared user-data audio dir.
      let saveDir: string;
      const projectPath: string | null = null;
      if (this.projectId) {
        try {
          // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
          throw new LegacyDatabaseRetiredError('samples: the music DB rows');
        } catch {
          /* fall through to user-data */
        }
      }
      if (projectPath) {
        saveDir = path.join(path.dirname(projectPath), 'vocal_renders');
      } else {
        const { getConsistentUserDataPath } = await import('../../../shared/paths');
        saveDir = path.join(getConsistentUserDataPath(), 'audio', 'vocal_renders');
      }

      const { renderVocalLine } = await import('../vocal-synth-service');
      const { getConsistentUserDataPath } = await import('../../../shared/paths');
      const result = await renderVocalLine(request, saveDir, getConsistentUserDataPath());
      console.log(`[PluginHost:${this.pluginId}] renderVocalLine →`, {
        syllables: request.syllables.length,
        voice: request.ttsVoice ?? '(default)',
        unvoiced: result.unvoicedIndices.length,
        filePath: result.filePath,
      });
      return result;
    } catch (error: unknown) {
      if (error instanceof PluginError) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      throw new PluginError('ENGINE_ERROR', `Failed to render vocal line: ${msg}`);
    }
  }
  // -------------------------------------------------------------------------
  // Downloadable vocal models (@since SDK 3.6.0)
  // -------------------------------------------------------------------------

  /**
   * The catalogue of downloadable third-party voice models with live install
   * state (and download progress while one is in flight). Poll during an
   * install; the roster from `listSystemVoices` gains/loses the model voices
   * as installs land and uninstalls complete.
   */
  async listVocalModels(): Promise<VocalModelStatusInfo[]> {
    const { listVocalModels } = await import('../vocal-model-installer');
    const { getConsistentUserDataPath } = await import('../../../shared/paths');
    return listVocalModels(getConsistentUserDataPath());
  }

  /**
   * Download + verify + install a model (checksum-pinned official assets;
   * atomic arrival). Resolves when installed; rejects with the reason on
   * failure. The shared voice engine rides along with the first model.
   */
  async installVocalModel(modelId: string): Promise<void> {
    const { installVocalModel } = await import('../vocal-model-installer');
    const { getConsistentUserDataPath } = await import('../../../shared/paths');
    await installVocalModel(getConsistentUserDataPath(), modelId);
  }

  /**
   * Remove an installed model (and the engine, with the last one). Configs
   * referencing its voices fall back to the system default at render time.
   */
  async uninstallVocalModel(modelId: string): Promise<void> {
    const { uninstallVocalModel } = await import('../vocal-model-installer');
    const { getConsistentUserDataPath } = await import('../../../shared/paths');
    uninstallVocalModel(getConsistentUserDataPath(), modelId);
  }
  };
}
