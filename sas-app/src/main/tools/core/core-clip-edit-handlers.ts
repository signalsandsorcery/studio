/**
 * S-637 (D-499, headless parity): the audio-clip and sample tools on a project of the engine core, each through the
 * path its panel takes (core-audio-clip-edit.ts, core-sample-tracks.ts):
 *   - `track_audio_cues`: the owning panel's clip-edit state read from the document and the track's data;
 *   - `track_audio_offset` / `track_audio_trim`: the owning panel's setAudioOffsetSamples / commitTrimWindow (the
 *     clip moved in place; the trim ONE batch onto a window of the raw blob, no file written);
 *   - `fit_sample_to_scene`: the loops panel's fitSampleToScene (a scratch copy, never a library row), kept for
 *     add_sample_track;
 *   - `edit_sample`: process_audio's chain into a scratch copy kept for add_sample_track (on the legacy engine the result is a
 *     new library sample; on core the v1 library is never written, D-488/D-490);
 *   - `sample_track_update`: the sample track's name, colour, mute and solo as ONE batch of intents;
 *   - `audio_track_delete`: the audio track's `track.remove` (one undo step).
 * The legacy tools are unchanged; these run only on a core project (the registry's core route). Nothing here reads or
 * writes a project row of the music DB, writes the sample library, or calls the legacy engine.
 */

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { PluginError, type PluginCuePoints, type PluginSampleInfo } from '../../../shared/types/plugin-sdk.types';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import { mkRemediation, remediationToSuggestion } from '../../services/next-steps-engine';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { findCoreTrack } from '../../services/core-document';
import { META_REGISTRY, metaPatchIntent } from '../../services/core-meta';
import { submitCoreIntents } from '../../services/core-write-context';
import type { CoreIntent, CoreWriteFailure } from '../../services/core-intents';
import { getCurrentCoreProject } from '../../services/core-project-state';
import { coreMusicalContextFor } from '../../services/core-musical-context';
import { coreClipEditState } from '../../services/core-audio-clip-edit';
import { coreSampleRecord, coreScratchSampleInfo, isCoreAudioTrack, keepCoreScratchSample, takeCoreProjectFitNote } from '../../services/core-sample-tracks';
import { getCoreProjectSample, isCoreProjectSampleId, projectSampleInfo, projectSamplesToolCall, sampleIdFor } from '../../services/core-project-samples';
import { isScratchSampleId, keepInScratch } from '../../services/sample-fit-scratch';
import { coreFailureResult } from '../lib/core-tool-result';
import { findSceneBySelector } from '../lib/prerequisites';
import { LOOPS_PLUGIN_ID, docOrFail, fail, invokeHost, librarySample, ownedTarget, panelFailure, sampleTrackRow } from './core-sample-handlers';
import { PanelNotActiveError } from '../../services/panel-not-active';

type Handler = (params: Record<string, unknown>) => Promise<OperationResult>;

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

/** A refused clip edit in the legacy tools' remediation words (VALIDATION / FILE_NOT_FOUND / the engine's). */
function clipEditFailure(action: string, message: string, err: unknown, fix: string): OperationResult {
  const reason = errText(err);
  const code = err instanceof PluginError ? err.code : 'ENGINE_ERROR';
  const retryable = err instanceof PluginError && err.details?.retryable === true;
  if (err instanceof PanelNotActiveError) return panelFailure(action, message, err, fix);
  const category = code === 'VALIDATION_ERROR' ? 'unsupported_value' : code === 'FILE_NOT_FOUND' ? 'fs_path_invalid' : code === 'NOT_OWNED' ? 'track_not_found' : 'engine_unreachable';
  const remediation = mkRemediation(category, { reason, fix, retryable });
  return { success: false, action, message, error: reason, suggestion: remediationToSuggestion(remediation), remediation };
}

