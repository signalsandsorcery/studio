/**
 * S-577 (Steve, D-475: "The end goal is EVERY UI feature should be able to be controlled via an API ... if you find
 * something you want to test and isn't exposed via an API please add it on demand"): the loops panel and the audio
 * panels on a project of the engine core, through the HTTP/MCP/CLI tools, each through the SAME path its button takes:
 *   - `add_sample_track`: the loops panel's add (its fitSampleToScene, then its createSampleTrack) on the active scene;
 *   - `sample_preview` / `sample_preview_stop`: the core's preview player, as a panel's preview button
 *     (core-sample-tracks.ts startCorePreview / stopCorePreview);
 *   - `sample_track_list` / `audio_track_list`: the document's sample and audio tracks;
 *   - `sample_track_delete`: the OWNING panel's deleteSampleTrack;
 *   - `track_place_audio_clip` (new, core only): the owning panel's writeAudioClip (the stems, recorder and voice
 *     panels' "place this audio on the track");
 *   - `import_samples` (S-871 P3a): the files INTO THE PROJECT through the core's audio.import (core-project-samples.ts,
 *     the loops panel's "Add from disk" path); `add_sample_track sampleId=core-sample:...` places one;
 *   - `remove_project_sample` (D-688, new, core only): an explicit remove from the project's samples, refused while used.
 * The legacy tools are unchanged; these run only on a core project (the registry's core route). No handler here
 * reads or writes a project row of the music DB or calls the legacy engine (D-452); the sample library is read (and
 * a fit adds its scene-length copy there, as on the legacy engine).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { PluginError, type PluginSampleInfo, type PluginTrackHandle } from '../../../shared/types/plugin-sdk.types';
import { DATABASE_FILE_REFUSED, DATABASE_FILE_REFUSED_FIX } from '../../services/database-file-refused';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import { dbToSlider } from '../../../shared/utils/volume-conversion';
import { mkRemediation } from '../../services/next-steps-engine';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { coreScenes, findCoreTrack, type CoreDocument, type CoreScene, type CoreTrack } from '../../services/core-document';
import { coreTrackOwner } from '../../services/core-host-methods';
import { coreSampleRecord, coreScratchSampleInfo, isCoreAudioTrack, startCorePreview, stopCorePreview, takeCoreProjectFitNote } from '../../services/core-sample-tracks';
import { isScratchSampleId } from '../../services/sample-fit-scratch';
import { audioFilesIn, importIntoCoreProject, IMPORT_FILES_MAX, isCoreProjectSampleId, projectSamplesToolCall, removeFromCoreProject } from '../../services/core-project-samples';
import { findSampleBySelector, findSceneBySelector, findTrackBySelector } from '../lib/prerequisites';

type Handler = (params: Record<string, unknown>) => Promise<OperationResult>;

/** The loops panel (bus-tools.ts PANEL_PLUGIN_IDS.loops): its add-loop path is the tool's. */
export const LOOPS_PLUGIN_ID = '@signalsandsorcery/loops';

