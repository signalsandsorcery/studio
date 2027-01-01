/**
 * S-577: sample (loop) tracks, audio clips and the sample preview on projects of the engine core.
 *
 * What the core serves (sas-engine-core `l2-package` c3ce0fb) and how a panel's call reaches it:
 *   - a sample track is ONE `track.insert` (owned by the panel, `meta['app.owner']`, its library sample in
 *     `meta['app.sample'] = {sampleId, filename}`, joined to the panel's bus when it has one), then the core's
 *     `audio.addClip {trackId, filePath, position: 0}` (`crates/core/src/aclip.rs`: the file is imported into the
 *     package, D10, and one `audioClip.insert` lands on its receipt). Both run in the call's write context (one actor,
 *     one D26 group, S-499 on the façade), so the create is ONE undo step; a failed add takes the new track out again
 *     (`track.remove`) and the create fails with "nothing was created", as the legacy path does (S-472);
 *   - a track's audio is replaced (`writeAudioClip`) by adding the new clip FIRST and only then removing the old ones
 *     (`audioClip.remove`, one batch): a failed add changes nothing, a failed remove takes the new clip out again;
 *     one undo step either way;
 *   - the panel's sample tracks, a sample track's info and the scene's audio tracks are read from the document (the
 *     library sample by its id: a read of the machine's sample library, never a project row);
 *   - a sample is deleted as the panel's track is (`deleteTrack`: the registry's core `dsl_track_delete`);
 *   - the preview player is the core's `preview.loadFile / play / stopAndReset` (`crates/core/src/preview.rs`, C++'s
 *     wire), started on loop-a's next bar when that deck plays (`deck.getState`, served), as in the legacy engine.
 *
 * Nothing here reads or writes a project row of the music database or sends a project RPC of the legacy engine
 * (D-452); the legacy bodies (plugin-host-mixins/samples.ts, plugin-host-impl.ts writeAudioClip) are unchanged and
 * never run on a core project (plugin-host-core-classification.ts routes these methods here).
 */

import { cutText } from '../../shared/cut-text';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import {
  PluginError,
  type PluginSampleImportResult,
  type PluginSampleInfo,
  type PluginSampleTrackInfo,
  type PluginTrackHandle,
  type SceneAudioTrackSummary,
} from '../../shared/types/plugin-sdk.types';
import type { BridgeResult } from '../../audio-engine/bridge-interface';
import type { DeckInfo } from '../../shared/types/deck.types';
import type { DbSample } from '../../shared/types/sample-library.types';
import { dbToSlider, sliderToDb } from '../../shared/utils/volume-conversion';
import { activeCoreDocument } from './core-document-runtime';
import { findCoreScene, findCoreTrack, type CoreScene, type CoreTrack } from './core-document';
import { trackSoundSignature } from './core-track-signature';
import { META_REGISTRY } from './core-meta';
import { currentCoreWrite, submitCoreIntents } from './core-write-context';
import { nameCoreGroup, RECORD_TAKES_STEP } from './core-step-labels';
import { isPageUndoStep } from '../../shared/utils/page-undo-step';
import { coreHostingKit as kit, liftingFreeze, type CoreHostingCall, type CoreHostingHandler } from './core-plugin-hosting';
import { FILE_TOO_LONG_FOR_PREVIEW, PREVIEW_TOO_LONG_MESSAGE, previewTooLong } from './preview-file-too-long';
import { DATABASE_FILE_REFUSED, databaseFileRefused, databaseFileRefusedMessage } from './database-file-refused';
import { coreMusicalContextFor } from './core-musical-context';
import { isScratchSampleId, keepInScratch, runWithFitScratch, type FitScratchScope } from './sample-fit-scratch';
import { getCoreProjectSample, importIntoCoreProject, isCoreProjectSampleId, projectSampleFilePath, projectSampleInfo, projectSampleTempoOf, type CoreProjectSample } from './core-project-samples';

const OWNER_KEY = META_REGISTRY.track.owner;
import { ENGINE_SOUND_EXTENSIONS, READABLE_SOUNDS } from './sound-file-for-engine';
import { isPlainRecord } from '../../shared/utils/safe-object-keys';
import { toErrorMessage } from '../../shared/utils/error-message';

const SAMPLE_KEY = META_REGISTRY.track.sample;
/** The legacy sample track's default fader (sample_tracks.volume 0.75, a slider value). */
const DEFAULT_SAMPLE_SLIDER = 0.75;
/** A meta value is at most 1 KiB (core-meta.ts): a long file name is cut. */
const FILENAME_MAX = 240;
const isRecord = isPlainRecord;

const errText = toErrorMessage;

// ---------------------------------------------------------------------------------------------------------------
// Seams: the machine's sample library (read only) and the engine's preview player
// ---------------------------------------------------------------------------------------------------------------

/** The library reads these handlers make (sample-library-service.ts; never a write). */
export interface CoreSampleLibrary {
  getSampleById(id: string): DbSample | null;
  getSampleByFilePath(filePath: string): DbSample | null;
}

/** The preview wire (the shared engine's, which is the core's client while a core project is open). */
export interface CorePreviewEngine {
  previewStopAndReset(): Promise<BridgeResult<{ success: boolean }>>;
  previewLoadFile(filePath: string): Promise<BridgeResult<{ success: boolean; durationSeconds?: number; filePath?: string }>>;
  previewPlay(): Promise<BridgeResult<{ success: boolean }>>;
  deckGetState(deckId: string): Promise<BridgeResult<DeckInfo>>;
}

let libraryOverride: CoreSampleLibrary | null = null;
let previewOverride: (() => Promise<CorePreviewEngine>) | null = null;

/** Test seams (null: the real library / the shared engine). */
export function _setCoreSampleLibraryForTests(lib: CoreSampleLibrary | null): void {
  libraryOverride = lib;
}
export function _setCorePreviewEngineForTests(get: (() => Promise<CorePreviewEngine>) | null): void {
  previewOverride = get;
}

async function library(): Promise<CoreSampleLibrary> {
  if (libraryOverride) return libraryOverride;
  const { getSampleLibraryService } = await import('./sample-library-service');
  return getSampleLibraryService();
}

async function previewEngine(): Promise<CorePreviewEngine> {
  if (previewOverride) return previewOverride();
  const { getSharedEngine } = await import('../../audio-engine/engine-client');
  return getSharedEngine();
}

// ---------------------------------------------------------------------------------------------------------------
// The document: a track's library sample, the panel's sample tracks
// ---------------------------------------------------------------------------------------------------------------