/** The owning panel's view of the track: the call its host methods get. */
function ownerCall(owner: string, sceneId: string): { pluginId: string; activeSceneId: string; projectRef: string } {
  return { pluginId: owner, activeSceneId: sceneId, projectRef: getCurrentCoreProject()?.id ?? '' };
}

// ---------------------------------------------------------------------------------------------------------------
// track_audio_cues / track_audio_offset / track_audio_trim
// ---------------------------------------------------------------------------------------------------------------

const trackAudioCues: Handler = async (params) => {
  const action = 'track_audio_cues';
  const t = await ownedTarget(action, params.track);
  if (!t.ok) return t.fail;
  const sceneId = findCoreTrack(t.doc.project, t.track.id)?.scene.id ?? '';
  const state = await coreClipEditState(ownerCall(t.owner, sceneId), t.track.id);
  const beats = state.cuePoints?.beats.length ?? 0;
  return {
    success: true,
    action,
    message:
      state.rawAudioFilePath === null && state.audioFilePath === null
        ? `"${t.track.name}" carries no audio clip state yet`
        : `"${t.track.name}": ${beats} beat cue${beats === 1 ? '' : 's'}, offset ${state.offsetSamples} samples`,
    changes: { track: t.track.name, trackId: t.track.id, ...state },
  };
};

const trackAudioOffset: Handler = async (params) => {
  const action = 'track_audio_offset';
  const t = await ownedTarget(action, params.track);
  if (!t.ok) return t.fail;
  const offsetSamples = Number(params.offsetSamples);
  if (!Number.isFinite(offsetSamples) || !Number.isInteger(offsetSamples)) {
    const remediation = mkRemediation('unsupported_value', { reason: `offset must be a finite integer, got ${String(params.offsetSamples)}`, fix: 'Pass an integer offsetSamples (e.g. 4410 = 100ms at 44.1kHz).' });
    return { success: false, action, message: `Cannot offset "${t.track.name}"`, error: `offset must be a finite integer, got ${String(params.offsetSamples)}`, suggestion: remediationToSuggestion(remediation), remediation };
  }
  const sceneId = findCoreTrack(t.doc.project, t.track.id)?.scene.id ?? '';
  const before = (await coreClipEditState(ownerCall(t.owner, sceneId), t.track.id)).offsetSamples;
  try {
    await invokeHost<void>(t.owner, 'setAudioOffsetSamples', [t.track.id, offsetSamples], undefined);
  } catch (err: unknown) {
    return clipEditFailure(action, `Offset not applied to "${t.track.name}"`, err, 'The clip stays where it was. Pass an integer offsetSamples that leaves some of the clip to play; retry once the engine answers.');
  }
  const changed = before !== offsetSamples;
  const now = activeCoreDocument()?.doc;
  const clip = now ? findCoreTrack(now.project, t.track.id)?.track.audioClips[0] : undefined;
  return {
    success: true,
    action,
    message: changed ? `Offset "${t.track.name}" to ${offsetSamples} samples (playing at ${offsetSamples})` : `"${t.track.name}" was already at ${offsetSamples} samples`,
    changes: {
      track: t.track.name,
      offsetSamples,
      appliedSamples: offsetSamples,
      changed,
      ...(clip ? { clip: { id: clip.id, startFrames: clip.startFrames, offsetFrames: clip.offsetFrames, lengthFrames: clip.lengthFrames, rate: clip.rate } } : {}),
    },
    events: [makeDomainEvent('track:audio-clip-changed', { trackId: t.track.id, kind: 'offset' })],
  };
};

