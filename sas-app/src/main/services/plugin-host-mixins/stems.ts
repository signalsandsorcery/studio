import * as path from 'path';
import * as fs from 'fs';
import {
  PluginError,
  type AudioProcessingOp,
  type ProcessAudioResult,
  type PluginStemSplitResult,
  type PluginStemTrackInfo,
  type ExportTrackAudioResult,
  type PluginCuePoints,
} from '../../../shared/types/plugin-sdk.types';
import { getConsistentUserDataPath } from '../../../shared/paths';
import type { PluginHostImplCore } from '../plugin-host-impl';
import { LegacyDatabaseRetiredError } from '../../../music-engine/legacy-db-retirement';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/**
 * Stem-splitting + track-audio export/replace + audio-processing methods for
 * PluginHostImpl, extracted as a mixin from plugin-host-impl.ts (god-file split
 * W8). The module-level buildProcessorArgs arg-builder (only used here) moves
 * with the cluster. Reaches shared state + helpers (getEngine, assertOwned,
 * assertActiveScene) via the protected members on PluginHostImplCore.
 */
export function StemMethods<TBase extends GConstructor<PluginHostImplCore>>(Base: TBase) {
  return class extends Base {

  async splitStems(trackId: string): Promise<PluginStemSplitResult> {
    this.assertOwned(trackId);
    const sceneId = this.assertActiveScene();
    // Meter gate (SDK 2.50.0): stem generation creates new audio tracks sized
    // to the scene loop — refuse in scenes the plugin's manifest doesn't cover.
    await this.assertSceneMeterSupported(sceneId);

    // 1. Get audio file path for this track from plugin_data
    const dbId = this.engineIdToDbId.get(trackId);
    if (!dbId) {
      throw new PluginError('TRACK_NOT_FOUND', `No DB ID found for track ${trackId}`);
    }

    const audioFilePath = this.dataService?.get('scene', sceneId, `track:${dbId}:audio_file_path`);
    if (!audioFilePath || typeof audioFilePath !== 'string') {
      throw new PluginError('ENGINE_ERROR', 'Track has no audio file to split. Generate audio first.');
    }

    // 2. Resolve relative path to absolute (same pattern as writeAudioClip)
    const { resolveAudioPath } = await import('../audio-texture-service');
    const resolvedPath = resolveAudioPath(audioFilePath, null);

    console.log(`[PluginHost:${this.pluginId}] splitStems: track=${trackId}, audioPath=${resolvedPath}`);

    // 3. Call stem split service
    const { splitStems: splitStemsService, cleanupStemTempDir } = await import('../stem-split-service');
    const result = await splitStemsService(resolvedPath);

    if (!result.success || result.stems.length === 0) {
      // #579: a known requirement (DISK_SPACE) keeps its stable code in details (the SDK's code list is unchanged)
      throw new PluginError('ENGINE_ERROR', `Stem splitting failed: ${result.error ?? 'No stems produced'}`, result.errorCode ? { reason: result.errorCode } : undefined);
    }

    // 4. Move stem files from temp dir to a persistent stems/ directory
    //    alongside the project's audio files (or app data fallback)
    const fsPromises = await import('fs/promises');
    const pathMod = await import('path');
    const sourceDir = pathMod.dirname(resolvedPath);
    const stemsDir = pathMod.join(sourceDir, 'stems');
    await fsPromises.mkdir(stemsDir, { recursive: true });

    // Build a unique prefix from the original filename
    const sourceBaseName = pathMod.basename(resolvedPath, pathMod.extname(resolvedPath));

    // Move each stem file to the permanent stems/ directory
    const movedStems: Array<{ stemType: typeof result.stems[0]['stemType']; filePath: string }> = [];
    for (const stemFile of result.stems) {
      const destFileName = `${sourceBaseName}_${stemFile.stemType}.wav`;
      const destPath = pathMod.join(stemsDir, destFileName);
      await fsPromises.copyFile(stemFile.filePath, destPath);
      movedStems.push({ stemType: stemFile.stemType, filePath: destPath });
    }

    // Clean up the temp directory now that files are moved
    if (result.stems.length > 0) {
      const tempDir = pathMod.dirname(result.stems[0].filePath);
      await cleanupStemTempDir(tempDir);
    }

    console.log(`[PluginHost:${this.pluginId}] Stem files saved to ${stemsDir}`);

    // 5. Get the original track's display name + cue points. Demucs is
    //    sample-accurate (the stems are time-aligned to the source), so
    //    the parent's beat positions are correct for every stem too. We
    //    inherit them so the OffsetScrubber works on stem tracks without
    //    re-running detection.
    const trackInfo = await this.getTrackInfo(trackId);
    const parentName = trackInfo.name || 'audio';
    let parentCues: PluginCuePoints | null = null;
    try {
      parentCues = await this.getCuePoints(trackId);
    } catch (err) {
      // Best-effort — stem tracks just won't have cue points if the
      // parent doesn't, which is fine (tracks generated before this
      // feature shipped are in this state).
      console.warn(`[PluginHost:${this.pluginId}] splitStems: getCuePoints(parent) failed:`, err);
    }

    // 6. Create a new track for each stem, auto-muted
    const stemTracks: PluginStemTrackInfo[] = [];

    for (const stemFile of movedStems) {
      try {
        const stemTrackName = `${parentName} (${stemFile.stemType})`;
        const handle = await this.createTrack({ name: stemTrackName });

        await this.writeAudioClip(handle.id, stemFile.filePath);
        await this.setTrackMute(handle.id, true);
        await this.setTrackSolo(handle.id, false);
        await this.setTrackVolume(handle.id, 0.75);

        // Inherit cue points from the parent so the OffsetScrubber
        // shows beat ticks immediately. Failures are non-fatal — the
        // stem track still works without them.
        if (parentCues) {
          try {
            await this.setCuePoints(handle.id, parentCues);
          } catch (err) {
            console.warn(
              `[PluginHost:${this.pluginId}] splitStems: setCuePoints on stem failed:`,
              err
            );
          }
        }

        // Store stem metadata in plugin_data
        const stemDbId = this.engineIdToDbId.get(handle.id);
        if (stemDbId && this.dataService) {
          this.dataService.set('scene', sceneId, `track:${stemDbId}:stem_type`, stemFile.stemType);
          this.dataService.set('scene', sceneId, `track:${stemDbId}:stem_parent`, dbId);
        }

        stemTracks.push({ stemType: stemFile.stemType, track: handle });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[PluginHost:${this.pluginId}] Failed to create stem track ${stemFile.stemType}: ${msg}`);
        // Continue with remaining stems rather than failing entirely
      }
    }

    // 7. Auto-mute the original track and ensure no solo
    try {
      await this.setTrackMute(trackId, true);
      await this.setTrackSolo(trackId, false);
    } catch (err) {
      console.warn(`[PluginHost:${this.pluginId}] Failed to mute original track: ${err}`);
    }

    console.log(`[PluginHost:${this.pluginId}] splitStems complete: ${stemTracks.length} stem tracks created`);

    return { stems: stemTracks };
  }

  async isStemSplitterAvailable(): Promise<boolean> {
    const { StemSplitterInstallerService } = await import('../stem-splitter-installer');
    return StemSplitterInstallerService.isAvailable();
  }

  // -------------------------------------------------------------------------
  // Audio Processing Bridge (SDK 1.2.0 — design §16)
  // -------------------------------------------------------------------------

  async exportTrackAudio(trackId: string): Promise<ExportTrackAudioResult> {
    this.assertOwned(trackId);
    // S-258: the shared track-bounce recipe (services/track-bounce.ts, also the export_track_audio tool's):
    // the track's OWN scene, only this track, the scene's bars + meter, as heard, under the render lock.
    // Never live sibling mutes — the engine force-unmutes every track for a render, so the old mute dance
    // exported the whole active scene while the user heard the mutes.
    const { isTransitionRenderInProgress, yieldBackgroundRender, describeActiveRender, getActiveRenderKind } = await import(
      '../transition-render-lock'
    );
    await yieldBackgroundRender(); // S-115: background work (arrangement prep) steps aside for the user
    if (isTransitionRenderInProgress()) {
      throw new PluginError(
        'ENGINE_ERROR',
        `exportTrackAudio: ${describeActiveRender(getActiveRenderKind())} — the export can start once it finishes`,
        { reason: 'TRANSITION_RENDER_IN_PROGRESS', retryable: true }
      );
    }

    const projectId = this.projectId;
    if (!projectId) throw new PluginError('NO_PROJECT', 'exportTrackAudio: no project is bound');
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('stems: the music DB rows');
  }

  async processAudio(
    inputPath: string,
    operations: AudioProcessingOp[]
  ): Promise<ProcessAudioResult> {
    if (!fs.existsSync(inputPath)) {
      throw new PluginError('FILE_NOT_FOUND', `processAudio: input file does not exist: ${inputPath}`);
    }
    if (operations.length === 0) {
      return { outputPath: inputPath };
    }

    const { AudioToolInstallerService } = await import('../audio-tool-installer');
    const processorBinary = AudioToolInstallerService.getBinaryPath();
    const { execFile } = await import('child_process');
    const { promisify } = await import('util');
    const execFileAsync = promisify(execFile);

    const crypto = await import('crypto');
    const chainHash = crypto
      .createHash('md5')
      .update(inputPath + JSON.stringify(operations) + Date.now())
      .digest('hex')
      .slice(0, 12);
    const workDir = path.join(getConsistentUserDataPath(), 'temp', 'fx-chain', chainHash);
    if (!fs.existsSync(workDir)) fs.mkdirSync(workDir, { recursive: true });

    const intermediates: string[] = [];
    let currentInput = inputPath;

    try {
      for (let i = 0; i < operations.length; i++) {
        const op = operations[i];
        const outputPath = path.join(workDir, `step-${i}-${op.tool}.wav`);
        // time-stretch needs a real source BPM (the input's current tempo),
        // resolved out-of-band (explicit param or async tempo probe). Never
        // default source = target — that is a 1.0-ratio no-op (the prior bug).
        // D-868: compress runs the bundled ffmpeg's acompressor (ffmpeg-compress.ts), not sas-audio-tool.
        if (op.tool === 'compress') {
          const { runFfmpegCompress, FfmpegError } = await import('../ffmpeg-compress');
          try {
            await runFfmpegCompress(currentInput, outputPath, op.params ?? {});
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            const code = err instanceof FfmpegError && err.code === 'INVALID_PARAM' ? 'VALIDATION_ERROR' : 'ENGINE_ERROR';
            // #579 (D-872): the SDK has no code for a missing requirement, so the stable reason rides in details.
            const reason = err instanceof FfmpegError ? err.code : 'FFMPEG_FAILED';
            throw new PluginError(code, `processAudio: 'compress' failed at step ${i}: ${msg}`, { reason });
          }
          if (currentInput !== inputPath) intermediates.push(currentInput);
          currentInput = outputPath;
          continue;
        }
        const args =
          op.tool === 'time-stretch'
            ? await this.buildTimeStretchProcessorArgs(op, currentInput, outputPath)
            : op.tool === 'trim'
              ? await trimProcessorArgs(op, currentInput, outputPath, i)
              : buildProcessorArgs(op, currentInput, outputPath);

        try {
          await execFileAsync(processorBinary, args, { timeout: 30000 });
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new PluginError(
            'ENGINE_ERROR',
            `processAudio: '${op.tool}' failed at step ${i}: ${msg}`
          );
        }

        if (currentInput !== inputPath) intermediates.push(currentInput);
        currentInput = outputPath;
      }

      return { outputPath: currentInput };
    } finally {
      // Clean up intermediates (not the final output — the caller owns that).
      for (const p of intermediates) {
        try {
          fs.unlinkSync(p);
        } catch {
          /* ignore */
        }
      }
    }
  }

  /**
   * Build `time-stretch` args for processAudio with a REAL source BPM.
   *
   * The bundled binary's stretch ratio is `target_bpm / source_bpm`, so a
   * correct source BPM is mandatory. The SDK op may omit it; when it does we
   * detect the input's tempo via `extractAudioFeatures`. We never fall back to
   * `source = target` — that yields a 1.0 ratio (a silent no-op), the original
   * bug. Throws a PluginError when the source tempo can't be resolved.
   */
  private async buildTimeStretchProcessorArgs(
    op: Extract<AudioProcessingOp, { tool: 'time-stretch' }>,
    input: string,
    output: string
  ): Promise<string[]> {
    const targetBpm = op.params.target_bpm;
    if (!Number.isFinite(targetBpm) || targetBpm <= 0) {
      throw new PluginError(
        'ENGINE_ERROR',
        `time-stretch: target_bpm must be > 0 (got ${targetBpm})`
      );
    }

    let sourceBpm = op.params.source_bpm;
    if (sourceBpm == null) {
      const { extractAudioFeatures } = await import('../audio-feature-service');
      const probe = await extractAudioFeatures(input);
      if (
        !probe.success ||
        !probe.features ||
        !Number.isFinite(probe.features.bpm) ||
        probe.features.bpm <= 0
      ) {
        throw new PluginError(
          'ENGINE_ERROR',
          `time-stretch: could not detect the input tempo${probe.error ? ` (${probe.error})` : ''}. Pass source_bpm explicitly.`
        );
      }
      sourceBpm = probe.features.bpm;
    }

    if (!Number.isFinite(sourceBpm) || sourceBpm <= 0) {
      throw new PluginError(
        'ENGINE_ERROR',
        `time-stretch: source_bpm must be > 0 (got ${sourceBpm})`
      );
    }

    return [
      'time-stretch',
      '--input',
      input,
      '--output',
      output,
      '--source-bpm',
      String(sourceBpm),
      '--target-bpm',
      String(targetBpm),
    ];
  }

  async replaceTrackAudio(trackId: string, audioPath: string): Promise<void> {
    this.assertOwned(trackId);
    if (!fs.existsSync(audioPath)) {
      throw new PluginError(
        'FILE_NOT_FOUND',
        `replaceTrackAudio: audio file does not exist: ${audioPath}`
      );
    }

    // Look up the track kind. In this codebase, MIDI/synth tracks live in
    // `tracks` and audio tracks live in `audio_tracks`. Whether this is a
    // MIDI-track replacement (archive + new audio row) or an audio-track
    // swap (clear clips + add) depends on where the row is.
    if (!this.projectId) {
      throw new PluginError(
        'NO_PROJECT',
        'replaceTrackAudio requires a bound project'
      );
    }

    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('stems: the music DB rows');
  }
  };
}

// ---------------------------------------------------------------------------
// Audio-tool arg builder — maps AudioProcessingOp -> CLI flags for the
// bundled sas-audio-tool binary. See `sas-audio-tool --help` for the
// canonical list of subcommands.
// ---------------------------------------------------------------------------
/** `trim` in seconds. A bad range is the caller's to fix (VALIDATION_ERROR); an unreadable file is not. */
async function trimProcessorArgs(
  op: Extract<AudioProcessingOp, { tool: 'trim' }>,
  input: string,
  output: string,
  step: number
): Promise<string[]> {
  const { buildTrimArgs } = await import('../audio-trim-args');
  const built = await buildTrimArgs(op, input, output);
  if ('error' in built) {
    const code = built.code === 'TRIM_PROBE_FAILED' ? 'ENGINE_ERROR' : 'VALIDATION_ERROR';
    throw new PluginError(code, `processAudio: 'trim' failed at step ${step}: ${built.error}. ${built.suggestion}`, {
      reason: built.code,
    });
  }
  return built.args;
}

function buildProcessorArgs(
  op: AudioProcessingOp,
  input: string,
  output: string
): string[] {
  const io = ['--input', input, '--output', output];
  switch (op.tool) {
    case 'normalize':
      return ['normalize', ...io];
    case 'compress':
      // Runs the bundled ffmpeg (processAudio's loop, ffmpeg-compress.ts). Reaching here is a bug.
      throw new PluginError('ENGINE_ERROR', 'compress is handled by runFfmpegCompress; should not reach buildProcessorArgs');
    case 'eq': {
      // Binary takes one band at a time (freq/gain-db/q). The design-level
      // three-band shape (low_gain/mid_gain/high_gain) maps to a three-call
      // chain at the caller; the single-op form here takes the first
      // non-zero gain as a single 1000Hz band fallback. Callers that want
      // precise EQ should issue three `eq` ops explicitly.
      const args = ['eq', ...io];
      const p = op.params ?? {};
      let freq = 1000;
      let gainDb = 0;
      if (p.low_gain) {
        freq = 120;
        gainDb = p.low_gain;
      } else if (p.high_gain) {
        freq = 8000;
        gainDb = p.high_gain;
      } else if (p.mid_gain) {
        freq = 1000;
        gainDb = p.mid_gain;
      }
      args.push('--freq', String(freq), '--gain-db', String(gainDb));
      return args;
    }
    case 'reverb': {
      const args = ['reverb', ...io];
      if (op.params?.room_size !== undefined) args.push('--room-size', String(op.params.room_size));
      if (op.params?.dry_wet !== undefined) args.push('--wet-level', String(op.params.dry_wet));
      return args;
    }
    case 'pitch-shift':
      return ['pitch-shift', ...io, '--semitones', String(op.params.semitones)];
    case 'time-stretch':
      // Handled out-of-band by PluginHostImpl.buildTimeStretchProcessorArgs
      // (needs an async tempo probe to resolve source BPM when not supplied).
      // Reaching here is a bug.
      throw new PluginError(
        'ENGINE_ERROR',
        'time-stretch is handled by buildTimeStretchProcessorArgs; should not reach buildProcessorArgs'
      );
    case 'filter':
      return [
        'filter',
        ...io,
        '--type',
        op.params.type,
        '--cutoff-hz',
        String(op.params.cutoff),
      ];
    case 'gain':
      return ['gain', ...io, '--db', String(op.params.db)];
    case 'limit':
      return ['limit', ...io];
    case 'trim':
      // Handled by trimProcessorArgs (the file's sample rate is read first). Reaching here is a bug.
      throw new PluginError('ENGINE_ERROR', 'trim is handled by trimProcessorArgs; should not reach buildProcessorArgs');
    default: {
      const exhaustive: never = op;
      throw new PluginError('NOT_IMPLEMENTED', `Unknown audio op: ${JSON.stringify(exhaustive)}`);
    }
  }
}