/** What `meta['app.sample']` records. */
export interface CoreSampleRecord {
  /** The LIBRARY sample the track came from (a fit's source master when `fit` is set). */
  sampleId: string;
  filename: string;
  /** S-577 AMEND: the scene fit the clip holds (its copy is only in the package, never a library row). */
  fit?: { bars: number; bpm: number };
}

export function coreSampleRecord(track: CoreTrack): CoreSampleRecord | null {
  const v = track.meta[SAMPLE_KEY];
  if (!isRecord(v) || typeof v.sampleId !== 'string' || v.sampleId.length === 0) return null;
  const f = v.fit;
  const fit = isRecord(f) && typeof f.bars === 'number' && typeof f.bpm === 'number' ? { bars: f.bars, bpm: f.bpm } : undefined;
  return { sampleId: v.sampleId, filename: typeof v.filename === 'string' ? v.filename : '', ...(fit ? { fit } : {}) };
}

/** A sample or audio track: one with a library sample recorded, or with an audio clip of its own. */
export function isCoreAudioTrack(track: CoreTrack): boolean {
  return coreSampleRecord(track) !== null || track.audioClips.length > 0;
}

function isDerived(lib: CoreSampleLibrary, s: DbSample): boolean {
  if (!s.originalPath) return false;
  try {
    return lib.getSampleByFilePath(s.originalPath) !== null;
  } catch {
    return false;
  }
}

async function sampleInfoOf(lib: CoreSampleLibrary, track: CoreTrack): Promise<PluginSampleInfo> {
  const rec = coreSampleRecord(track);
  const s = rec ? safeSample(lib, rec.sampleId) : null;
  if (s) {
    const { toPluginSampleInfo } = await import('./plugin-host-mixins/samples');
    const info = toPluginSampleInfo(s, isDerived(lib, s));
    if (!rec?.fit) return info;
    // A fitted clip: its source's row, shown as the fit (its name, tempo and length; a derived sample has no origin).
    const clip = track.audioClips[0];
    const { origin: _origin, ...rest } = info;
    void _origin;
    return { ...rest, filename: rec.filename || info.filename, bpm: rec.fit.bpm, durationSeconds: clip && clip.rate > 0 ? clip.lengthFrames / clip.rate : info.durationSeconds };
  }
  // The library does not hold it (another machine's sample, a deleted row, audio that came from no library): the
  // track stays listed by what the document knows; the audio itself is the clip's, in the package.
  const { corePackageBlobPath } = await import('./core-audio-clip-edit');
  return {
    id: rec?.sampleId ?? `core-clip:${track.audioClips[0]?.id ?? track.id}`,
    filename: rec?.filename || track.name,
    filePath: (track.audioClips[0] && corePackageBlobPath(track.audioClips[0].source)) ?? '',
    category: null,
    bpm: rec?.fit?.bpm ?? null,
    keyTonic: null,
    keyMode: null,
    durationSeconds: track.audioClips[0] && track.audioClips[0].rate > 0 ? track.audioClips[0].lengthFrames / track.audioClips[0].rate : null,
    fileSizeBytes: null,
    tags: null,
  };
}

function safeSample(lib: CoreSampleLibrary, id: string): DbSample | null {
  // S-871 P3a: a project sample is never a library row (the library is not asked).
  if (isCoreProjectSampleId(id)) return null;
  try {
    return lib.getSampleById(id);
  } catch (err: unknown) {
    console.warn(`[CoreSamples] the sample library could not be read for ${id}: ${errText(err)}`);
    return null;
  }
}

function activeSceneOf(call: CoreHostingCall, what: string): CoreScene {
  if (!call.activeSceneId) {
    throw new PluginError('NO_ACTIVE_SCENE', 'No active scene selected. Select a scene before adding loops.', { pluginId: call.pluginId, method: what });
  }
  const scene = findCoreScene(kit.docOrThrow().project, call.activeSceneId)?.scene;
  if (!scene) throw new PluginError('NO_ACTIVE_SCENE', `The active scene "${call.activeSceneId}" is not in the open project`, { pluginId: call.pluginId, sceneId: call.activeSceneId });
  return scene;
}

// ---------------------------------------------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------------------------------------------

/**
 * The legacy getPluginSampleTracks: the panel's sample tracks in the ACTIVE scene, with their samples and faders.
 * A read: with no active scene, or one that is not in the open project (a panel reloading with the previous project's
 * scene id while a switch settles, #597), the panel has no tracks to list: [] rather than a refusal. Writes still refuse.
 */
const getPluginSampleTracks: CoreHostingHandler = async (call): Promise<PluginSampleTrackInfo[]> => {
  if (!call.activeSceneId) return [];
  const scene = findCoreScene(kit.docOrThrow().project, call.activeSceneId)?.scene;
  if (!scene) return [];
  const lib = await library();
  const out: PluginSampleTrackInfo[] = [];
  for (const t of scene.tracks) {
    if (kit.ownerOf(t) !== call.pluginId || !isCoreAudioTrack(t)) continue;
    out.push({
      track: { id: t.id, name: t.name, dbId: t.id },
      sample: await sampleInfoOf(lib, t),
      volume: dbToSlider(t.levelDb),
      pan: t.pan,
    });
  }
  return out;
};

/** The legacy getSampleTrackInfo (by the track's id, any panel's): its library sample, or null. */
const getSampleTrackInfo: CoreHostingHandler = async (_call, [dbId]) => {
  const doc = activeCoreDocument()?.doc;
  const id = typeof dbId === 'string' ? dbId : '';
  const place = doc && id ? findCoreTrack(doc.project, id) : null;
  const rec = place ? coreSampleRecord(place.track) : null;
  if (!rec) return null;
  const s = safeSample(await library(), rec.sampleId);
  const key = s?.keyTonic ? `${s.keyTonic}${s.keyMode ? ` ${s.keyMode}` : ''}` : undefined;
  return {
    sampleId: rec.sampleId,
    fileName: s?.filename ?? (rec.filename || undefined),
    bpm: s?.bpm ?? undefined,
    key,
  };
};

/** From the start of the track's first clip to the end of its last, in seconds, as the document has them: no file is opened. */
function audioSecondsOf(track: CoreTrack): number | null {
  const clips = track.audioClips.filter((clip) => clip.rate > 0 && clip.lengthFrames > 0);
  if (clips.length === 0) return null;
  const from = Math.min(...clips.map((clip) => clip.startFrames / clip.rate));
  return Math.max(...clips.map((clip) => (clip.startFrames + clip.lengthFrames) / clip.rate)) - from;
}