const trackAudioTrim: Handler = async (params) => {
  const action = 'track_audio_trim';
  const t = await ownedTarget(action, params.track);
  if (!t.ok) return t.fail;
  const startSample = Number(params.startSample);
  const durationSamples = Number(params.durationSamples);
  let res: { filePath: string; cuePoints: PluginCuePoints | null };
  try {
    res = await invokeHost<{ filePath: string; cuePoints: PluginCuePoints | null }>(t.owner, 'commitTrimWindow', [t.track.id, startSample, durationSamples], undefined);
  } catch (err: unknown) {
    return clipEditFailure(action, `Trim failed on "${t.track.name}"`, err, 'Only stems/loops/texture tracks carry a raw source; check startSample/durationSamples are valid integers inside the raw file.');
  }
  return {
    success: true,
    action,
    message: `Trimmed "${t.track.name}" to ${durationSamples} samples from ${startSample}`,
    changes: { track: t.track.name, filePath: res.filePath, cuePoints: res.cuePoints, startSample, durationSamples },
    events: [makeDomainEvent('track:audio-clip-changed', { trackId: t.track.id, kind: 'trim' })],
    nextSteps: [
      { description: 'Hear the trimmed clip in context', cli: 'sas run deck_play', mcp: { tool: 'deck_play', args: {} }, priority: 'primary' },
      {
        description: 'Re-align it if the cut moved the groove',
        cli: `sas run track_audio_offset -p track="${t.track.name}" -p offsetSamples=0`,
        mcp: { tool: 'track_audio_offset', args: { track: t.track.name, offsetSamples: 0 } },
        priority: 'secondary',
      },
    ],
  };
};

// ---------------------------------------------------------------------------------------------------------------
// fit_sample_to_scene / edit_sample: scratch copies (never the library, D-488/D-490)
// ---------------------------------------------------------------------------------------------------------------

const SCRATCH_NOTE = 'kept for add_sample_track for 30 min; on projects made with the new engine it is not added to the sample library';

const fitSampleToScene: Handler = async (params) => {
  const action = 'fit_sample_to_scene';
  const sampleName = str(params.sampleName);
  const sampleId = await sampleIdFor(str(params.sampleId), sampleName);
  if (!sampleId && !sampleName) return fail(action, 'fit_sample_to_scene requires either sampleId or sampleName', 'missing selector', 'Pass sampleId="smp-..." (exact) or sampleName="amen" (keyword match via search_samples).');
  const d = docOrFail(action);
  if ('fail' in d) return d.fail;
  const sc = await findSceneBySelector(String(params.sceneId ?? ''), action);
  if (!sc.ok) return sc.errorResult;
  const ctx = coreMusicalContextFor(sc.sceneId);
  if (!ctx) return fail(action, `Scene '${sc.sceneName}' is not in the open project`, 'scene_not_found', 'List the scenes (scene_get_all).');
  // S-871 P3a: a file imported into the project (import_samples) is fitted from its blob; the library is not asked.
  const projectImport = sampleId !== undefined && isCoreProjectSampleId(sampleId);
  let original: { id: string; filename: string } | null;
  try {
    if (projectImport) {
      const rec = await getCoreProjectSample(projectSamplesToolCall(), sampleId);
      original = rec ? { id: rec.id, filename: rec.filename } : null;
    } else {
      original = await librarySample(sampleId, sampleName);
    }
  } catch (err: unknown) {
    return fail(action, `The sample ${projectImport ? 'index of this project' : 'library'} could not be read: ${errText(err)}`, 'library_unreadable', 'Try again; if it persists, restart the app.', true);
  }
  if (!original) {
    if (projectImport) return fail(action, `Sample not found in this project: id='${sampleId}'`, 'sample_not_found', 'Run import_samples with the file again: it answers the id (a re-import is not copied twice).');
    return fail(action, sampleId ? `Sample not found: id='${sampleId}'` : `No sample matches name: '${sampleName ?? ''}'`, 'sample_not_found', 'Use search_samples to find a valid id.');
  }
  let fitted: PluginSampleInfo;
  try {
    fitted = await invokeHost<PluginSampleInfo>(LOOPS_PLUGIN_ID, 'fitSampleToScene', [original.id], sc.sceneId);
  } catch (err: unknown) {
    return panelFailure(action, `Fit failed for '${original.filename}'`, err, 'Read the message (no BPM on the sample, a scene of an unsupported length, ...); scene_set_bars normalises the scene.');
  }
  const scratch = isScratchSampleId(fitted.id);
  const info = scratch ? coreScratchSampleInfo(fitted.id) : null;
  const operation = info?.operation ?? (scratch ? 'fit' : 'passthrough');
  // S-871 P3a: an import left unfitted (its tempo not confirmed) says why, as the toast does.
  const unfittedNote = projectImport && !scratch ? takeCoreProjectFitNote(original.id) : null;
  return {
    success: true,
    action,
    message: `Fitted '${original.filename}' to ${ctx.bars} bars @ ${ctx.bpm} BPM (${operation})${scratch ? `: ${SCRATCH_NOTE}` : ''}${unfittedNote ? `: left unfitted: ${unfittedNote}` : ''}`,
    changes: {
      fittedSampleId: fitted.id,
      fittedSampleName: fitted.filename,
      originalSampleId: original.id,
      sceneId: sc.sceneId,
      sceneName: sc.displayName ?? sc.sceneName,
      sceneBars: ctx.bars,
      projectBpm: ctx.bpm,
      operation,
      inLibrary: !scratch && !projectImport,
      ...(projectImport ? { inProject: !scratch } : {}),
      ...(unfittedNote ? { warnings: [unfittedNote] } : {}),
    },
    nextSteps: [{ description: 'Put the fitted loop in the scene', cli: `sas run add_sample_track -p sampleId=${fitted.id}`, mcp: { tool: 'add_sample_track', args: { sampleId: fitted.id } }, priority: 'primary' }],
  };
};

