/**
 * S-871 P3a (D-488: "imported/fitted files go straight into the new-engine project"; D-499 headless): sample import on
 * a project of the engine core. A file is imported INTO THE PROJECT PACKAGE through the core's `audio.import` (sas-engine-core
 * ADR 0006 amendment 2026-11-13, S-577 A1), never into the v1 sample library: nothing here reads or writes the music
 * database or the library's folders.
 *
 * The core contract used (`l2-package` 30bb10ce, `crates/core/src/aclip.rs` / `control.rs`):
 *   - `audio.import {filePath, group?, actor?}` -> `{success: true, source: "audio/<sha256>.<ext>", rate, frames,
 *     channels}`, answered once the writer adopted the blob. Not mutating: no line, no document change, no undo step.
 *     Refusals in the add's words: `filePath is required`, NO_PROJECT, READ_ONLY, IMPORT_TIMEOUT, ENGINE_BUSY,
 *     `Audio file not found`, `Could not determine audio file duration`, AUDIO_FORMAT_UNSUPPORTED, AUDIO_FILE_NOT_LOCAL,
 *     AUDIO_FILE_CHANGED, PATH_REFUSED, IMPORT_FAILED (`{why: "projectClosed"}` on a close mid-import), S-747
 *     DATABASE_FILE_REFUSED.
 *   - **An import is a 24 h lease**: GC trashes a blob no line and no data value names after the grace. So every
 *     imported file is kept by ONE project data value, `sas-app/projectSamples` (the S6 panel-data storage, project
 *     scope, the host's own namespace): `{v: 1, samples: [{id, source, rate, frames, channels, filename, importedAt}]}`.
 *     Its string `source` values name the blobs (the core's literal blob refs), so they stay while the project keeps
 *     the record. The key is bookkeeping (undo never drops an import: core-data-undo-ledger.ts).
 *   - A re-import of the same file is the core's cache hit: the same `source`, so the same id (`duplicate: true`).
 *   - D-688 (Steve: "A 'remove sample' command (Recommended)"): a record leaves the index only by an explicit remove
 *     (`remove_project_sample`, {@link removeFromCoreProject}), refused while a track or clip of the document uses it;
 *     the blob is then left to the core's GC (the app never deletes a package file). Nothing is dropped on its own.
 *
 * A project sample's id is `core-sample:<sha256>`. createSampleTrack places it with `audioClip.insert` naming the
 * blob (core-sample-tracks.ts), getSampleById answers it, add_sample_track takes it (core-sample-handlers.ts).
 *
 * S-871 P3a fit: fitSampleToScene fits it to the scene with the SAME bar fit a library sample gets on the legacy engine
 * (sample-bars-fit-service.ts, app-side WAV surgery + the bundled audio tool's stretch; no core analysis is needed), in
 * a scratch scope that reads no library row (D-488). The tempo inputs the v1 import keeps in the library row are kept in
 * this record instead, derived once at import from the SOURCE file (the v1 import's rules, sample-ingestion-service.ts):
 *   - `folderBpm`: the immediate parent folder's tempo label (`…/124/x.wav`, `…/110bpm/x.wav`), or null; only the
 *     number is kept, never the folder's name or path;
 *   - `bpm`: the v1 row's `bpm`: a path label (folder, else filename token) if any, else the audio tool's `analyze`
 *     reading rounded, else null.
 * A record from before these fields (absent, not null) is analysed at fit time from its blob (filename labels only).
 */

import { cutText } from '../../shared/cut-text';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import { PluginError, type PluginImportedSample, type PluginSampleFilter, type PluginSampleImportResult, type PluginSampleInfo } from '../../shared/types/plugin-sdk.types';
import { coreHostingKit as kit, type CoreHostingCall } from './core-plugin-hosting';
import { corePanelDataPort, type CorePanelDataCaller, type CorePanelDataPort } from './core-panel-data-port';
import { coreTracks, type CoreDocument } from './core-document';
import { activeCoreDocument } from './core-document-runtime';
import { currentCoreWrite } from './core-write-context';
import { getCurrentCoreProject } from './core-project-state';