/** The legacy listSceneAudioTracks: the sample and audio tracks of the ACTIVE scene, or of the one named; any panel's, read-only. */
const listSceneAudioTracks: CoreHostingHandler = async (call, [named]): Promise<SceneAudioTrackSummary[]> => {
  const doc = activeCoreDocument()?.doc;
  const sceneId = typeof named === 'string' ? named : call.activeSceneId;
  if (!doc || !sceneId) return [];
  const scene = findCoreScene(doc.project, sceneId)?.scene;
  if (!scene) return [];
  const lib = await library();
  const samples: SceneAudioTrackSummary[] = [];
  const audio: SceneAudioTrackSummary[] = [];
  for (const t of scene.tracks) {
    if (!isCoreAudioTrack(t)) continue;
    const owner = kit.ownerOf(t);
    const rec = coreSampleRecord(t);
    const soundSignature = trackSoundSignature(t, scene, doc.project.tempo, null);
    const durationSec = audioSecondsOf(t);
    const length = durationSec === null ? {} : { durationSec };
    if (rec) {
      const s = safeSample(lib, rec.sampleId);
      samples.push({
        dbId: t.id,
        name: t.name,
        kind: 'sample',
        ...(owner ? { pluginId: owner } : {}),
        ...(s?.category ? { category: s.category } : {}),
        ...(s?.tags && s.tags.length > 0 ? { tags: s.tags } : {}),
        soundSignature,
        ...length,
      });
    } else {
      // No description: the parsed document keeps no audio clip meta yet (`app.description`, ADR 0006 D23).
      audio.push({ dbId: t.id, name: t.name, kind: 'audio', ...(owner ? { pluginId: owner } : {}), soundSignature, ...length });
    }
  }
  // Legacy order: sample tracks first, then audio tracks (each in the scene's order here).
  return [...samples, ...audio];
};

// ---------------------------------------------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------------------------------------------

function existingFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Add one audio clip through the core's import (the façade's `audio.addClip`); its clip id, or the refusal. */
async function addClip(call: CoreHostingCall, trackId: string, filePath: string, position: number): Promise<{ ok: true; clipId: string | null } | { ok: false; error: string; errorCode?: string; retryable?: boolean; uncertain: boolean }> {
  const r = await kit.facade(call, 'audio.addClip', { trackId, filePath, position }, true);
  if (r.ok && kit.succeeded(r.data)) {
    const clipId = isRecord(r.data) && typeof r.data.clipId === 'string' ? r.data.clipId : null;
    return { ok: true, clipId };
  }
  if (r.ok) {
    const msg = isRecord(r.data) && typeof r.data.error === 'string' ? r.data.error : 'the new engine did not add the clip';
    return { ok: false, error: msg, uncertain: false };
  }
  return { ok: false, error: r.error, errorCode: r.errorCode, retryable: r.retryable, uncertain: kit.maybeApplied(r) };
}

/** S-866 A2: a store chunk attached at `position` seconds (frames at the chunk's rate); the store's own insert. */
async function attachChunk(trackId: string, chunk: import('./core-recording-store').StoreChunk, position: number): Promise<{ ok: true; clipId: string | null } | { ok: false; error: string; errorCode?: string; retryable?: boolean; uncertain: boolean }> {
  const { attachStoreChunk } = await import('./core-recording-store');
  const r = await attachStoreChunk(chunk, trackId, position * (chunk.sampleRate > 0 ? chunk.sampleRate : 48000));
  // The core inserted the clip itself (not this app's submit): the document store reads it back.
  if (r.ok || r.uncertain) await kit.resyncStore();
  const group = currentCoreWrite()?.group;
  // Only a panel's own step: an agent's run is more than this take.
  if (r.ok && isPageUndoStep(group)) nameCoreGroup(group, RECORD_TAKES_STEP);
  return r.ok ? { ok: true, clipId: r.clipId } : r;
}

/**
 * S-871 P3a: one `audioClip.insert` of a project import's blob (the whole file at the scene's start), in the call's
 * write context (the create's undo step). The blob is known to the core (the import adopted it; the project's index
 * names it), so no file is read again.
 */
async function insertImportedClip(trackId: string, rec: CoreProjectSample): Promise<{ ok: true; clipId: string | null } | { ok: false; error: string; errorCode?: string; retryable?: boolean; uncertain: boolean }> {
  const clip = { id: randomUUID(), source: rec.source, rate: rec.rate, startFrames: 0, offsetFrames: 0, lengthFrames: rec.frames, gainDb: 0 };
  const r = await submitCoreIntents([{ command: 'audioClip.insert', params: { trackId, index: 0, clip } }]);
  if (r.ok) {
    if (!r.data.caughtUp) await kit.resyncStore();
    return { ok: true, clipId: clip.id };
  }
  return { ok: false, error: r.error, ...(r.errorCode !== undefined ? { errorCode: r.errorCode } : {}), ...(r.retryable !== undefined ? { retryable: r.retryable } : {}), uncertain: kit.maybeApplied(r) };
}

// ---------------------------------------------------------------------------------------------------------------
// The scene fit (S-577 AMEND, D-452: the fitted copy never becomes a library row)
// ---------------------------------------------------------------------------------------------------------------

/**
 * A fit (or, S-637, an edit_sample result) waiting for its createSampleTrack: the scratch sample, its source master,
 * the scratch directory; `bars` / `bpm` / `operation` for a fit only.
 */
interface CoreFit {
  sample: DbSample;
  sourceId: string;
  dir: string;
  bars?: number;
  bpm?: number;
  operation?: string;
  at: number;
}

/** Fits by their in-memory id (`core-fit:<uuid>`); one not used within this long is dropped with its directory. */
const coreFits = new Map<string, CoreFit>();
export const CORE_FIT_TTL_MS = 30 * 60_000;

async function dropDir(dir: string): Promise<void> {
  try {
    await fsp.rm(dir, { recursive: true, force: true });
  } catch (err: unknown) {
    console.warn(`[CoreSamples] could not remove the scratch directory ${dir}: ${errText(err)}`);
  }
}

async function sweepFits(now: number): Promise<void> {
  for (const [id, f] of coreFits) {
    if (now - f.at > CORE_FIT_TTL_MS) {
      coreFits.delete(id);
      await dropDir(f.dir);
    }
  }
}

/** Test helpers: the fits waiting, and a reset (their directories removed). */
export function _coreFitsForTests(): ReadonlyMap<string, { dir: string; filePath: string; sourceId: string }> {
  return new Map([...coreFits].map(([id, f]) => [id, { dir: f.dir, filePath: f.sample.filePath, sourceId: f.sourceId }]));
}
/**
 * S-637: keep a scratch sample made outside a fit (edit_sample's processed copy on a core project, D-488/D-490: never a
 * library row) for createSampleTrack, as a fit is kept: `sample.id` is a `core-fit:` id, `dir` its scratch directory
 * (removed when the sample is placed or expires).
 */