async function md5Of(file: string): Promise<string> {
  return createHash('md5').update(await fsp.readFile(file)).digest('hex');
}

const editSample: Handler = async (params) => {
  const action = 'edit_sample';
  const sampleNameParam = str(params.sampleName);
  const sampleIdParam = await sampleIdFor(str(params.sampleId), sampleNameParam);
  const operations = params.operations;
  const newName = str(params.newName);
  if (!sampleIdParam && !sampleNameParam) return fail(action, 'edit_sample requires either sampleId or sampleName', 'missing_selector', 'Pass sampleId="<uuid>" or sampleName="<keyword>". Use search_samples to find ids.');
  if (!Array.isArray(operations) || operations.length === 0) return fail(action, 'edit_sample requires a non-empty operations array', 'missing_operations', 'Pass operations=[{tool:"normalize"}, ...]. See process_audio for supported tools.');
  const { getSampleLibraryService } = await import('../../services/sample-library-service');
  const lib = getSampleLibraryService();
  const imported = await getCoreProjectSample(projectSamplesToolCall(), sampleIdParam ?? '');
  const sample = imported ? { ...projectSampleInfo(imported), category: null } : sampleIdParam ? lib.getSampleById(sampleIdParam) : (lib.getFilteredSamples({ searchQuery: sampleNameParam } as never)[0] ?? null);
  if (!sample) return fail(action, `Sample not found: ${sampleIdParam ?? sampleNameParam ?? ''}`, 'sample_not_found', 'Use search_samples to find valid ids.');
  if (!sample.filePath || !fs.existsSync(sample.filePath)) return fail(action, `Sample ${sample.id} has no file on disk`, 'missing_file_path', 'The library entry is broken; pick another sample.');
  const { process_audio } = await import('../audio-bridge-tools');
  let processed: OperationResult;
  try {
    processed = await process_audio.handler({ inputPath: sample.filePath, operations });
  } catch (err: unknown) {
    return fail(action, `process_audio threw: ${errText(err)}`, 'process_audio_error', 'Check the operations (see process_audio).');
  }
  const out = processed.changes as { outputPath?: unknown; opsApplied?: unknown; workDir?: unknown } | undefined;
  const workDir = typeof out?.workDir === 'string' ? out.workDir : null;
  const dropWork = async (): Promise<void> => {
    if (workDir) await fsp.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  };
  if (!processed.success || typeof out?.outputPath !== 'string') {
    await dropWork();
    return { success: false, action, message: `edit_sample: ${processed.message ?? 'process_audio failed'}`, error: processed.error ?? 'process_audio_failed', ...(processed.suggestion ? { suggestion: processed.suggestion } : {}) };
  }
  const outputPath = out.outputPath;
  const opsApplied = Array.isArray(out.opsApplied) ? out.opsApplied.filter((x): x is string => typeof x === 'string') : [];
  const desiredName = newName ?? `${path.basename(sample.filePath, path.extname(sample.filePath))}-edit${path.extname(outputPath) || '.wav'}`;
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sas-core-edit-'));
  try {
    const stretched = opsApplied.some((o) => o.startsWith('time-stretch'));
    const scratch = await keepInScratch({ dir, made: new Map() }, outputPath, {
      filename: desiredName,
      filePath: outputPath,
      originalPath: sample.filePath,
      ...(sample.bpm !== null && !stretched ? { bpm: sample.bpm } : {}),
      ...(sample.category ? { category: sample.category } : {}),
      ...(sample.tags ? { tags: sample.tags } : {}),
      md5Hash: await md5Of(outputPath),
    });
    await keepCoreScratchSample(scratch, sample.id, dir);
    console.log(`[CoreClipEdit] edit_sample: ${sample.id} -> ${scratch.id} (${opsApplied.join(' -> ')}; scratch, no library row)`);
    return {
      success: true,
      action,
      message: `Edited sample ${sample.filename} → ${desiredName} (${opsApplied.join(' → ')}): ${SCRATCH_NOTE}`,
      changes: {
        originalSampleId: sample.id,
        newSampleId: scratch.id,
        newSampleName: desiredName,
        opsApplied,
        bpm: scratch.bpm,
        durationSeconds: scratch.durationSeconds,
        inLibrary: false,
      },
      nextSteps: [{ description: 'Put the edited sample in the scene', cli: `sas run add_sample_track -p sampleId=${scratch.id}`, mcp: { tool: 'add_sample_track', args: { sampleId: scratch.id } }, priority: 'primary' }],
    };
  } catch (err: unknown) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    return fail(action, `The edited copy could not be kept: ${errText(err)}`, 'scratch_failed', 'Try again; check the disk has room.');
  } finally {
    await dropWork();
  }
};

