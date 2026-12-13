/**
 * Render a stutter / chopped variant of a library sample into a NEW library
 * sample (md5-deduped ingest).
 *
 * Extracted from the PluginHost `renderSampleEffect` mixin (plugin-host-mixins/
 * samples.ts) so BOTH the host (loops panel audio-transition type selector)
 * and the Transition Designer agent tool (`transition_add_fade` with
 * effect=stutter|chopped) render through ONE implementation — same pattern as
 * `track-sound-read.ts`. Renders via the out-of-process `sas-audio-tool`
 * (`trimBeatRange`), NOT the engine — it deliberately does not take the
 * global render lock.
 */

import { PluginError } from '../../shared/types/plugin-sdk.types';
import { barsToQn } from '../../shared/utils/time-signature';
import type { DbSample } from '../../shared/types/sample-library.types';

export interface SampleEffectSpec {
  effect: 'stutter' | 'chopped' | 'filter' | 'tape-stop' | 'delay';
  bars: number;
  bpm: number;
  repeats?: number;
  slices?: number;
  /** filter effect only: sweep shape (defaults: highpass 20 → 2400 Hz). */
  filterType?: 'highpass' | 'lowpass';
  startHz?: number;
  endHz?: number;
  /** tape-stop effect only (defaults: stop over one bar). */
  tapeDirection?: 'stop' | 'start';
  tapeSpanSeconds?: number;
  /** delay effect only: delay time in beats (default 0.75 = dotted 8th). */
  delayBeats?: number;
  /** delay effect only: feedback 0..0.95 (default 0.45). */
  feedback?: number;
  /** delay effect only: wet mix 0..1 (default 0.5). */
  mix?: number;
}

/**
 * Render `spec.effect` over the whole loop of `inputPath` into `outputPath` (a WAV), through the out-of-process
 * `sas-audio-tool`. Writes nothing else but a temp trim file it deletes. The ONE effect implementation: the library
 * ingest below (legacy projects) and the scratch render of a new-engine project (core-sample-effect.ts, J8) both
 * call it. Throws `PluginError` ENGINE_ERROR on a failed render step.
 */
export async function renderSampleEffectFile(
  inputPath: string,
  spec: SampleEffectSpec,
  outputPath: string,
): Promise<{ durationSeconds: number }> {
  const os = await import('os');
  const pathMod = await import('path');
  const fsp = (await import('fs')).promises;
  const { v4: uuidv4 } = await import('uuid');
  const { tapeStop, trimBeatRange, filterSweep, echo } = await import('./audio-chop-service');
  const meter = 4 as const;
  const durationBeats = Math.max(barsToQn(1), barsToQn(spec.bars));
  const tmpOut = outputPath;
  const tmpTrim = pathMod.join(os.tmpdir(), `sas-fx-trim-${uuidv4()}.wav`);
  const source = { filePath: inputPath };
  try {
    let renderedDurationSeconds: number;
    if (spec.effect === 'filter') {
      // Filter sweep: trim the loop to length (plain), then ramp the cutoff
      // across the WHOLE trimmed file (click-free per-block biquad — the
      // dormant legacy-pipeline DSP, rewired). Defaults are the classic
      // "filter out": a highpass climbing out of the lows.
      const trim = await trimBeatRange({
        inputPath: source.filePath,
        outputPath: tmpTrim,
        bpm: spec.bpm,
        meter,
        startBeat: 0,
        durationBeats,
      });
      if (!trim.success) {
        throw new PluginError('ENGINE_ERROR', `filter render failed (trim): ${trim.error}`);
      }
      const sweep = await filterSweep({
        inputPath: trim.outputPath,
        outputPath: tmpOut,
        filterType: spec.filterType ?? 'highpass',
        startHz: spec.startHz ?? 20,
        endHz: spec.endHz ?? 2400,
        curve: 'exp',
      });
      if (!sweep.success) {
        throw new PluginError('ENGINE_ERROR', `filter render failed (sweep): ${sweep.error}`);
      }
      renderedDurationSeconds = trim.durationSeconds;
    } else if (spec.effect === 'tape-stop') {
      // Tape-stop: trim to length, then the varispeed ramp — stop collapses
      // the final span (out-fades), start winds up the head (in-fades).
      const trim = await trimBeatRange({
        inputPath: source.filePath,
        outputPath: tmpTrim,
        bpm: spec.bpm,
        meter,
        startBeat: 0,
        durationBeats,
      });
      if (!trim.success) {
        throw new PluginError('ENGINE_ERROR', `tape-stop render failed (trim): ${trim.error}`);
      }
      const ramp = await tapeStop({
        inputPath: trim.outputPath,
        outputPath: tmpOut,
        direction: spec.tapeDirection ?? 'stop',
        spanSeconds: spec.tapeSpanSeconds ?? (60 / spec.bpm) * 4, // one 4/4 bar
        curve: 'lin',
      });
      if (!ramp.success) {
        throw new PluginError('ENGINE_ERROR', `tape-stop render failed (ramp): ${ramp.error}`);
      }
      renderedDurationSeconds = trim.durationSeconds;
    } else if (spec.effect === 'delay') {
      // Delay-throw: trim to length, then a feedback echo (cmd_effects.cpp
      // echo). Tail is pinned to 0 so the sample keeps its exact bar length —
      // the repeats ring INSIDE the loop; anything longer would only be
      // chopped off again by scene-fit downstream.
      const trim = await trimBeatRange({
        inputPath: source.filePath,
        outputPath: tmpTrim,
        bpm: spec.bpm,
        meter,
        startBeat: 0,
        durationBeats,
      });
      if (!trim.success) {
        throw new PluginError('ENGINE_ERROR', `delay render failed (trim): ${trim.error}`);
      }
      const echoed = await echo({
        inputPath: trim.outputPath,
        outputPath: tmpOut,
        delaySeconds: (60 / spec.bpm) * (spec.delayBeats ?? 0.75),
        feedback: spec.feedback ?? 0.45,
        mix: spec.mix ?? 0.5,
        tailSeconds: 0,
      });
      if (!echoed.success) {
        throw new PluginError('ENGINE_ERROR', `delay render failed (echo): ${echoed.error}`);
      }
      renderedDurationSeconds = trim.durationSeconds;
    } else {
      // Both effects are a single trim-range over the whole loop: stutter tiles a
      // slice; chopped reverses then tiles (a chunkier, rearranged feel).
      const res = await trimBeatRange({
        inputPath: source.filePath,
        outputPath: tmpOut,
        bpm: spec.bpm,
        meter,
        startBeat: 0,
        durationBeats,
        reverse: spec.effect === 'chopped',
        stutterRepeatCount: spec.effect === 'stutter' ? (spec.repeats ?? 8) : (spec.slices ?? 4),
      });
      if (!res.success) {
        throw new PluginError('ENGINE_ERROR', `${spec.effect} render failed: ${res.error}`);
      }
      renderedDurationSeconds = res.durationSeconds;
    }

    return { durationSeconds: renderedDurationSeconds };
  } finally {
    await fsp.rm(tmpTrim, { force: true }).catch(() => {});
  }
}