export async function keepCoreScratchSample(sample: DbSample, sourceId: string, dir: string, fit?: { bars: number; bpm: number; operation?: string }): Promise<void> {
  if (!isScratchSampleId(sample.id)) throw new Error(`keepCoreScratchSample: ${sample.id} is not a scratch sample id`);
  await sweepFits(Date.now());
  coreFits.set(sample.id, { sample, sourceId, dir, ...(fit ? { bars: fit.bars, bpm: fit.bpm, ...(fit.operation ? { operation: fit.operation } : {}) } : {}), at: Date.now() });
}

/** S-637: a scratch sample waiting for its createSampleTrack (its source, and the fit it holds), or null. */
export function coreScratchSampleInfo(id: string): { sourceId: string; filename: string; bars?: number; bpm?: number; operation?: string } | null {
  const f = coreFits.get(id);
  if (!f) return null;
  return {
    sourceId: f.sourceId,
    filename: f.sample.filename,
    ...(f.bars !== undefined ? { bars: f.bars } : {}),
    ...(f.bpm !== undefined ? { bpm: f.bpm } : {}),
    ...(f.operation !== undefined ? { operation: f.operation } : {}),
  };
}

export async function _resetCoreFitsForTests(): Promise<void> {
  for (const f of coreFits.values()) await dropDir(f.dir);
  coreFits.clear();
  projectFitNotes.clear();
}

/** The scene's fit target (bars and tempo from the document), refused as the legacy fit refuses. */
function fitTargetOf(call: CoreHostingCall): { bars: 2 | 4 | 8 | 16; bpm: number } {
  const ctx = coreMusicalContextFor(call.activeSceneId);
  if (!ctx) throw new PluginError('NO_PROJECT', 'The project document is not loaded yet.', { reason: 'NOT_LOADED' });
  if (![2, 4, 8, 16].includes(ctx.bars)) throw new PluginError('ENGINE_ERROR', `Active scene has bars=${ctx.bars}; expected one of {2, 4, 8, 16}`);
  return { bars: ctx.bars as 2 | 4 | 8 | 16, bpm: ctx.bpm };
}

/**
 * Run the legacy bar fit (sample-bars-fit-service.ts fitSampleToBars) of `source` in a fresh scratch scope. A fitted
 * result is kept for createSampleTrack (`core-fit:<uuid>`, its source `sourceId`); a passthrough drops the scope.
 * `noLibrary` (S-871 P3a): the source is no library row, and the fit reads none either.
 */
async function runCoreFit(
  call: CoreHostingCall,
  source: DbSample,
  sourceId: string,
  target: { bars: 2 | 4 | 8 | 16; bpm: number },
  forceRecompute: boolean,
  noLibrary: boolean
): Promise<{ fitted: DbSample; operation?: string; warning?: string }> {
  await sweepFits(Date.now());
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sas-core-fit-'));
  const scope: FitScratchScope = { dir, made: new Map(), ...(noLibrary ? { noLibrary: true } : {}) };
  let result: Awaited<ReturnType<typeof import('./sample-bars-fit-service').fitSampleToBars>>;
  try {
    const { fitSampleToBars } = await import('./sample-bars-fit-service');
    result = await runWithFitScratch(scope, () => fitSampleToBars(source, target.bpm, target.bars, { forceRecompute }));
  } catch (err: unknown) {
    await dropDir(dir);
    throw new PluginError('ENGINE_ERROR', `fitSampleToScene failed: ${errText(err)}`);
  }
  if (!result.success || !result.sample) {
    await dropDir(dir);
    throw new PluginError('ENGINE_ERROR', result.error ?? 'Bars-fit failed');
  }
  if (result.warning) {
    try {
      const { showToast } = await import('../toast-helper');
      showToast({ type: 'warning', title: 'Loop added unfitted', message: result.warning });
    } catch {
      /* the toast is a courtesy */
    }
  }
  const fitted = result.sample;
  if (isScratchSampleId(fitted.id)) {
    coreFits.set(fitted.id, { sample: fitted, sourceId, dir, bars: target.bars, bpm: target.bpm, ...(result.operation ? { operation: String(result.operation) } : {}), at: Date.now() });
  } else {
    await dropDir(dir);
  }
  console.log(`[CoreSamples:${call.pluginId}] fitSampleToScene: sample=${sourceId} -> ${fitted.id} (op=${result.operation}, bars=${target.bars}, bpm=${target.bpm}; scratch, no library row${noLibrary ? ', no library read' : ''})`);
  return { fitted, ...(result.operation ? { operation: String(result.operation) } : {}), ...(result.warning ? { warning: result.warning } : {}) };
}

/**
 * S-871 P3a: a project import as the bar fit's source, in the shape of the library row the v1 import would have made:
 * its blob in the package (read only: every result is a scratch copy), its exact length, and its tempo hints where the
 * v1 fit reads them (`bpm`; `originalPath`, whose parent folder name and basename carry the path labels: only the
 * kept folder number stands in for the folder).
 */
function projectFitSource(rec: CoreProjectSample, filePath: string, tempo: { folderBpm: number | null; bpm: number | null }): DbSample {
  const filename = rec.filename || path.basename(rec.source);
  const at = rec.importedAt || new Date(0).toISOString();
  return {
    id: rec.id,
    filename,
    storageFilename: null,
    filePath,
    originalPath: tempo.folderBpm != null ? path.join(String(tempo.folderBpm), filename) : filename,
    fileSizeBytes: null,
    durationSeconds: rec.rate > 0 ? rec.frames / rec.rate : null,
    durationBars: null,
    bpm: tempo.bpm,
    keyTonic: null,
    keyMode: null,
    chords: null,
    barsPerChord: null,
    timeSignature: { numerator: 4, denominator: 4 },
    category: null,
    tags: null,
    md5Hash: '',
    createdAt: at,
    updatedAt: at,
  };
}

/** S-871 P3a: the last fit's note of a project import placed unfitted (its tempo not confirmed), by sample id. */
const projectFitNotes = new Map<string, string>();

/** S-871 P3a: the note of the last fit of a project import that left it unfitted, once (the tool's warning). */
export function takeCoreProjectFitNote(sampleId: string): string | null {
  const n = projectFitNotes.get(sampleId) ?? null;
  projectFitNotes.delete(sampleId);
  return n;
}