// ---------------------------------------------------------------------------------------------------------------
// sample_track_update / audio_track_delete: intents
// ---------------------------------------------------------------------------------------------------------------

function trackInDocument(action: string, raw: unknown): { ok: true; track: NonNullable<ReturnType<typeof findCoreTrack>> } | { ok: false; fail: OperationResult } {
  const d = docOrFail(action);
  if ('fail' in d) return { ok: false, fail: d.fail };
  const id = str(raw);
  if (!id) return { ok: false, fail: fail(action, "Requires 'trackId'", 'validation_failed', 'Pass trackId (sample_track_list / audio_track_list list them).') };
  const place = findCoreTrack(d.doc.project, id);
  if (!place) return { ok: false, fail: fail(action, `No track ${id}`, 'track_not_found', 'List the tracks (sample_track_list / audio_track_list).') };
  return { ok: true, track: place };
}

function written(action: string, r: Awaited<ReturnType<typeof submitCoreIntents>>): OperationResult | null {
  return r.ok ? null : coreFailureResult(action, r as CoreWriteFailure, 'track');
}

const sampleTrackUpdate: Handler = async (params) => {
  const action = 'sample_track_update';
  const t = trackInDocument(action, params.trackId);
  if (!t.ok) return t.fail;
  const { track, scene } = t.track;
  if (coreSampleRecord(track) === null) return fail(action, `No sample track ${track.id}`, 'track_not_found', 'sample_track_list lists the sample tracks; use dsl_track_rename / dsl_track_mute for other tracks.');
  const intents: CoreIntent[] = [];
  if (params.displayName !== undefined) {
    const name = str(params.displayName);
    if (!name) return fail(action, 'displayName must be a non-empty string', 'validation_failed', 'Pass the new name.');
    if (name !== track.name) intents.push({ command: 'track.rename', params: { trackId: track.id, name } });
  }
  if (params.color !== undefined) {
    if (typeof params.color !== 'string') return fail(action, 'color must be a string', 'validation_failed', 'Pass a colour such as "#ff8800".');
    const p = metaPatchIntent({ kind: 'track', id: track.id }, params.color === '' ? {} : { [META_REGISTRY.track.color]: params.color }, params.color === '' ? [META_REGISTRY.track.color] : []);
    if (!p.ok) return fail(action, `color: ${p.error}`, 'validation_failed', 'Pass a short colour string such as "#ff8800".');
    if (track.meta[META_REGISTRY.track.color] !== (params.color === '' ? undefined : params.color)) intents.push(p.intent);
  }
  for (const [key, command, field] of [['muted', 'mix.setMute', 'muted'], ['soloed', 'mix.setSolo', 'soloed']] as const) {
    const v = params[key];
    if (v === undefined) continue;
    if (typeof v !== 'boolean') return fail(action, `${key} must be true or false`, 'validation_failed', `Pass ${key}=true or ${key}=false.`);
    if (track[field] !== v) intents.push({ command, params: { strip: track.id, [field]: v } });
  }
  if (params.displayName === undefined && params.color === undefined && params.muted === undefined && params.soloed === undefined) {
    return fail(action, 'Nothing to update — pass displayName, color, muted, or soloed', 'validation_failed', 'Pass at least one field.');
  }
  if (intents.length > 0) {
    const refused = written(action, await submitCoreIntents(intents));
    if (refused) return refused;
  }
  const now = activeCoreDocument()?.doc;
  const after = now ? findCoreTrack(now.project, track.id) : null;
  const row = after ? sampleTrackRow(after.track, after.scene.id) : sampleTrackRow(track, scene.id);
  const color = after?.track.meta[META_REGISTRY.track.color];
  return {
    success: true,
    action,
    message: `Sample track ${track.id} updated`,
    changes: { track: { ...row, color: typeof color === 'string' ? color : null }, changed: intents.length > 0 },
    events: [makeDomainEvent('sample-track:updated', { trackId: track.id })],
  };
};