export function fail(action: string, message: string, error: string, fix: string, retryable = false): OperationResult {
  return { success: false, action, message, error, remediation: mkRemediation('validation_failed', { reason: message, fix, retryable }) };
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

export function docOrFail(action: string): { doc: CoreDocument } | { fail: OperationResult } {
  const a = activeCoreDocument();
  if (!a) return { fail: { success: false, action, message: 'The project document is not loaded yet.', error: 'not_loaded', remediation: mkRemediation('engine_unreachable', { retryable: true }) } };
  return { doc: a.doc };
}

/** The active loop-a scene (the panels' active scene), else the first one. */
function activeScene(doc: CoreDocument): CoreScene | null {
  const active = doc.session.decks['loop-a'].activeSceneId;
  const all = coreScenes(doc.project);
  return all.find((s) => s.scene.id === active)?.scene ?? all[0]?.scene ?? null;
}

/** core-api-gap-handlers.ts `invokeHost`: `sceneId` is the PANEL'S ACTIVE SCENE (undefined: left as it is). */
export async function invokeHost<T>(pluginId: string, method: string, args: unknown[], sceneId: string | undefined): Promise<T> {
  const { invokePluginHostMethod } = await import('../../ipc-plugin-host');
  return (await invokePluginHostMethod(pluginId, method, args, sceneId)) as T;
}

export function panelFailure(action: string, what: string, err: unknown, fix: string): OperationResult {
  const msg = errText(err);
  const inactive = msg.includes('No active PluginHost');
  const reason = err instanceof PluginError && typeof err.details?.reason === 'string' ? err.details.reason : undefined;
  return fail(action, inactive ? `${what}: the panel is not enabled (turn it on in Settings > Plugins)` : `${what}: ${msg}`, reason ?? (inactive ? 'panel_inactive' : 'panel_refused'), fix, err instanceof PluginError && err.details?.retryable === true);
}

export function clipsOf(t: CoreTrack): Array<{ id: string; source: string; startFrames: number; lengthFrames: number; rate: number }> {
  return t.audioClips.map((c) => ({ id: c.id, source: c.source, startFrames: c.startFrames, lengthFrames: c.lengthFrames, rate: c.rate }));
}

/** A library sample by exact id, else the first whose name matches (the legacy add_sample_track's rule). */
export async function librarySample(sampleId: string | undefined, sampleName: string | undefined): Promise<{ id: string; filename: string } | null> {
  const { getSampleLibraryService } = await import('../../services/sample-library-service');
  const lib = getSampleLibraryService();
  if (sampleId) {
    const s = lib.getSampleById(sampleId);
    return s ? { id: s.id, filename: s.filename } : null;
  }
  const matches = lib.getFilteredSamples({ searchQuery: sampleName } as never);
  const first = matches[0];
  return first ? { id: first.id, filename: first.filename } : null;
}

// ---------------------------------------------------------------------------------------------------------------
// add_sample_track: the loops panel's add
// ---------------------------------------------------------------------------------------------------------------

const addSampleTrack: Handler = async (params) => {
  const action = 'add_sample_track';
  const sampleId = str(params.sampleId);
  const sampleName = str(params.sampleName);
  if (!sampleId && !sampleName) return fail(action, 'add_sample_track requires either sampleId or sampleName', 'missing selector', 'Pass sampleId="..." (exact) or sampleName="amen" (search_samples lists them).');
  const d = docOrFail(action);
  if ('fail' in d) return d.fail;
  const scene = activeScene(d.doc);
  if (!scene) return fail(action, 'The project has no scene', 'no_scene', 'Create a scene first (scene_create).');
  // S-637: a fit_sample_to_scene / edit_sample result on core is a scratch sample (never a library row): placed as it
  // is, without a second fit.
  if (sampleId && isScratchSampleId(sampleId)) return addScratchSample(action, scene, sampleId);
  // S-871 P3a: a file imported into the project (import_samples): fitted to the scene as a library sample is, then
  // placed; never a library read.
  if (sampleId && isCoreProjectSampleId(sampleId)) return addProjectSample(action, scene, sampleId);
  let sample: { id: string; filename: string } | null;
  try {
    sample = await librarySample(sampleId, sampleName);
  } catch (err: unknown) {
    return fail(action, `The sample library could not be read: ${errText(err)}`, 'library_unreadable', 'Try again; if it persists, restart the app.', true);
  }
  if (!sample) return fail(action, sampleId ? `Sample not found: id='${sampleId}'` : `No sample matches name: '${sampleName ?? ''}'`, 'sample_not_found', 'Use search_samples to find a valid id, or import_samples to add the file first.');
  // The panel's add: fit to the scene first (a library copy), then the track. A failed fit places the sample as it
  // is (the panel's other adds do the same), and says so.
  let placed: PluginSampleInfo | null = null;
  let fitWarning: string | null = null;
  try {
    placed = await invokeHost<PluginSampleInfo>(LOOPS_PLUGIN_ID, 'fitSampleToScene', [sample.id], scene.id);
  } catch (err: unknown) {
    fitWarning = `the fit to the scene failed (${errText(err)}); the sample was placed as it is`;
  }
  const placeId = placed?.id ?? sample.id;
  let handle: PluginTrackHandle;
  try {
    handle = await invokeHost<PluginTrackHandle>(LOOPS_PLUGIN_ID, 'createSampleTrack', [placeId], scene.id);
  } catch (err: unknown) {
    return panelFailure(action, 'The loops panel could not add the sample', err, 'Read the message (a full panel, a missing file, the scene\'s meter, ...).');
  }
  const now = activeCoreDocument()?.doc;
  const t = now ? findCoreTrack(now.project, handle.id)?.track : undefined;
  return {
    success: true,
    action,
    message: `Added sample track '${handle.name}' to '${scene.name}'${fitWarning ? ` (${fitWarning})` : placed && placed.id !== sample.id ? ' (fitted to the scene)' : ''}`,
    changes: {
      trackId: handle.id,
      trackName: handle.name,
      sceneId: scene.id,
      sampleId: placeId,
      originalSampleId: sample.id,
      sampleName: sample.filename,
      operation: fitWarning ? 'unfitted' : placed && placed.id !== sample.id ? 'fit' : 'as-is',
      clips: t ? clipsOf(t) : [],
      warnings: fitWarning ? [fitWarning] : [],
    },
    events: [makeDomainEvent('sample-track:created', { trackId: handle.id, sampleId: placeId })],
  };
};

/** S-637: place a scratch sample (a fit or an edit kept for this add) as the loops panel's track. */
async function addScratchSample(action: string, scene: CoreScene, sampleId: string): Promise<OperationResult> {
  const info = coreScratchSampleInfo(sampleId);
  if (!info) return fail(action, `The scratch sample ${sampleId} is gone (placed already, or older than 30 min)`, 'sample_not_found', 'Run fit_sample_to_scene (or edit_sample) again, then add the new id.');
  let handle: PluginTrackHandle;
  try {
    handle = await invokeHost<PluginTrackHandle>(LOOPS_PLUGIN_ID, 'createSampleTrack', [sampleId], scene.id);
  } catch (err: unknown) {
    return panelFailure(action, 'The loops panel could not add the sample', err, 'Read the message (a full panel, a missing file, the scene\'s meter, ...).');
  }
  const now = activeCoreDocument()?.doc;
  const t = now ? findCoreTrack(now.project, handle.id)?.track : undefined;
  const fitted = info.bars !== undefined;
  return {
    success: true,
    action,
    message: `Added sample track '${handle.name}' to '${scene.name}' (${fitted ? 'fitted to the scene' : 'the edited copy'})`,
    changes: {
      trackId: handle.id,
      trackName: handle.name,
      sceneId: scene.id,
      sampleId,
      originalSampleId: info.sourceId,
      sampleName: info.filename,
      operation: fitted ? 'fit' : 'edit',
      clips: t ? clipsOf(t) : [],
      warnings: [],
    },
    events: [makeDomainEvent('sample-track:created', { trackId: handle.id, sampleId })],
  };
}

/**
 * S-871 P3a: the loops panel's add of a project import: the panel's fit to the scene first (fitSampleToScene: the
 * legacy bar fit of its blob, a scratch copy), then the track. A fit that leaves it unfitted (its tempo not confirmed),
 * or fails, places the import as it is and says why.
 */
async function addProjectSample(action: string, scene: CoreScene, sampleId: string): Promise<OperationResult> {
  let placed: PluginSampleInfo | null = null;
  let warning: string | null = null;
  try {
    placed = await invokeHost<PluginSampleInfo>(LOOPS_PLUGIN_ID, 'fitSampleToScene', [sampleId], scene.id);
  } catch (err: unknown) {
    if (err instanceof PluginError && err.code === 'FILE_NOT_FOUND' && /not found in this project/.test(err.message)) {
      return fail(action, errText(err), 'sample_not_found', 'Run import_samples with the file again: it answers the id (a re-import is not copied twice).');
    }
    warning = `placed unfitted: the fit to the scene failed (${errText(err)})`;
  }
  const fitted = placed !== null && isScratchSampleId(placed.id);
  const fitInfo = fitted && placed ? coreScratchSampleInfo(placed.id) : null;
  if (!fitted && !warning) {
    const note = takeCoreProjectFitNote(sampleId);
    if (note) warning = `placed unfitted: ${note}`;
  }
  const placeId = fitted && placed ? placed.id : sampleId;
  let handle: PluginTrackHandle;
  try {
    handle = await invokeHost<PluginTrackHandle>(LOOPS_PLUGIN_ID, 'createSampleTrack', [placeId], scene.id);
  } catch (err: unknown) {
    const notFound = err instanceof PluginError && err.code === 'FILE_NOT_FOUND';
    if (notFound) return fail(action, errText(err), 'sample_not_found', 'Run import_samples with the file again: it answers the id (a re-import is not copied twice).');
    return panelFailure(action, 'The loops panel could not add the sample', err, "Read the message (a full panel, the scene's meter, ...).");
  }
  const now = activeCoreDocument()?.doc;
  const t = now ? findCoreTrack(now.project, handle.id)?.track : undefined;
  const operation = fitted ? 'fit' : warning ? 'unfitted' : 'as-is';
  const note = fitted ? `fitted to the scene${fitInfo?.operation ? `: ${fitInfo.operation}` : ''}` : warning ?? 'already the scene\'s length and tempo';
  return {
    success: true,
    action,
    message: `Added sample track '${handle.name}' to '${scene.name}' (${note})`,
    changes: {
      trackId: handle.id,
      trackName: handle.name,
      sceneId: scene.id,
      sampleId: placeId,
      originalSampleId: sampleId,
      sampleName: handle.name,
      operation,
      ...(fitInfo?.bars !== undefined ? { fit: { bars: fitInfo.bars, bpm: fitInfo.bpm, ...(fitInfo.operation ? { operation: fitInfo.operation } : {}) } } : {}),
      clips: t ? clipsOf(t) : [],
      warnings: warning ? [warning] : [],
    },
    events: [makeDomainEvent('sample-track:created', { trackId: handle.id, sampleId: placeId })],
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The preview player
// ---------------------------------------------------------------------------------------------------------------

const samplePreview: Handler = async (params) => {
  const action = 'sample_preview';
  const selector = str(params.sample) ?? '';
  const rawPath = str(params.path) ?? '';
  if ((selector === '') === (rawPath === '')) {
    return fail(action, 'Pass exactly one of sample= (library selector) or path= (explicit file)', 'need sample XOR path', 'e.g. sample="lo-fi kick", or path=/abs/file.wav for a file outside the library.');
  }
  let filePath: string;
  let filename: string;
  if (selector) {
    const gate = await findSampleBySelector(selector, action);
    if (!gate.ok) return gate.errorResult;
    const { getSampleLibraryService } = await import('../../services/sample-library-service');
    const rec = getSampleLibraryService().getSampleById(gate.sampleId);
    if (!rec?.filePath) return fail(action, 'Sample file path missing', 'no file path', 'Re-index the library (library_sync) and retry.');
    filePath = rec.filePath;
    filename = gate.sampleFilename;
  } else {
    filePath = rawPath.startsWith('~/') || rawPath === '~' ? path.join(os.homedir(), rawPath.slice(1)) : rawPath;
    filename = path.basename(filePath);
  }
  if (!fs.existsSync(filePath)) return fail(action, `File not found: ${filePath}`, 'file not found', 'Check the path (or use a sample= library selector).');
  try {
    const r = await startCorePreview(filePath);
    return { success: true, action, message: `Previewing ${filename}${r.quantized ? ' (starts on the next bar of loop-a)' : ''}`, changes: { filename, path: filePath, quantized: r.quantized } };
  } catch (err: unknown) {
    const reason = err instanceof PluginError && typeof err.details?.reason === 'string' ? err.details.reason : 'preview_failed';
    const fix =
      reason === 'FILE_TOO_LONG_FOR_PREVIEW'
        ? 'Preview a shorter sample, or add this one to the scene to hear it there.'
        : reason === DATABASE_FILE_REFUSED
          ? DATABASE_FILE_REFUSED_FIX
          : 'Try again; check the audio device.';
    return fail(action, errText(err), reason, fix, err instanceof PluginError && err.details?.retryable === true);
  }
};

const samplePreviewStop: Handler = async () => {
  await stopCorePreview();
  return { success: true, action: 'sample_preview_stop', message: 'Preview stopped', changes: {} };
};

// ---------------------------------------------------------------------------------------------------------------
// The document's sample and audio tracks
// ---------------------------------------------------------------------------------------------------------------

export function sampleTrackRow(t: CoreTrack, sceneId: string): Record<string, unknown> {
  const rec = coreSampleRecord(t);
  return {
    id: t.id,
    displayName: t.name,
    sceneId,
    sampleId: rec?.sampleId ?? null,
    filename: rec?.filename ?? null,
    pluginId: coreTrackOwner(t),
    volume: dbToSlider(t.levelDb),
    pan: t.pan,
    muted: t.muted,
    soloed: t.soloed,
    clips: clipsOf(t),
  };
}

const sampleTrackList: Handler = async (params) => {
  const action = 'sample_track_list';
  const d = docOrFail(action);
  if ('fail' in d) return d.fail;
  let scene = activeScene(d.doc);
  const asked = str(params.sceneId);
  if (asked) {
    const s = await findSceneBySelector(asked, action);
    if (!s.ok) return s.errorResult;
    scene = coreScenes(d.doc.project).find((p) => p.scene.id === s.sceneId)?.scene ?? null;
  }
  if (!scene) return fail(action, 'The project has no scene', 'no_scene', 'Create a scene first (scene_create).');
  const tracks = scene.tracks.filter((t) => coreSampleRecord(t) !== null).map((t) => sampleTrackRow(t, scene?.id ?? ''));
  return { success: true, action, message: `${tracks.length} sample track(s) in '${scene.name}'`, changes: { sceneId: scene.id, tracks } };
};

const audioTrackList: Handler = async () => {
  const action = 'audio_track_list';
  const d = docOrFail(action);
  if ('fail' in d) return d.fail;
  const audioTracks: Array<Record<string, unknown>> = [];
  for (const { scene } of coreScenes(d.doc.project)) {
    for (const t of scene.tracks) {
      if (!isCoreAudioTrack(t) || coreSampleRecord(t) !== null) continue;
      audioTracks.push({ id: t.id, displayName: t.name, sceneId: scene.id, pluginId: coreTrackOwner(t), clips: clipsOf(t) });
    }
  }
  return { success: true, action, message: `${audioTracks.length} audio track(s)`, changes: { audioTracks } };
};

/** A track by id, else by selector; with its owner. */
export async function ownedTarget(action: string, raw: unknown): Promise<{ ok: true; doc: CoreDocument; track: CoreTrack; owner: string } | { ok: false; fail: OperationResult }> {
  const d = docOrFail(action);
  if ('fail' in d) return { ok: false, fail: d.fail };
  const sel = str(raw);
  if (!sel) return { ok: false, fail: fail(action, "Requires 'trackId'", 'validation_failed', 'Pass trackId (sample_track_list / dsl_list_tracks list them).') };
  let place = findCoreTrack(d.doc.project, sel);
  if (!place) {
    const r = await findTrackBySelector(sel, action);
    if (!r.ok) return { ok: false, fail: r.errorResult };
    place = findCoreTrack(d.doc.project, r.trackId);
  }
  if (!place) return { ok: false, fail: fail(action, `No track ${sel}`, 'track_not_found', 'List the tracks (dsl_list_tracks).') };
  const owner = coreTrackOwner(place.track);
  if (!owner) return { ok: false, fail: fail(action, `'${place.track.name}' belongs to no panel, so no panel can change its audio`, 'no_owning_panel', 'Use a track a panel made (panel_create_track, add_sample_track).') };
  return { ok: true, doc: d.doc, track: place.track, owner };
}

const sampleTrackDelete: Handler = async (params) => {
  const action = 'sample_track_delete';
  const t = await ownedTarget(action, params.trackId);
  if (!t.ok) return t.fail;
  if (coreSampleRecord(t.track) === null) return fail(action, `'${t.track.name}' is not a sample track`, 'not_a_sample_track', 'Use dsl_track_delete for other tracks.');
  try {
    await invokeHost<void>(t.owner, 'deleteSampleTrack', [t.track.id], undefined);
  } catch (err: unknown) {
    return panelFailure(action, 'The panel could not delete the sample track', err, 'Read the message; user_undo brings a deleted track back.');
  }
  return { success: true, action, message: `Deleted sample track '${t.track.name}'`, changes: { trackId: t.track.id }, events: [makeDomainEvent('sample-track:deleted', { trackId: t.track.id })] };
};

// ---------------------------------------------------------------------------------------------------------------
// track_place_audio_clip: the owning panel's writeAudioClip
// ---------------------------------------------------------------------------------------------------------------

const trackPlaceAudioClip: Handler = async (params) => {
  const action = 'track_place_audio_clip';
  const t = await ownedTarget(action, params.trackId);
  if (!t.ok) return t.fail;
  const raw = str(params.filePath);
  if (!raw) return fail(action, "Requires 'filePath'", 'validation_failed', 'Pass filePath: an audio file (wav, aiff, flac, mp3, ogg).');
  const filePath = raw.startsWith('~/') || raw === '~' ? path.join(os.homedir(), raw.slice(1)) : raw;
  let position: number | undefined;
  if (params.position !== undefined && params.position !== null) {
    if (typeof params.position !== 'number' || !Number.isFinite(params.position) || params.position < 0) return fail(action, 'position must be a number of seconds >= 0', 'bad_position', 'Omit position for the scene\'s start.');
    position = params.position;
  }
  try {
    await invokeHost<void>(t.owner, 'writeAudioClip', position === undefined ? [t.track.id, filePath] : [t.track.id, filePath, position], undefined);
  } catch (err: unknown) {
    return panelFailure(action, 'The panel could not place the audio', err, 'Read the message (a missing file, an unsupported format, ...).');
  }
  const now = activeCoreDocument()?.doc;
  const after = now ? findCoreTrack(now.project, t.track.id)?.track : undefined;
  return {
    success: true,
    action,
    message: `Placed ${path.basename(filePath)} on '${t.track.name}'${position ? ` at ${position} s` : ''}`,
    changes: { trackId: t.track.id, filePath, position: position ?? 0, clips: after ? clipsOf(after) : [] },
  };
};

// ---------------------------------------------------------------------------------------------------------------
// import_samples on core: into the PROJECT (S-871 P3a, D-488: "imported/fitted files go straight into the new-engine
// project"), through the core's audio.import; never the v1 library (D-452)
// ---------------------------------------------------------------------------------------------------------------

const importSamples: Handler = async (params) => {
  const action = 'import_samples';
  const paths = Array.isArray(params.paths) ? params.paths.filter((p): p is string => typeof p === 'string' && p.trim() !== '').map((p) => p.trim()) : [];
  if (paths.length === 0) return fail(action, 'import_samples requires at least one path', 'paths is empty', 'Pass paths=["/path/to/file.wav"] or ["/path/to/directory/"].');
  const d = docOrFail(action);
  if ('fail' in d) return d.fail;
  const files: string[] = [];
  const failed: Array<{ file: string; error: string }> = [];
  for (const raw of paths) {
    const p = raw.startsWith('~/') || raw === '~' ? path.join(os.homedir(), raw.slice(1)) : raw;
    let st: fs.Stats;
    try {
      st = fs.statSync(p);
    } catch (err: unknown) {
      return fail(action, `Path not found: ${raw}`, `Path not found: ${raw} (${errText(err)})`, 'Check the path exists and is readable. Use an absolute path.');
    }
    if (st.isDirectory()) {
      const room = IMPORT_FILES_MAX - files.length;
      const found = room > 0 ? await audioFilesIn(p, room) : { files: [], more: true };
      files.push(...found.files);
      if (found.more) failed.push({ file: raw, error: `more than ${IMPORT_FILES_MAX} audio files in one import: the rest of this folder was not imported (import it in parts)` });
    } else if (files.length < IMPORT_FILES_MAX) {
      files.push(p);
    } else {
      failed.push({ file: raw, error: `more than ${IMPORT_FILES_MAX} audio files in one import (import in parts)` });
    }
  }
  let r: Awaited<ReturnType<typeof importIntoCoreProject>>;
  try {
    r = await importIntoCoreProject(projectSamplesToolCall(), action, files);
  } catch (err: unknown) {
    const reason = err instanceof PluginError && typeof err.details?.reason === 'string' ? err.details.reason : 'import_failed';
    return fail(action, `Nothing was imported: ${errText(err)}`, reason, 'Read the message (a read-only project, a full project index, the project closing, ...).', err instanceof PluginError && err.details?.retryable === true);
  }
  for (const f of r.failed) failed.push({ file: f.file, error: f.error });
  const ids = r.samples.map((s) => s.id);
  const dup = r.samples.filter((s) => s.duplicate).length;
  if (r.imported === 0 && failed.length > 0) {
    return { success: false, action, message: `Nothing was imported (${failed.length} failed)`, error: 'import_failed', changes: { imported: 0, skipped: 0, failed, sampleIds: [], destination: 'project' }, remediation: mkRemediation('validation_failed', { reason: failed.map((f) => `${f.file}: ${f.error}`).join('; '), fix: 'Check each failed file (only wav/aiff/flac/mp3/ogg on this machine\'s disk).', retryable: false }) };
  }
  return {
    success: true,
    action,
    message: `Imported ${r.imported} sample${r.imported === 1 ? '' : 's'} into this project${dup > 0 ? ` (${dup} already there)` : ''}${failed.length > 0 ? `, ${failed.length} failed` : ''}`,
    changes: {
      imported: r.imported,
      skipped: 0,
      duplicates: dup,
      failed,
      sampleIds: ids,
      destination: 'project',
      samples: r.records.map((s) => ({ id: s.id, filename: s.filename, durationSeconds: s.rate > 0 ? s.frames / s.rate : null, rate: s.rate, channels: s.channels })),
    },
    events: ids.length > 0 ? [makeDomainEvent('sample:imported', { sampleIds: ids })] : undefined,
    suggestion: ids.length > 0 ? 'Place one with add_sample_track sampleId=<id> (it is fitted to the scene first).' : failed.length > 0 ? 'Some files failed to import. Check the failed[] list for details.' : undefined,
  };
};

// ---------------------------------------------------------------------------------------------------------------
// import_samples_by_criteria on core (J6, S-871): the legacy scan and filter (the bundled audio tool's tempo and key,
// machine-level, nothing of the project), then the matches INTO THE PROJECT through the P3a audio.import path
// (importIntoCoreProject); never the v1 library or the music DB (D-488, D-452)
// ---------------------------------------------------------------------------------------------------------------

const importSamplesByCriteria: Handler = async (params) => {
  const action = 'import_samples_by_criteria';
  const d = docOrFail(action);
  if ('fail' in d) return d.fail;
  const { prepareCriteriaImport, analyseForCriteria, walkAudioFiles } = await import('../sample-scan-tools');
  const prepared = await prepareCriteriaImport(action, params, 'project');
  if (!prepared.ok) return prepared.result;
  const { resolved, criteria, extensions, maxFiles, needKey, dependsOn } = prepared.plan;
  // The project is captured now: an import that outlives a switch is refused by the hosting write (assertSameProject).
  const call = projectSamplesToolCall();
  const [{ startAsyncJob }, { emitWorkflowProgress }, { randomUUID }] = await Promise.all([
    import('../../services/async-job-helper'),
    import('../../services/workflow-progress-bus'),
    import('crypto'),
  ]);
  return startAsyncJob(
    {
      toolName: action,
      metadata: { projectId: call.projectRef, resolvedPath: resolved, criteria, maxFiles },
      etaSeconds: { min: 5, max: 300 },
      blockingDownstream: [],
      resultLabel: 'sample import',
      dependsOn,
    },
    async (reportProgress) => {
      reportProgress(5, `Walking ${resolved}…`);
      const { files: audioFiles, truncated } = await walkAudioFiles(resolved, extensions, maxFiles);
      const empty = { resolvedPath: resolved, scanned: audioFiles.length, matched: 0, imported: 0, skipped: 0, duplicates: 0, failed: [] as Array<{ file: string; error: string }>, sampleIds: [] as string[], truncated, destination: 'project' };
      if (audioFiles.length === 0) {
        return { ok: true as const, data: { success: true, action, message: `No audio files found under ${resolved}`, changes: empty } };
      }
      const workflowId = `${action}:${randomUUID()}`;
      const items: Array<{ name: string; status: 'planned' | 'running' | 'completed' | 'failed'; error?: string }> = audioFiles.map((p) => ({ name: path.basename(p), status: 'planned' }));
      emitWorkflowProgress({ workflowId, label: `Scanning ${audioFiles.length} file${audioFiles.length === 1 ? '' : 's'} for this project`, items });
      const failed: Array<{ file: string; error: string }> = [];
      const matches: string[] = [];
      const matchIndex = new Map<string, number>();
      for (let i = 0; i < audioFiles.length; i++) {
        const filePath = audioFiles[i];
        items[i] = { ...items[i], status: 'running' };
        emitWorkflowProgress({ workflowId, items });
        reportProgress(Math.round(10 + ((i + 1) / audioFiles.length) * 75), `Analysing ${i + 1}/${audioFiles.length}: ${path.basename(filePath)}`);
        const a = await analyseForCriteria(filePath, criteria, needKey);
        if (!a.ok) {
          failed.push({ file: filePath, error: a.error });
          items[i] = { name: `${path.basename(filePath)} — ${a.error}`, status: 'failed', error: a.error };
        } else if (!a.match) {
          items[i] = { name: `${path.basename(filePath)} — ${a.file.bpm?.toFixed(1)} bpm (skipped)`, status: 'completed' };
        } else if (matches.length >= IMPORT_FILES_MAX) {
          const error = `more than ${IMPORT_FILES_MAX} matches in one import: not imported (narrow the filters or rootPath, or import in parts)`;
          failed.push({ file: filePath, error });
          items[i] = { name: `${path.basename(filePath)} — ${error}`, status: 'failed', error };
        } else {
          matchIndex.set(filePath, i);
          matches.push(filePath);
        }
        emitWorkflowProgress({ workflowId, items });
      }
      const matched = matches.length + failed.filter((f) => f.error.startsWith(`more than ${IMPORT_FILES_MAX}`)).length;
      if (matches.length === 0) {
        return { ok: true as const, data: { success: true, action, message: `Scanned ${audioFiles.length}, matched ${matched}, imported 0${failed.length > 0 ? `, ${failed.length} failed` : ''}`, changes: { ...empty, matched, failed } } };
      }
      reportProgress(90, `Importing ${matches.length} match${matches.length === 1 ? '' : 'es'} into the project…`);
      let r: Awaited<ReturnType<typeof importIntoCoreProject>>;
      try {
        r = await importIntoCoreProject(call, action, matches);
      } catch (err: unknown) {
        const reason = err instanceof PluginError && typeof err.details?.reason === 'string' ? err.details.reason : 'import_failed';
        return { ok: false as const, error: `Nothing was imported: ${errText(err)}`, remediation: mkRemediation('validation_failed', { reason: `${reason}: ${errText(err)}`, fix: 'Read the message (a read-only project, a full project index, the project closing, ...).', retryable: err instanceof PluginError && err.details?.retryable === true }) };
      }
      for (const f of r.failed) {
        failed.push({ file: f.file, error: f.error });
        const i = matchIndex.get(f.file);
        if (i !== undefined) items[i] = { name: `${path.basename(f.file)} — ${f.error}`, status: 'failed', error: f.error };
      }
      for (const smp of r.samples) {
        const i = matchIndex.get(smp.sourcePath);
        if (i !== undefined) items[i] = { name: `${path.basename(smp.sourcePath)} — ${smp.duplicate ? 'already in this project' : 'imported into this project'}`, status: 'completed' };
      }
      emitWorkflowProgress({ workflowId, items });
      const ids = r.samples.map((smp) => smp.id);
      const dup = r.samples.filter((smp) => smp.duplicate).length;
      const fresh = r.imported - dup;
      return {
        ok: true as const,
        data: {
          success: true,
          action,
          message: `Scanned ${audioFiles.length}, matched ${matched}, imported ${fresh} into this project${dup > 0 ? `, ${dup} already there` : ''}${failed.length > 0 ? `, ${failed.length} failed` : ''}${truncated ? ` (stopped at maxFiles=${maxFiles})` : ''}`,
          changes: {
            ...empty,
            matched,
            imported: fresh,
            skipped: dup,
            duplicates: dup,
            failed,
            sampleIds: ids,
            samples: r.records.map((smp) => ({ id: smp.id, filename: smp.filename, durationSeconds: smp.rate > 0 ? smp.frames / smp.rate : null, rate: smp.rate, channels: smp.channels, bpm: smp.bpm ?? null })),
          },
          events: ids.length > 0 ? [makeDomainEvent('sample:imported', { sampleIds: ids })] : [],
          ...(ids.length > 0 ? { suggestion: 'Place one with add_sample_track sampleId=<id> (it is fitted to the scene first).' } : {}),
        },
      };
    }
  );
};

// ---------------------------------------------------------------------------------------------------------------
// remove_project_sample on core (D-688, Steve: "A 'remove sample' command (Recommended)"): an explicit remove from
// the project's index, refused while a track or clip uses it; the blob is left to the core's GC
// ---------------------------------------------------------------------------------------------------------------

const removeProjectSample: Handler = async (params) => {
  const action = 'remove_project_sample';
  const sampleId = str(params.sampleId);
  if (!sampleId) return fail(action, 'remove_project_sample requires sampleId', 'missing sampleId', 'Pass sampleId="core-sample:<sha256>" (import_samples answers the ids).');
  const d = docOrFail(action);
  if ('fail' in d) return d.fail;
  let rec: Awaited<ReturnType<typeof removeFromCoreProject>>;
  try {
    rec = await removeFromCoreProject(projectSamplesToolCall(), action, sampleId);
  } catch (err: unknown) {
    const reason = err instanceof PluginError && typeof err.details?.reason === 'string' ? err.details.reason : 'remove_failed';
    const retryable = err instanceof PluginError && err.details?.retryable === true;
    if (reason === 'SAMPLE_IN_USE') {
      const uses = err instanceof PluginError && Array.isArray(err.details?.uses) ? err.details.uses : [];
      return { success: false, action, message: errText(err), error: 'sample_in_use', changes: { sampleId, uses }, remediation: mkRemediation('validation_failed', { reason: errText(err), fix: 'Delete the tracks that use it first (sample_track_delete trackId=<trackId>), then remove it.', retryable: false }) };
    }
    if (reason === 'SAMPLE_NOT_IN_PROJECT' || reason === 'NOT_A_PROJECT_SAMPLE') return fail(action, errText(err), 'sample_not_found', 'Use the id import_samples answered (core-sample:<sha256>).');
    return fail(action, `Nothing was removed: ${errText(err)}`, reason, 'Read the message (a read-only project, the project closing, ...).', retryable);
  }
  return {
    success: true,
    action,
    message: `Removed ${rec.filename || rec.id} from this project's samples`,
    changes: { sampleId: rec.id, filename: rec.filename },
    suggestion: 'Import the file again (import_samples) to use it later.',
  };
};

/**
 * Every sample-LIBRARY writer on core (the user packs, the library import/sync, the pack download): routed tools whose
 * core body refuses in words. S-903 (review HIGH-2): the preview list's `sample-library` item names exactly these
 * (guard: preview-limitations.s871.test.ts), and the answer names that item (`changes.previewLimitation`).
 */
export const CORE_LIBRARY_WRITE_REFUSED_TOOLS = [
  'user_sample_import',
  'user_sample_remove',
  'user_sample_restore',
  'user_sample_disable_factory',
  'library_import_directory',
  'library_sync',
] as const;

const libraryWriteRefused = (action: string): Handler => async () => {
  const { IMPORT_ON_HOLD } = await import('../../services/plugin-host-core-classification');
  const message = IMPORT_ON_HOLD.charAt(0).toUpperCase() + IMPORT_ON_HOLD.slice(1);
  return { success: false, action, message, error: 'library_import_not_on_new_engine', changes: { previewLimitation: 'sample-library' }, remediation: mkRemediation('validation_failed', { reason: message, fix: 'Import the file into this project with import_samples (then add_sample_track sampleId=<id>), or put it on a track with track_place_audio_clip; samples already in the library can still be added (search_samples, add_sample_track).', retryable: false }) };
};

/**
 * #608: a stock pack's install on core. The folder packs (family 'versioned': drums, instruments, the patch index) are
 * files under the app's sample-packs root, no database: PackDownloadService installs them (and refuses a library pack
 * in words). The 'loops' family is the retired single sample library, whose install fed the music database: refused in
 * the same words.
 */
const packDownload: Handler = async (params) => {
  const packId = typeof params.packId === 'string' ? params.packId : '';
  if (!packId) {
    return { success: false, action: 'pack_download', message: "Requires 'packId'", error: 'missing_pack_id', remediation: mkRemediation('validation_failed', { retryable: false }) };
  }
  const { LIBRARY_PACK_NOT_YET } = await import('../../../shared/constants/sample-packs');
  const refuse = (message: string): OperationResult => ({
    success: false,
    action: 'pack_download',
    message,
    error: 'library_pack_not_available',
    remediation: mkRemediation('validation_failed', { reason: message, fix: 'Install a folder pack instead (pack_list_available family=versioned), or put the audio file on a track with track_place_audio_clip.', retryable: false }),
  });
  if (params.family !== 'versioned') return refuse(LIBRARY_PACK_NOT_YET);
  const { PackDownloadService } = await import('../../services/pack-download-service');
  const { BrowserWindow } = await import('electron');
  const result = await PackDownloadService.startDownload(packId, BrowserWindow.getAllWindows()[0] ?? null);
  if (!result.success) return refuse(result.error ?? `The ${packId} install did not start`);
  return {
    success: true,
    action: 'pack_download',
    message: `Pack ${packId} download started (poll pack_get_status)`,
    changes: { started: true, result },
    events: [makeDomainEvent('pack:download-state', { packId, state: 'started' })],
  };
};

/** Spread into CORE_TOOL_HANDLERS. */
export const CORE_SAMPLE_TOOL_HANDLERS: Readonly<Record<string, Handler>> = {
  add_sample_track: addSampleTrack,
  import_samples: importSamples,
  import_samples_by_criteria: importSamplesByCriteria,
  remove_project_sample: removeProjectSample,
  pack_download: packDownload,
  ...Object.fromEntries(CORE_LIBRARY_WRITE_REFUSED_TOOLS.map((name: string): [string, Handler] => [name, libraryWriteRefused(name)])),
  sample_preview: samplePreview,
  sample_preview_stop: samplePreviewStop,
  sample_track_list: sampleTrackList,
  audio_track_list: audioTrackList,
  sample_track_delete: sampleTrackDelete,
  track_place_audio_clip: trackPlaceAudioClip,
};