/**
 * The legacy fitSampleToScene on a core project: the same fit (sample-bars-fit-service.ts fitSampleToBars, with the
 * scene's bars and tempo from the document) run in a scratch scope, so its stretch and its chop / loop-stitch stay in
 * a scratch directory and never become library rows or files in <userData>/samples (D-452). A fitted result is an
 * in-memory sample (`core-fit:<uuid>`) that createSampleTrack places (the core imports the file into the package)
 * and then deletes; a passthrough is the library sample itself, unchanged.
 *
 * S-871 P3a: a project import (`core-sample:`) gets the same fit from its blob and the tempo hints its record keeps
 * (core-project-samples.ts), reading no library row (D-488); its passthrough is the import itself.
 */
const fitSampleToScene: CoreHostingHandler = async (call, [sampleId, rawOptions]): Promise<PluginSampleInfo> => {
  await call.assertSceneMeter?.(call.activeSceneId);
  if (typeof sampleId !== 'string' || sampleId.length === 0) throw new PluginError('FILE_NOT_FOUND', 'Sample not found: (no sample id)');
  const forceRecompute = isRecord(rawOptions) && rawOptions.forceRecompute === true;
  if (isCoreProjectSampleId(sampleId)) {
    const rec = await getCoreProjectSample(call, sampleId);
    if (!rec) throw new PluginError('FILE_NOT_FOUND', `Sample not found in this project: ${sampleId} (import it again)`);
    const target = fitTargetOf(call);
    const blob = projectSampleFilePath(rec);
    if (!blob || !existingFile(blob)) throw new PluginError('FILE_NOT_FOUND', `The imported file is missing from the project: ${rec.source} (import it again)`, { sampleId });
    const tempo = await projectSampleTempoOf(rec);
    projectFitNotes.delete(sampleId);
    const { fitted, warning } = await runCoreFit(call, projectFitSource(rec, blob, tempo), rec.id, target, forceRecompute, true);
    if (!isScratchSampleId(fitted.id)) {
      if (warning) projectFitNotes.set(sampleId, warning);
      return projectSampleInfo(rec);
    }
    const { toPluginSampleInfo } = await import('./plugin-host-mixins/samples');
    return toPluginSampleInfo(fitted, true);
  }
  const lib = await library();
  const original = safeSample(lib, sampleId);
  if (!original) throw new PluginError('FILE_NOT_FOUND', `Sample not found: ${sampleId}`);
  const target = fitTargetOf(call);
  // #608: no library read in the fit either. Its reads (a cache of earlier fits and stretches, an md5 match, the walk
  // back to a derived row's master) were rows of the retired music DB (D-672): on a core project a fit is never kept
  // as a library row (D-452), and a library-index row (loop-library.ts) is always its own master. Reading them
  // refused the whole fit, so the loops panel could not add a library loop.
  const { fitted } = await runCoreFit(call, original, original.id, target, forceRecompute, true);
  const { toPluginSampleInfo } = await import('./plugin-host-mixins/samples');
  return toPluginSampleInfo(fitted, fitted.id !== original.id || isDerived(lib, fitted));
};

/**
 * The legacy createSampleTrack (sample-track-create.ts): the library sample as a track in the ACTIVE scene, owned by
 * the panel, its clip at the scene's start, at the legacy default fader. The panel fits the sample to the scene first
 * (fitSampleToScene, a library operation); the track takes the sample it is given as it is.
 */
const createSampleTrack: CoreHostingHandler = async (call, args): Promise<PluginTrackHandle> => {
  const [sampleId, rawOptions] = args;
  const options: Record<string, unknown> = isRecord(rawOptions) ? rawOptions : {};
  const scene = activeSceneOf(call, 'createSampleTrack');
  await call.assertSceneMeter?.(scene.id);
  if (typeof sampleId !== 'string' || sampleId.length === 0) throw new PluginError('FILE_NOT_FOUND', 'Sample not found: (no sample id)');
  // S-577 AMEND: a fit from fitSampleToScene is a scratch file (never a library row); the record names its source.
  const fit = isScratchSampleId(sampleId) ? coreFits.get(sampleId) : undefined;
  if (isScratchSampleId(sampleId) && !fit) throw new PluginError('FILE_NOT_FOUND', `The fitted copy ${sampleId} is gone (used, or older than ${CORE_FIT_TTL_MS / 60_000} min): fit the sample again`);
  // S-871 P3a: a file imported into the project is its blob in the package (core-project-samples.ts): placed by an
  // audioClip.insert naming it, never re-imported, never a library read.
  let imported: CoreProjectSample | null = null;
  if (isCoreProjectSampleId(sampleId)) {
    imported = await getCoreProjectSample(call, sampleId);
    if (!imported) throw new PluginError('FILE_NOT_FOUND', `Sample not found in this project: ${sampleId} (import it again)`);
  }
  const sample: { id: string; filename: string; filePath: string } | null = imported
    ? { id: imported.id, filename: imported.filename, filePath: imported.source }
    : fit
      ? fit.sample
      : safeSample(await library(), sampleId);
  if (!sample) throw new PluginError('FILE_NOT_FOUND', `Sample not found: ${sampleId}`);
  if (!imported && !existingFile(sample.filePath)) throw new PluginError('FILE_NOT_FOUND', `The sample's file is missing: ${sample.filePath}`, { sampleId });
  const record: CoreSampleRecord = fit
    ? {
        sampleId: fit.sourceId,
        filename: cutText(sample.filename, FILENAME_MAX),
        ...(fit.bars !== undefined && fit.bpm !== undefined ? { fit: { bars: fit.bars, bpm: fit.bpm } } : {}),
      }
    : { sampleId: sample.id, filename: cutText(sample.filename, FILENAME_MAX) };
  const release = kit.reserveCreate(call, scene);
  try {
    return await kit.hostingWrite(call, 'createSampleTrack', args, async (): Promise<PluginTrackHandle> => {
      const name = typeof options.name === 'string' && options.name.trim().length > 0 ? options.name.trim() : sample.filename || path.basename(sample.filePath);
      const now = findCoreScene(kit.docOrThrow().project, scene.id)?.scene ?? scene;
      const id = randomUUID();
      const r = await submitCoreIntents([
        {
          command: 'track.insert',
          params: {
            sceneId: scene.id,
            index: now.tracks.length,
            track: {
              id,
              name,
              role: null,
              kind: 'midi',
              busId: kit.panelBusIdOf(now, call.pluginId),
              levelDb: sliderToDb(DEFAULT_SAMPLE_SLIDER),
              pan: 0,
              muted: false,
              soloed: false,
              chain: [],
              audioClips: [],
              meta: { [OWNER_KEY]: call.pluginId, [SAMPLE_KEY]: { ...record, filename: record.filename || cutText(name, FILENAME_MAX) } },
            },
            clip: { notes: [] },
          },
        },
      ]);
      if (!r.ok) {
        if (kit.maybeApplied(r)) await kit.resyncStore();
        throw kit.coreFailure('Failed to create sample track', r);
      }
      if (!r.data.caughtUp) await kit.resyncStore();
      const trackId = typeof r.data.result.trackId === 'string' ? r.data.result.trackId : id;
      const add = imported ? await insertImportedClip(trackId, imported) : await addClip(call, trackId, sample.filePath, 0);
      if (!add.ok) {
        // A timeout may still have landed the clip: the document says.
        if (add.uncertain && (findCoreTrack(kit.docOrThrow().project, trackId)?.track.audioClips.length ?? 0) > 0) {
          console.warn(`[CoreSamples:${call.pluginId}] the clip add for ${trackId} timed out but the clip is in the document; keeping the track`);
        } else {
          const out = await kit.takeOutNewTrack(trackId);
          throw new PluginError(
            // S-747: a database file is the file's fault, not the engine's
            add.errorCode === DATABASE_FILE_REFUSED || add.errorCode === 'AUDIO_FILE_UNREADABLE' ? 'INVALID_FORMAT' : 'ENGINE_ERROR',
            `Failed to add the audio clip for "${name}": ${add.error} (${out.ok ? 'nothing was created' : `the empty track could not be taken out: ${out.error}; delete it or undo`})`,
            { ...(add.errorCode ? { reason: add.errorCode } : {}), ...(add.retryable !== undefined ? { retryable: add.retryable } : {}), trackRemoved: out.ok }
          );
        }
      }
      console.log(`[CoreSamples:${call.pluginId}] Created sample track: ${name} (${trackId}, sample ${sample.id})`);
      return { id: trackId, name, dbId: trackId };
    });
  } finally {
    release();
    // The core copied the fitted file into the package (or the create failed): the scratch copy goes either way.
    if (fit) {
      coreFits.delete(sampleId);
      await dropDir(fit.dir);
    }
  }
};