/** The host's own namespace in the project's data (never a panel's). */
export const PROJECT_SAMPLES_OWNER = 'sas-app';
/** The data name of the project's imported-sample index (`sas-app/projectSamples`). */
export const PROJECT_SAMPLES_NAME = 'projectSamples';
import { ENGINE_SOUND_EXTENSIONS, READABLE_SOUNDS, soundFileForEngine } from './sound-file-for-engine';

export const PROJECT_SAMPLE_PREFIX = 'core-sample:';
/** One record is ~250 bytes: 2000 keep the value well under D27's 1 MiB. */
export const PROJECT_SAMPLES_MAX = 2000;
/** One import call takes at most this many files (a folder walk stops there and says so). */
export const IMPORT_FILES_MAX = 256;
/** What the core's decoder reads, and FLAC, which the app writes as a WAV for it. */
export const PROJECT_SAMPLE_FORMATS = ENGINE_SOUND_EXTENSIONS;
const FILENAME_MAX = 240;

export interface CoreProjectSample {
  /** `core-sample:<sha256>`. */
  id: string;
  /** `audio/<sha256>.<ext>`: the blob in the package. */
  source: string;
  rate: number;
  frames: number;
  channels: number | null;
  filename: string;
  importedAt: string;
  /** S-871 P3a fit: the source folder's tempo label; undefined on a record from before the fit (never derived). */
  folderBpm?: number | null;
  /** S-871 P3a fit: the v1 row's `bpm` (path label, else the analysis rounded); undefined on an older record. */
  bpm?: number | null;
}