const audioTrackDelete: Handler = async (params) => {
  const action = 'audio_track_delete';
  const t = trackInDocument(action, str(params.trackId) ?? params.engineTrackId);
  if (!t.ok) return t.fail;
  const { track, scene } = t.track;
  if (!isCoreAudioTrack(track) || coreSampleRecord(track) !== null) {
    return fail(action, `'${track.name}' is not an audio track`, 'not_an_audio_track', coreSampleRecord(track) !== null ? 'Use sample_track_delete for a sample track.' : 'Use dsl_track_delete for a MIDI track.');
  }
  const refused = written(action, await submitCoreIntents([{ command: 'track.remove', params: { trackId: track.id } }]));
  if (refused) return refused;
  return {
    success: true,
    action,
    message: `Audio track ${track.id} deleted`,
    changes: { trackId: track.id, trackName: track.name },
    events: [makeDomainEvent('track:deleted', { trackId: track.id, sceneId: scene.id })],
  };
};

/** Spread into CORE_TOOL_HANDLERS. */
export const CORE_CLIP_EDIT_TOOL_HANDLERS: Readonly<Record<string, Handler>> = {
  track_audio_cues: trackAudioCues,
  track_audio_offset: trackAudioOffset,
  track_audio_trim: trackAudioTrim,
  fit_sample_to_scene: fitSampleToScene,
  edit_sample: editSample,
  sample_track_update: sampleTrackUpdate,
  audio_track_delete: audioTrackDelete,
};