/** The legacy deleteSampleTrack: the panel's track goes, as its deleteTrack does (the registry's core tool). */
const deleteSampleTrack: CoreHostingHandler = async (call, [trackId]) => {
  const { track } = kit.ownedTrack(call, trackId);
  const { CORE_HOST_HANDLERS } = await import('./core-host-methods');
  const del = CORE_HOST_HANDLERS.deleteTrack;
  if (!del) throw new PluginError('NOT_IMPLEMENTED', 'deleteSampleTrack: the core track delete is missing');
  await del(call, [track.id]);
};

/**
 * The legacy writeAudioClip: the track's audio becomes this file at `position` seconds (default 0; S-637: a later
 * setAudioOffsetSamples moves the clip in place, core-audio-clip-edit.ts). The new clip goes in first, then the old ones
 * come out, in one undo step; a failed add changes nothing, a failed removal takes the new clip out again.
 */
const writeAudioClip: CoreHostingHandler = async (call, args) => {
  const [trackId, filePath, position] = args;
  const { track } = kit.ownedTrack(call, trackId);
  if (typeof filePath !== 'string' || filePath.length === 0) throw new PluginError('FILE_NOT_FOUND', 'Audio file not found: (no path)');
  if (position !== undefined && position !== null && (typeof position !== 'number' || !Number.isFinite(position))) {
    throw new PluginError('VALIDATION_ERROR', 'writeAudioClip: position must be a number of seconds', { reason: 'BAD_POSITION' });
  }
  const { resolveAudioPath } = await import('./audio-path-utils');
  const resolved = resolveAudioPath(filePath, null);
  if (!resolved || !existingFile(resolved)) throw new PluginError('FILE_NOT_FOUND', `Audio file not found: ${resolved || filePath}`);
  const ext = path.extname(resolved).toLowerCase();
  if (!ENGINE_SOUND_EXTENSIONS.includes(ext)) {
    throw new PluginError('INVALID_FORMAT', `This kind of file cannot be read. ${READABLE_SOUNDS}.`, { filePath: resolved, extension: ext });
  }
  const at = typeof position === 'number' ? position : 0;
  // S-866 A2: a chunk of this process's store take is attached (recStore.attach: the core imports it and the clip
  // carries its provenance), never imported as a loose file.
  const { storeChunkFor } = await import('./core-recording-store');
  const chunk = storeChunkFor(resolved);
  await kit.hostingWrite(call, 'writeAudioClip', args, async (): Promise<void> => {
    const old = (findCoreTrack(kit.docOrThrow().project, track.id)?.track ?? track).audioClips.map((c) => c.id);
    const add = chunk ? await attachChunk(track.id, chunk, at) : await addClip(call, track.id, resolved, at);
    if (!add.ok) {
      if (add.uncertain) await kit.resyncStore();
      const said = chunk ? add.error : `Failed to replace the audio clip: ${add.error}${add.uncertain ? ' (it may still have been added: check the track)' : ' (nothing was changed)'}`;
      throw new PluginError(add.uncertain ? 'TIMEOUT' : add.errorCode === DATABASE_FILE_REFUSED || add.errorCode === 'AUDIO_FILE_UNREADABLE' ? 'INVALID_FORMAT' : 'ENGINE_ERROR', said, {
        ...(add.errorCode ? { reason: add.errorCode } : {}),
        ...(add.retryable !== undefined ? { retryable: add.retryable } : {}),
      });
    }
    if (old.length === 0) return;
    // C++'s clear order: last first.
    const rm = await submitCoreIntents([...old].reverse().map((clipId) => ({ command: 'audioClip.remove', params: { clipId } })));
    if (rm.ok) {
      if (!rm.data.caughtUp) await kit.resyncStore();
      return;
    }
    if (kit.maybeApplied(rm)) await kit.resyncStore();
    const stillOld = (findCoreTrack(kit.docOrThrow().project, track.id)?.track.audioClips ?? []).some((c) => old.includes(c.id));
    if (!stillOld) return; // the removal landed after all
    let undone = false;
    if (add.clipId) {
      const back = await submitCoreIntents([{ command: 'audioClip.remove', params: { clipId: add.clipId } }]);
      undone = back.ok;
      if (back.ok && !back.data.caughtUp) await kit.resyncStore();
    }
    throw new PluginError(
      'ENGINE_ERROR',
      `Failed to replace the audio clip: the old clip could not be removed (${rm.error}); ${undone ? 'the new clip was taken out again, nothing was changed' : 'the track now holds both clips: undo, or try again'}`,
      { reason: rm.errorCode, retryable: rm.retryable }
    );
  });
};