export interface CoreProjectImportResult extends PluginSampleImportResult {
  samples: PluginImportedSample[];
  /** The project records of every resolved file, in input order. */
  records: CoreProjectSample[];
  /** Per-file failures (`errors` says the same as `<path>: <why>`). */
  failed: Array<{ file: string; error: string; code?: string; retryable?: boolean }>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function isCoreProjectSampleId(id: unknown): id is string {
  return typeof id === 'string' && id.startsWith(PROJECT_SAMPLE_PREFIX) && id.length > PROJECT_SAMPLE_PREFIX.length;
}

const SOURCE_RE = /^audio\/([0-9a-f]{64})\.[A-Za-z0-9]{1,8}$/;

/** The id of an imported blob (`audio/<sha>.<ext>` -> `core-sample:<sha>`), or null for a source of another shape. */
export function projectSampleIdOf(source: string): string | null {
  const m = SOURCE_RE.exec(source);
  return m ? `${PROJECT_SAMPLE_PREFIX}${m[1]}` : null;
}

function tempoField(v: unknown): number | null | undefined {
  if (v === null) return null;
  return typeof v === 'number' && Number.isFinite(v) && v > 0 && v < 1000 ? v : undefined;
}

function parseRecord(raw: unknown): CoreProjectSample | null {
  if (!isRecord(raw)) return null;
  const { id, source, rate, frames, channels, filename, importedAt } = raw;
  const folderBpm = tempoField(raw.folderBpm);
  const bpm = tempoField(raw.bpm);
  if (typeof source !== 'string' || typeof id !== 'string' || projectSampleIdOf(source) !== id) return null;
  if (typeof rate !== 'number' || !Number.isInteger(rate) || rate <= 0) return null;
  if (typeof frames !== 'number' || !Number.isInteger(frames) || frames <= 0) return null;
  return {
    id,
    source,
    rate,
    frames,
    channels: typeof channels === 'number' ? channels : null,
    filename: typeof filename === 'string' ? filename : '',
    importedAt: typeof importedAt === 'string' ? importedAt : '',
    ...(folderBpm !== undefined ? { folderBpm } : {}),
    ...(bpm !== undefined ? { bpm } : {}),
  };
}

export function parseProjectSamples(raw: unknown): CoreProjectSample[] {
  const list = isRecord(raw) && Array.isArray(raw.samples) ? raw.samples : [];
  const out: CoreProjectSample[] = [];
  for (const r of list) {
    const p = parseRecord(r);
    if (p && !out.some((x) => x.id === p.id)) out.push(p);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// The index (the project's data value that pins the blobs)
// ---------------------------------------------------------------------------------------------------------------

function dataCaller(call: CoreHostingCall): CorePanelDataCaller {
  const w = currentCoreWrite();
  return {
    pluginId: PROJECT_SAMPLES_OWNER,
    actor: w?.actor ?? `plugin:${call.pluginId}`,
    ...(w?.group !== undefined ? { group: w.group } : {}),
    projectRef: call.projectRef,
  };
}

/** The project's imported samples (empty when none, or before the data storage is installed). */
export async function readCoreProjectSamples(call: CoreHostingCall): Promise<CoreProjectSample[]> {
  const port = corePanelDataPort();
  if (!port) return [];
  return parseProjectSamples(await port.get(dataCaller(call), { kind: 'project' }, PROJECT_SAMPLES_NAME));
}

export async function getCoreProjectSample(call: CoreHostingCall, id: string): Promise<CoreProjectSample | null> {
  if (!isCoreProjectSampleId(id)) return null;
  return (await readCoreProjectSamples(call)).find((s) => s.id === id) ?? null;
}

/** A blob of the open package as a path on disk (D27: `audio/<sha>.<ext>` is the file inside the package). */
export function projectSampleFilePath(rec: CoreProjectSample): string {
  const state = getCurrentCoreProject();
  return state ? path.join(state.path, rec.source) : '';
}

/** The SDK's sample info of a project sample: its tempo as the v1 row's (no key or category), `origin: 'import'`. */
export function projectSampleInfo(rec: CoreProjectSample): PluginSampleInfo {
  return {
    id: rec.id,
    filename: rec.filename,
    filePath: projectSampleFilePath(rec),
    category: null,
    bpm: rec.bpm ?? null,
    keyTonic: null,
    keyMode: null,
    durationSeconds: rec.rate > 0 ? rec.frames / rec.rate : null,
    fileSizeBytes: null,
    tags: null,
    ...(rec.importedAt ? { importedAt: rec.importedAt } : {}),
    origin: 'import',
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The tempo hints (S-871 P3a fit): the v1 import's rules, kept in the record
// ---------------------------------------------------------------------------------------------------------------

/** One file's analysis waits at most this long (the import goes on without a reading). */
export const ANALYZE_TIMEOUT_MS = 30_000;

/** The audio tool's tempo reading of a file (`analyze`), or null when it has none. A seam for tests. */
export type ProjectSampleAnalyzer = (filePath: string) => Promise<number | null>;

const defaultAnalyzer: ProjectSampleAnalyzer = async (filePath) => {
  try {
    const { extractAudioFeatures } = await import('./audio-feature-service');
    const r = await extractAudioFeatures(filePath, ANALYZE_TIMEOUT_MS);
    return r.success && r.features && Number.isFinite(r.features.bpm) && r.features.bpm > 0 ? r.features.bpm : null;
  } catch (err: unknown) {
    console.warn(`[CoreProjectSamples] the tempo analysis of ${path.basename(filePath)} failed: ${errText(err)}`);
    return null;
  }
};
let analyzer: ProjectSampleAnalyzer = defaultAnalyzer;

/** Test seam: replace the audio tool's tempo reading (null restores it). */
export function _setProjectSampleAnalyzerForTests(fn: ProjectSampleAnalyzer | null): void {
  analyzer = fn ?? defaultAnalyzer;
}

/**
 * The v1 import's tempo of a file (sample-ingestion-service.ts): a label on its path wins (the folder, else a filename
 * token), else the analysis rounded, else null. `labelPath` is where the labels are read (the source path at import;
 * an older record's filename), `audioPath` the file analysed.
 */
export async function projectSampleTempo(labelPath: string, audioPath: string): Promise<{ folderBpm: number | null; bpm: number | null }> {
  const { parseFolderBpm, parseLabeledBpm } = await import('../../shared/audio/loop-bpm-label');
  const folderBpm = parseFolderBpm(labelPath);
  const labeled = parseLabeledBpm(labelPath);
  if (labeled != null) return { folderBpm, bpm: labeled };
  const mir = await analyzer(audioPath);
  return { folderBpm, bpm: mir != null ? Math.round(mir) : null };
}

/**
 * The record's tempo hints for the fit: as kept, or (a record from before the fit) derived now from its blob and its
 * filename. Never written back (the index changes only on an import or a remove).
 */
export async function projectSampleTempoOf(rec: CoreProjectSample): Promise<{ folderBpm: number | null; bpm: number | null }> {
  if (rec.folderBpm !== undefined && rec.bpm !== undefined) return { folderBpm: rec.folderBpm, bpm: rec.bpm };
  return projectSampleTempo(rec.filename, projectSampleFilePath(rec));
}

/** Index writes one at a time (read, merge, write): two imports never drop each other's records. */
let indexChain: Promise<unknown> = Promise.resolve();

async function addToIndex(call: CoreHostingCall, method: string, recs: readonly CoreProjectSample[]): Promise<Set<string>> {
  const run = async (): Promise<Set<string>> => {
    const port = corePanelDataPort();
    // S-871 P3a fix: a storage that cannot confirm a write cannot keep an import (writeProjectSamplesIndex).
    if (!port || !port.setAccepted) throw new PluginError('NOT_IMPLEMENTED', `${method}: project data is not available on this project yet; nothing was kept`, { reason: 'NO_DATA_STORAGE' });
    const caller = dataCaller(call);
    const now = parseProjectSamples(await port.get(caller, { kind: 'project' }, PROJECT_SAMPLES_NAME));
    const known = new Set(now.map((s) => s.id));
    const added = recs.filter((r, i) => !known.has(r.id) && recs.findIndex((x) => x.id === r.id) === i);
    if (added.length === 0) return known;
    if (now.length + added.length > PROJECT_SAMPLES_MAX) {
      throw new PluginError('VALIDATION_ERROR', `${method}: this project already keeps ${now.length} imported samples (at most ${PROJECT_SAMPLES_MAX}); nothing more was kept`, { reason: 'PROJECT_SAMPLES_FULL', retryable: false });
    }
    await writeProjectSamplesIndex(port, caller, [...now, ...added]);
    return known;
  };
  return onIndexChain(run);
}

/**
 * The ONE writer of the index: the import's add and the remove (D-688) both write through it, so a change to how the
 * index is written changes both. S-871 P3a fix: the write is AWAITED (`setAccepted`), never queued: the index is the
 * blobs' only lease, so an import is answered as kept (and a remove as done) only once the core accepted the record (a
 * queued write that failed was a toast only, and the blob was trashed 24 h later). A storage that cannot confirm a
 * write is refused (callers check first, with their own words).
 */
async function writeProjectSamplesIndex(port: CorePanelDataPort, caller: CorePanelDataCaller, samples: readonly CoreProjectSample[]): Promise<void> {
  if (!port.setAccepted) throw new PluginError('NOT_IMPLEMENTED', 'project data cannot confirm a write on this project; the sample index was not changed', { reason: 'NO_DATA_STORAGE' });
  await port.setAccepted(caller, { kind: 'project' }, PROJECT_SAMPLES_NAME, { v: 1, samples: [...samples] });
}

/** Run an index read-merge-write after every earlier one (a failure never blocks the next). */
function onIndexChain<R>(run: () => Promise<R>): Promise<R> {
  const p = indexChain.then(run, run);
  indexChain = p.catch(() => undefined);
  return p;
}

// ---------------------------------------------------------------------------------------------------------------
// The remove (D-688, Steve: "A 'remove sample' command (Recommended)")
// ---------------------------------------------------------------------------------------------------------------

/** Where the open document still uses a project sample: a clip playing its blob, or a track recording it as its sample. */
export interface ProjectSampleUse {
  sceneId: string;
  sceneName: string;
  trackId: string;
  trackName: string;
  /** The clip that plays the blob; absent when the track only records the sample (`meta['app.sample']`, a fit). */
  clipId?: string;
}

/** Every use of a project sample in a document: a clip whose source is its blob, or a track whose sample record names it. */
export function projectSampleUses(doc: CoreDocument, rec: Pick<CoreProjectSample, 'id' | 'source'>): ProjectSampleUse[] {
  const out: ProjectSampleUse[] = [];
  for (const { track, scene } of coreTracks(doc.project)) {
    const at = { sceneId: scene.id, sceneName: scene.name, trackId: track.id, trackName: track.name };
    const clips = track.audioClips.filter((c) => c.source === rec.source);
    for (const c of clips) out.push({ ...at, clipId: c.id });
    const sample = track.meta['app.sample'];
    if (clips.length === 0 && isRecord(sample) && sample.sampleId === rec.id) out.push(at);
  }
  return out;
}

/**
 * Remove one imported sample from the project's index (D-688): an explicit act, never done on its own. Refused while
 * any track or clip of the open document uses it (`SAMPLE_IN_USE`, the uses named); the blob is then no longer kept
 * by the index and the core's GC trashes it after its grace like any unreferenced blob (this never deletes a file).
 * The check and the write run in the write lane and on the index chain, so no import or placement slips between them.
 */
export async function removeFromCoreProject(call: CoreHostingCall, method: string, id: string): Promise<CoreProjectSample> {
  if (!isCoreProjectSampleId(id)) {
    throw new PluginError('VALIDATION_ERROR', `${method}: '${id}' is not a sample of this project (its ids start with ${PROJECT_SAMPLE_PREFIX})`, { reason: 'NOT_A_PROJECT_SAMPLE', retryable: false });
  }
  return kit.hostingWrite(call, method, [id], () =>
    onIndexChain(async (): Promise<CoreProjectSample> => {
      const port = corePanelDataPort();
      if (!port || !port.setAccepted) throw new PluginError('NOT_IMPLEMENTED', `${method}: project data is not available on this project yet; nothing was removed`, { reason: 'NO_DATA_STORAGE' });
      const caller = dataCaller(call);
      const now = parseProjectSamples(await port.get(caller, { kind: 'project' }, PROJECT_SAMPLES_NAME));
      const rec = now.find((s) => s.id === id);
      if (!rec) throw new PluginError('FILE_NOT_FOUND', `${method}: this project holds no sample ${id}; nothing was removed`, { reason: 'SAMPLE_NOT_IN_PROJECT', retryable: false });
      const doc = activeCoreDocument()?.doc;
      if (!doc) throw new PluginError('ENGINE_ERROR', `${method}: the project document is not loaded yet; nothing was removed`, { reason: 'DOCUMENT_NOT_LOADED', retryable: true });
      const uses = projectSampleUses(doc, rec);
      if (uses.length > 0) {
        const named = uses.slice(0, 5).map((u) => `'${u.trackName}' in '${u.sceneName}'`).join(', ');
        throw new PluginError('VALIDATION_ERROR', `${method}: ${rec.filename || id} is still used by ${uses.length === 1 ? 'a track' : `${uses.length} tracks or clips`} (${named}${uses.length > 5 ? ', ...' : ''}); remove those first, nothing was removed`, { reason: 'SAMPLE_IN_USE', retryable: false, uses });
      }
      await writeProjectSamplesIndex(port, caller, now.filter((s) => s.id !== id));
      return rec;
    })
  );
}

// ---------------------------------------------------------------------------------------------------------------
// The import
// ---------------------------------------------------------------------------------------------------------------

function expandHome(p: string): string {
  return p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p;
}

function formatOk(p: string): boolean {
  return PROJECT_SAMPLE_FORMATS.includes(path.extname(p).toLowerCase());
}

/** A folder's audio files, depth first in name order, at most `max` (the rest is counted, never read). */
export async function audioFilesIn(dir: string, max: number = IMPORT_FILES_MAX): Promise<{ files: string[]; more: boolean }> {
  const files: string[] = [];
  let more = false;
  const walk = async (d: string): Promise<void> => {
    const entries = (await fsp.readdir(d, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (more) return;
      if (e.name.startsWith('.')) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile() && formatOk(p)) {
        if (files.length >= max) {
          more = true;
          return;
        }
        files.push(p);
      }
    }
  };
  await walk(dir);
  return { files, more };
}

/**
 * Import files into the open core project: each through `audio.import`, then ONE index write keeping every new blob.
 * Per-file refusals are collected, never thrown; a refusal of the whole call (no project, read-only, another project
 * open by then, the index full or unavailable) throws a PluginError.
 */
export async function importIntoCoreProject(call: CoreHostingCall, method: string, filePaths: readonly string[]): Promise<CoreProjectImportResult> {
  const out: CoreProjectImportResult = { imported: 0, skipped: 0, errors: [], samples: [], records: [], failed: [] };
  const failOne = (file: string, error: string, code?: string, retryable?: boolean): void => {
    out.failed.push({ file, error, ...(code !== undefined ? { code } : {}), ...(retryable !== undefined ? { retryable } : {}) });
    out.errors.push(`${file}: ${error}`);
  };
  if (filePaths.length > IMPORT_FILES_MAX) {
    throw new PluginError('VALIDATION_ERROR', `${method}: at most ${IMPORT_FILES_MAX} files per import (got ${filePaths.length}); import them in parts`, { reason: 'TOO_MANY_FILES', retryable: false });
  }
  const wanted: Array<{ given: string; file: string }> = [];
  for (const given of filePaths) {
    const file = expandHome(given);
    let isFile = false;
    try {
      isFile = fs.statSync(file).isFile();
    } catch {
      failOne(given, 'Audio file not found', 'FILE_NOT_FOUND');
      continue;
    }
    if (!isFile) failOne(given, 'not a file', 'NOT_A_FILE');
    else if (!formatOk(file)) failOne(given, `This kind of file cannot be read. ${READABLE_SOUNDS}.`, 'INVALID_FORMAT');
    else wanted.push({ given, file });
  }
  if (wanted.length === 0) return out;
  // S-871 P3a fix: no file is imported that the project could not keep (the blob would only wait for GC). First, before
  // any tempo read: a refused import reads nothing.
  if (!corePanelDataPort()?.setAccepted) throw new PluginError('NOT_IMPLEMENTED', `${method}: project data is not available on this project yet; nothing was imported`, { reason: 'NO_DATA_STORAGE' });
  // S-871 P3a fit: the v1 import's tempo of each file, read from the SOURCE (its path labels, else the audio tool),
  // before the write lane (an analysis never holds it).
  const tempos = new Map<string, { folderBpm: number | null; bpm: number | null }>();
  const readable: Array<{ given: string; file: string; sound: string }> = [];
  for (const one of wanted) {
    let sound: string;
    try {
      sound = await soundFileForEngine(one.file);
    } catch (err: unknown) {
      failOne(one.given, errText(err), 'AUDIO_FILE_UNREADABLE', false);
      continue;
    }
    readable.push({ ...one, sound });
    if (!tempos.has(one.file)) tempos.set(one.file, await projectSampleTempo(one.file, sound));
  }
  if (readable.length === 0) return out;
  return kit.hostingWrite(call, method, [filePaths.length], async (): Promise<CoreProjectImportResult> => {
    const got: Array<{ given: string; rec: CoreProjectSample }> = [];
    const at = new Date().toISOString();
    for (const { given, file, sound } of readable) {
      const r = await kit.facade(call, 'audio.import', { filePath: sound }, false);
      if (!r.ok) {
        const e = kit.coreFailure(`the new engine could not import ${path.basename(file)}`, r);
        failOne(given, e.message, r.errorCode, r.retryable);
        continue;
      }
      const d = r.data;
      const source = isRecord(d) && d.success === true && typeof d.source === 'string' ? d.source : null;
      const id = source ? projectSampleIdOf(source) : null;
      const rec = id
        ? parseRecord({ id, source, rate: isRecord(d) ? d.rate : null, frames: isRecord(d) ? d.frames : null, channels: isRecord(d) ? d.channels : null, filename: cutText(path.basename(file), FILENAME_MAX), importedAt: at, ...(tempos.get(file) ?? {}) })
        : null;
      if (!rec) {
        failOne(given, `the new engine answered no audio for ${path.basename(file)}${isRecord(d) && typeof d.error === 'string' ? `: ${d.error}` : ''}`, 'IMPORT_FAILED');
        continue;
      }
      got.push({ given, rec });
    }
    if (got.length === 0) return out;
    let known: Set<string>;
    try {
      known = await addToIndex(call, method, got.map((g) => g.rec));
    } catch (err: unknown) {
      if (err instanceof PluginError) throw err;
      throw new PluginError('ENGINE_ERROR', `${method}: the imported files could not be kept in the project: ${errText(err)}`);
    }
    for (const { given, rec } of got) {
      out.imported++;
      out.records.push(rec);
      out.samples.push({ id: rec.id, sourcePath: given, duplicate: known.has(rec.id) });
    }
    return out;
  });
}

/** The project's own call for tools (no panel): the host's namespace, the open project. */
export function projectSamplesToolCall(): CoreHostingCall {
  return { pluginId: PROJECT_SAMPLES_OWNER, activeSceneId: null, projectRef: getCurrentCoreProject()?.id ?? '' };
}

/** The open project's imported files as a tool's sample selector reads them. */
export async function projectSampleCandidates(): Promise<Array<{ id: string; filename: string; category: null; bpm: number | null; keyTonic: null; keyMode: null; tags: null }>> {
  const imported = await readCoreProjectSamples(projectSamplesToolCall());
  return imported.map(({ id, filename, bpm }) => ({ id, filename, category: null, bpm: bpm ?? null, keyTonic: null, keyMode: null, tags: null }));
}

/** The open project's imported files whose name holds these words, the newest last. Without words: all of them. */
export async function projectSamplesNamed(words: string): Promise<CoreProjectSample[]> {
  const wanted = words.trim().toLowerCase();
  if (!getCurrentCoreProject()) return [];
  return (await readCoreProjectSamples(projectSamplesToolCall())).filter(({ filename }) => filename.toLowerCase().includes(wanted));
}

/**
 * The open project's imported files as a panel lists them beside the library. They have a name and perhaps a tempo; a
 * question for a key or a category does not find them.
 */
export async function projectSamplesListed(filter: PluginSampleFilter = {}): Promise<PluginSampleInfo[]> {
  if (filter.key || filter.category) return [];
  const named = await projectSamplesNamed(filter.searchQuery ?? '');
  return named.filter(({ bpm }) => filter.bpm === undefined || bpm === filter.bpm).map(projectSampleInfo);
}

/** The id a sample tool works with: the one given, or that of the project's own file with this name. Undefined: ask the library. */
export async function sampleIdFor(sampleId: string | undefined, sampleName: string | undefined): Promise<string | undefined> {
  return sampleId ?? (sampleName ? (await projectSamplesNamed(sampleName)).at(-1)?.id : undefined);
}

/** Test seam: forget the index write chain. */
export function _resetCoreProjectSamplesForTests(): void {
  indexChain = Promise.resolve();
}