/**
 * Render `spec.effect` over the whole loop and ingest the produced WAV as a
 * new library sample (dedup by md5). Returns the library sample row (existing
 * row when an identical render was already ingested).
 *
 * Throws `PluginError` on failure (FILE_NOT_FOUND / ENGINE_ERROR) — identical
 * error surface to the pre-extraction mixin.
 */
export async function renderSampleEffectToLibrary(
  sampleId: string,
  spec: SampleEffectSpec,
): Promise<DbSample> {
  const { getSampleLibraryService } = await import('./sample-library-service');
  const svc = getSampleLibraryService();
  const source = svc.getSampleById(sampleId);
  if (!source) throw new PluginError('FILE_NOT_FOUND', `Sample not found: ${sampleId}`);

  const os = await import('os');
  const pathMod = await import('path');
  const fsp = (await import('fs')).promises;
  const { v4: uuidv4 } = await import('uuid');
  const { getSamplesCategoryDirectory, computeMD5 } = await import('./sample-ingestion-service');

  const tmpOut = pathMod.join(os.tmpdir(), `sas-fx-${uuidv4()}.wav`);
  try {
    const { durationSeconds: renderedDurationSeconds } = await renderSampleEffectFile(source.filePath, spec, tmpOut);

    // Ingest the produced WAV as a new library sample (dedup by md5).
    const md5Hash = await computeMD5(tmpOut);
    const sample =
      svc.getSampleByMd5Hash(md5Hash) ??
      (await (async (): Promise<DbSample> => {
        const category = source.category ?? 'other';
        const destDir = getSamplesCategoryDirectory(category);
        await fsp.mkdir(destDir, { recursive: true });
        const storageFilename = `${uuidv4()}.wav`;
        const destPath = pathMod.join(destDir, storageFilename);
        await fsp.copyFile(tmpOut, destPath);
        const stats = await fsp.stat(destPath);
        return svc.createSample({
          filename: `${source.filename.replace(/\.[^.]+$/, '')}_${spec.effect}.wav`,
          storageFilename,
          filePath: destPath,
          originalPath: source.filePath,
          fileSizeBytes: stats.size,
          durationSeconds: renderedDurationSeconds,
          durationBars: spec.bars,
          bpm: spec.bpm,
          keyTonic: source.keyTonic ?? undefined,
          keyMode: source.keyMode ?? undefined,
          category,
          md5Hash,
        });
      })());

    return sample;
  } catch (error: unknown) {
    if (error instanceof PluginError) throw error;
    const msg = error instanceof Error ? error.message : String(error);
    throw new PluginError('ENGINE_ERROR', `renderSampleEffect failed: ${msg}`);
  } finally {
    await fsp.rm(tmpOut, { force: true }).catch(() => {});
  }
}