// ---------------------------------------------------------------------------------------------------------------
// The preview player (the core's preview.* wire)
// ---------------------------------------------------------------------------------------------------------------

/** What a started preview did: `quantized` = its start waits for loop-a's next bar. */
export interface CorePreviewStart {
  quantized: boolean;
}

/**
 * The legacy preview sequence (plugin-host-mixins/samples.ts previewSample) on the core: supersede a pending start,
 * stop what sounds, load the file, then play now or on loop-a's next bar. Throws the legacy PluginErrors.
 */
export async function startCorePreview(filePath: string): Promise<CorePreviewStart> {
  if (typeof filePath !== 'string' || filePath.length === 0) throw new PluginError('FILE_NOT_FOUND', 'filePath is required');
  const engine = await previewEngine();
  const { cancelPendingPreviewStart, deferPreviewStart, secondsUntilNextBoundary } = await import('./preview-quantize');
  cancelPendingPreviewStart();
  // A failed stop is not fatal (the load replaces what was loaded; the player restarts at 0), as on the legacy engine.
  const stopped = await engine.previewStopAndReset();
  if (!stopped.ok) console.warn(`[CoreSamples] preview stop before the load failed: ${stopped.error ?? 'unknown'}`);
  const load = await engine.previewLoadFile(filePath);
  const tooLong = previewTooLong(load);
  if (tooLong) {
    throw new PluginError('INVALID_FORMAT', PREVIEW_TOO_LONG_MESSAGE, {
      reason: FILE_TOO_LONG_FOR_PREVIEW,
      ...(tooLong.decodedBytes !== undefined ? { decodedBytes: tooLong.decodedBytes } : {}),
      ...(tooLong.limit !== undefined ? { limit: tooLong.limit } : {}),
    });
  }
  // S-747 (core S-743): a database file is refused by name; never retryable (the same file is refused again)
  const dbFile = databaseFileRefused(load);
  if (dbFile) {
    throw new PluginError('INVALID_FORMAT', databaseFileRefusedMessage(dbFile), {
      reason: DATABASE_FILE_REFUSED,
      retryable: false,
      ...(dbFile.path ? { path: dbFile.path } : {}),
    });
  }
  if (!load.ok) throw new PluginError('ENGINE_ERROR', load.error ?? 'Failed to load preview file');
  if (!load.data?.success) throw new PluginError('ENGINE_ERROR', 'Failed to load preview file');
  let delay = 0;
  try {
    const deck = await engine.deckGetState('loop-a');
    if (deck.ok && deck.data) delay = secondsUntilNextBoundary(deck.data.state);
  } catch (err: unknown) {
    console.warn(`[CoreSamples] preview quantize query failed, playing now: ${errText(err)}`);
  }
  const { previewStartError, reportDeferredPreviewStart } = await import('./preview-start-refusal');
  if (delay > 0) {
    deferPreviewStart(
      delay,
      async (): Promise<void> => {
        reportDeferredPreviewStart(await engine.previewPlay());
      },
      (err: unknown) => console.warn(`[CoreSamples] deferred preview start failed: ${errText(err)}`)
    );
    return { quantized: true };
  }
  const play = await engine.previewPlay();
  if (!play.ok) throw previewStartError(play);
  return { quantized: false };
}

/** The legacy stopPreview: cancel an armed start, stop and rewind the player. Best effort: never throws. */
export async function stopCorePreview(): Promise<void> {
  try {
    const { cancelPendingPreviewStart } = await import('./preview-quantize');
    cancelPendingPreviewStart();
    const r = await (await previewEngine()).previewStopAndReset();
    if (!r.ok) console.warn(`[CoreSamples] stopPreview: the core did not stop the preview: ${r.error ?? 'unknown'}`);
  } catch (err: unknown) {
    console.warn(`[CoreSamples] stopPreview failed: ${errText(err)}`);
  }
}

const previewSample: CoreHostingHandler = async (_call, [filePath]) => {
  try {
    await startCorePreview(typeof filePath === 'string' ? filePath : '');
  } catch (err: unknown) {
    if (err instanceof PluginError) throw err;
    throw new PluginError('ENGINE_ERROR', `previewSample failed: ${errText(err)}`);
  }
};

const stopPreview: CoreHostingHandler = async () => {
  await stopCorePreview();
};

// ---------------------------------------------------------------------------------------------------------------
// S-871 P3a: the import into the project (core-project-samples.ts) and a sample by id
// ---------------------------------------------------------------------------------------------------------------

/**
 * The legacy importSamples on a core project: every file into the PACKAGE (`audio.import`), kept by the project's
 * index, never the v1 library (D-488). The SDK 3.18.0 result: `samples[]` in input order with `duplicate` (the core's
 * cache hit: the file is in the project already); every failure is `errors[]` as `<path>: <why>`.
 */
const importSamples: CoreHostingHandler = async (call, [filePaths]): Promise<PluginSampleImportResult> => {
  if (!Array.isArray(filePaths) || filePaths.some((p) => typeof p !== 'string')) {
    throw new PluginError('VALIDATION_ERROR', 'importSamples: filePaths must be an array of file paths');
  }
  const r = await importIntoCoreProject(call, 'importSamples', filePaths as string[]);
  console.log(`[CoreSamples:${call.pluginId}] importSamples: ${r.imported} into the project (${r.samples.filter((s) => s.duplicate).length} already there), ${r.errors.length} failed`);
  return { imported: r.imported, skipped: r.skipped, errors: r.errors, samples: r.samples };
};

/** The legacy getSampleById: a project import from the project's index, any other id from the library (a read). */
const getSampleById: CoreHostingHandler = async (call, [id]): Promise<PluginSampleInfo | null> => {
  if (typeof id !== 'string' || id.length === 0) return null;
  if (isCoreProjectSampleId(id)) {
    const rec = await getCoreProjectSample(call, id);
    return rec ? projectSampleInfo(rec) : null;
  }
  const lib = await library();
  let s: DbSample | null;
  try {
    s = lib.getSampleById(id);
  } catch (err: unknown) {
    throw new PluginError('ENGINE_ERROR', `Failed to get sample: ${errText(err)}`);
  }
  if (!s) return null;
  const { toPluginSampleInfo } = await import('./plugin-host-mixins/samples');
  return toPluginSampleInfo(s, isDerived(lib, s));
};

// ---------------------------------------------------------------------------------------------------------------
// J8 (S-871): the loops panel's audio transitions (renderSampleEffect), in a scratch scope
// ---------------------------------------------------------------------------------------------------------------

const EFFECTS: readonly string[] = ['stutter', 'chopped', 'filter', 'tape-stop', 'delay'];

/**
 * The file a sample id names on a core project, read only: a scratch copy waiting for its createSampleTrack (its
 * source stays its own source), a project import's blob in the package (S-871 P3a), else a row of the machine's
 * library. Throws FILE_NOT_FOUND.
 */
type EffectSource = Pick<DbSample, 'filePath' | 'filename' | 'category' | 'tags' | 'keyTonic' | 'keyMode'> & { sourceId: string };

async function sampleSourceFile(call: CoreHostingCall, sampleId: string): Promise<EffectSource> {
  if (isScratchSampleId(sampleId)) {
    const f = coreFits.get(sampleId);
    if (!f) throw new PluginError('FILE_NOT_FOUND', `The copy ${sampleId} is gone (used, or older than ${CORE_FIT_TTL_MS / 60_000} min): render it again`);
    return { filePath: f.sample.filePath, sourceId: f.sourceId, filename: f.sample.filename, category: f.sample.category, tags: f.sample.tags, keyTonic: f.sample.keyTonic, keyMode: f.sample.keyMode };
  }
  if (isCoreProjectSampleId(sampleId)) {
    const rec = await getCoreProjectSample(call, sampleId);
    if (!rec) throw new PluginError('FILE_NOT_FOUND', `Sample not found in this project: ${sampleId} (import it again)`);
    return { filePath: projectSampleFilePath(rec), sourceId: rec.id, filename: rec.filename || path.basename(rec.source), category: null, tags: null, keyTonic: null, keyMode: null };
  }
  const s = safeSample(await library(), sampleId);
  if (!s) throw new PluginError('FILE_NOT_FOUND', `Sample not found: ${sampleId}`);
  return { filePath: s.filePath, sourceId: s.id, filename: s.filename, category: s.category, tags: s.tags, keyTonic: s.keyTonic, keyMode: s.keyMode };
}

/**
 * The legacy renderSampleEffect (sample-effect-render.ts) on a core project: the SAME render (renderSampleEffectFile,
 * the out-of-process audio tool: no engine, no render lock) of the sample's file, kept in a scratch directory as an
 * in-memory sample (`core-fit:<uuid>`, never a library row or a file in <userData>/samples, D-452 / D-488). The panel
 * places it with createSampleTrack, which hands the file to the core's import (the package) and drops the scratch;
 * one not placed expires with the fits. The render is the loop at `spec.bars` / `spec.bpm`, so it is kept as that fit.
 */
const renderSampleEffect: CoreHostingHandler = async (call, [sampleId, rawSpec]): Promise<PluginSampleInfo> => {
  if (typeof sampleId !== 'string' || sampleId.length === 0) throw new PluginError('FILE_NOT_FOUND', 'Sample not found: (no sample id)');
  if (!isRecord(rawSpec) || typeof rawSpec.effect !== 'string' || !EFFECTS.includes(rawSpec.effect)) {
    throw new PluginError('VALIDATION_ERROR', `renderSampleEffect: spec.effect must be one of ${EFFECTS.join(', ')}`, { reason: 'BAD_EFFECT' });
  }
  if (typeof rawSpec.bars !== 'number' || !(rawSpec.bars > 0) || typeof rawSpec.bpm !== 'number' || !(rawSpec.bpm > 0)) {
    throw new PluginError('VALIDATION_ERROR', 'renderSampleEffect: spec.bars and spec.bpm must be positive numbers', { reason: 'BAD_SPEC' });
  }
  const spec = rawSpec as unknown as import('./sample-effect-render').SampleEffectSpec;
  const source = await sampleSourceFile(call, sampleId);
  if (!source.filePath || !existingFile(source.filePath)) throw new PluginError('FILE_NOT_FOUND', `The sample's file is missing: ${source.filePath || sampleId}`, { sampleId });
  await sweepFits(Date.now());
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sas-core-fx-'));
  try {
    const out = path.join(dir, `render-${randomUUID()}.wav`);
    const { renderSampleEffectFile } = await import('./sample-effect-render');
    const { durationSeconds } = await renderSampleEffectFile(source.filePath, spec, out);
    const { computeMD5 } = await import('./sample-ingestion-service');
    const kept = await keepInScratch({ dir, made: new Map() }, out, {
      filename: `${source.filename.replace(/\.[^.]+$/, '')}_${spec.effect}.wav`,
      filePath: out,
      originalPath: source.filePath,
      durationSeconds,
      durationBars: spec.bars,
      bpm: spec.bpm,
      ...(source.keyTonic ? { keyTonic: source.keyTonic } : {}),
      ...(source.keyMode ? { keyMode: source.keyMode } : {}),
      category: source.category ?? 'other',
      ...(source.tags ? { tags: source.tags } : {}),
      md5Hash: await computeMD5(out),
    });
    await fsp.rm(out, { force: true }).catch(() => undefined); // keepInScratch copied it beside
    await keepCoreScratchSample(kept, source.sourceId, dir, { bars: spec.bars, bpm: spec.bpm, operation: spec.effect });
    console.log(`[CoreSamples:${call.pluginId}] renderSampleEffect: ${sampleId} -> ${kept.id} (${spec.effect}, ${spec.bars} bars @ ${spec.bpm}; scratch, no library row)`);
    const { toPluginSampleInfo } = await import('./plugin-host-mixins/samples');
    return toPluginSampleInfo(kept, true);
  } catch (err: unknown) {
    await dropDir(dir);
    if (err instanceof PluginError) throw err;
    throw new PluginError('ENGINE_ERROR', `renderSampleEffect failed: ${errText(err)}`);
  }
};

// ---------------------------------------------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------------------------------------------

export const CORE_SAMPLE_HANDLERS: Readonly<Record<string, CoreHostingHandler>> = {
  getPluginSampleTracks,
  getSampleTrackInfo,
  listSceneAudioTracks,
  fitSampleToScene,
  // S-578: a sound edit of a frozen track lifts its freeze in the same undo step. createSampleTrack makes a NEW track
  // (its first argument is a sample id, never a frozen track), so its wrapper only ever runs it as it is; writeAudioClip
  // replaces the track's audio, so the freeze (the stem) leaves first.
  createSampleTrack: liftingFreeze('createSampleTrack', 'add a sample track', createSampleTrack),
  deleteSampleTrack,
  writeAudioClip: liftingFreeze('writeAudioClip', 'place audio on the track', writeAudioClip, { liftFirst: true }),
  previewSample,
  stopPreview,
  importSamples,
  getSampleById,
  renderSampleEffect,
};
