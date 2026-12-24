/**
 * S-664: the arrangement pane's lane waveforms on a project of the engine core.
 *
 * The core keeps the layers' stems in the package (ADR 0008 D9 part 2): `arrangement/media.json` (schema
 * `sas-arrangement-media/1`, `crates/model/src/media.rs`) lists each registered product; a stem entry's
 * `roles.cyclic` is `stems/<sha>.wav`, one pass of the layer's loop (the same file the legacy cyclic stem is). This
 * module:
 *
 *   - reads media.json READ-ONLY (the core is its only writer) and keeps the stem entries of the app's recipe
 *     (`CORE_STEM_RECIPE`), by `(sceneId, trackId)`;
 *   - overlays the stems `renderCoreStems` registered in this session (media.json holds them only after the core's
 *     next commit; core-arrangement-transport.ts `coreSessionStemPaths`);
 *   - resolves each path against the package, refusing one that leaves it;
 *   - answers `arrangement:getPeaks` in the legacy shape (`{key, loopFrames, sampleRate, levels}`, or `{key, same:
 *     true}` for a key the renderer already holds), filtered to the arrangement document's variants' layers as the
 *     legacy controller filters them.
 *
 * The peaks cache goes in the machine's `<userData>/core-stem-peaks/<sha>.peaks` (the stem's content address),
 * NEVER inside the package: the app writes nothing there. Nothing here reads or writes the music DB.
 *
 * S-667 (S-664 red team): a stem is read only when its REAL path (symlinks resolved, the package root's too) is inside
 * the real package root, and only when its file name is a content address (`<64 hex>.wav`, as the core's `stems/`
 * store names every product); anything else is skipped, never hashed into a cache key. The first-time peaks of a
 * stem are computed in 65,536-frame chunks that yield to the event loop between chunks (stem-peaks.ts, shared with
 * the legacy path unchanged), so a long stem never stalls the main process (S-663: stalls read as a dead engine).
 */

import * as fs from 'fs';
import * as path from 'path';

import type { ArrangementPeaksReply, ArrangementPeaksRequest } from '../../../shared/types/arrangement-editor.types';
import { getConsistentUserDataPath } from '../../../shared/paths';
import { stemPeaks, stemPeaksKey } from './stem-peaks';

/** The index's path in the package and its schema (major 1). */
export const CORE_MEDIA_INDEX = 'arrangement/media.json';
export const CORE_MEDIA_SCHEMA_MAJOR = 'sas-arrangement-media/1';

/** Where the peaks of core stems are cached (the machine's, never the package's). */
export function coreStemPeaksDir(): string {
  return path.join(getConsistentUserDataPath(), 'core-stem-peaks');
}

/** A content-addressed stem file name (`<64 lower-case hex>.wav`). */
const STEM_NAME = /^([0-9a-f]{64})\.wav$/;

/**
 * A stem's sidecar, `<dir>/<sha>.peaks`, or null when its file name is not a content address (S-667: core stems
 * always are; anything else is refused, never keyed by a hash of its path).
 */
export function coreStemPeaksPath(stemPath: string, dir: string = coreStemPeaksDir()): string | null {
  const m = STEM_NAME.exec(path.basename(stemPath));
  return m ? path.join(dir, `${m[1] as string}.peaks`) : null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function placeKey(sceneId: string, trackId: string): string {
  return `${sceneId}\u0000${trackId}`;
}

/** A layer's files in the package: the round that loops, and the one that is drawn. */
export interface CoreMediaStem {
  looped: string;
  /** The first round of a layer that rings past its scene (`roles.cold`): the looped one has the ring in its first beats. */
  drawn: string;
}

/**
 * The stem entries of `recipe` in the package's media index: `sceneId\u0000trackId` -> its package-relative paths.
 * An absent, unreadable or foreign-schema index reads as none (the waveforms are drawing data only).
 */
export function readCoreMediaStems(packagePath: string, recipe: string): Map<string, CoreMediaStem> {
  const out = new Map<string, CoreMediaStem>();
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(packagePath, CORE_MEDIA_INDEX), 'utf8'));
  } catch {
    return out;
  }
  if (!isRecord(raw) || typeof raw.schema !== 'string') return out;
  // Major 1 only (`sas-arrangement-media/1` or a minor of it); another major is not read.
  if (raw.schema !== CORE_MEDIA_SCHEMA_MAJOR && !raw.schema.startsWith(`${CORE_MEDIA_SCHEMA_MAJOR}.`)) return out;
  if (!Array.isArray(raw.entries)) return out;
  for (const e of raw.entries) {
    if (!isRecord(e) || e.kind !== 'stem' || e.recipe !== recipe) continue;
    if (typeof e.sceneId !== 'string' || typeof e.trackId !== 'string') continue;
    const { cyclic, cold } = isRecord(e.roles) ? e.roles : ({} as Record<string, unknown>);
    if (typeof cyclic !== 'string' || cyclic.length === 0) continue;
    out.set(placeKey(e.sceneId, e.trackId), { looped: cyclic, drawn: typeof cold === 'string' && cold.length > 0 ? cold : cyclic });
  }
  return out;
}

/**
 * `rel`'s real path inside the package, or null when it leaves it (lexically, or through a symlink: S-667 resolves
 * both the package root and the stem with realpath and re-checks), or does not exist.
 */
export function resolveInPackage(packagePath: string, rel: string): string | null {
  const root = path.resolve(packagePath);
  const abs = path.resolve(root, rel);
  if (!abs.startsWith(root + path.sep)) return null;
  let realRoot: string;
  let realStem: string;
  try {
    realRoot = fs.realpathSync(root);
    realStem = fs.realpathSync(abs);
  } catch {
    return null;
  }
  return realStem.startsWith(realRoot + path.sep) ? realStem : null;
}

/** The arrangement document's variants, as far as the peaks filter reads them. */
interface PeaksDoc {
  variants?: Record<string, { sceneId?: unknown; layers?: Record<string, unknown> }>;
}

export interface CorePeaksInput {
  packagePath: string;
  recipe: string;
  /** The arrangement document (null: none yet, no peaks). */
  doc: unknown;
  /** The stems registered this session (`sceneId\u0000trackId` -> package path). */
  session: ReadonlyMap<string, string>;
  req: ArrangementPeaksRequest;
  /** Test seam: the sidecar folder. */
  sidecarDir?: string;
}

/** `arrangement:getPeaks` on a core project (the legacy controller's reply shape and filter). */
export async function coreArrangementPeaks(input: CorePeaksInput): Promise<ArrangementPeaksReply> {
  const doc = input.doc as PeaksDoc | null;
  if (!doc || !isRecord(doc.variants)) return { tracks: {} };
  const scenes = new Set<string>();
  const guests = new Set<string>();
  for (const v of Object.values(doc.variants)) {
    if (!isRecord(v)) continue;
    if (typeof v.sceneId === 'string') scenes.add(v.sceneId);
    if (isRecord(v.layers)) for (const trackId of Object.keys(v.layers)) guests.add(trackId);
  }
  const kept = readCoreMediaStems(input.packagePath, input.recipe);
  const stems = new Map([...kept].map(([k, { drawn }]) => [k, drawn]));
  for (const [k, p] of input.session) if (kept.get(k)?.looped !== p) stems.set(k, p);

  const only = input.req.trackIds ? new Set(input.req.trackIds) : null;
  const fine = input.req.fine === true;
  const tracks: ArrangementPeaksReply['tracks'] = {};
  for (const [k, rel] of stems) {
    const [sceneId, trackId] = k.split('\u0000') as [string, string];
    if (only && !only.has(trackId)) continue;
    if (!scenes.has(sceneId) && !guests.has(trackId)) continue;
    const stemPath = resolveInPackage(input.packagePath, rel);
    if (!stemPath) continue;
    const sidecar = coreStemPeaksPath(stemPath, input.sidecarDir);
    if (!sidecar) continue;
    const key = stemPeaksKey(stemPath, fine);
    if (!key) continue;
    if (input.req.have?.[trackId] === key) {
      tracks[trackId] = { key, same: true };
      continue;
    }
    const data = await stemPeaks(stemPath, sidecar);
    if (!data) continue;
    tracks[trackId] = {
      key,
      loopFrames: data.loopFrames,
      sampleRate: data.sampleRate,
      levels: fine ? data.levels : data.levels.filter((l) => l.samplesPerPeak >= 64),
    };
  }
  return { tracks };
}

/** The open core project's peaks (the IPC door): its package, its arrangement, this session's stems. */
export async function coreIpcPeaks(req: ArrangementPeaksRequest): Promise<ArrangementPeaksReply> {
  const { getCurrentCoreProject } = await import('../core-project-state');
  const state = getCurrentCoreProject();
  if (!state) return { tracks: {} };
  const { readCoreArrangement } = await import('../core-arrangement-doc');
  const read = await readCoreArrangement();
  if (!read.ok) return { tracks: {} };
  const { CORE_STEM_RECIPE, coreSessionStemPaths } = await import('../core-arrangement-transport');
  return coreArrangementPeaks({ packagePath: state.path, recipe: CORE_STEM_RECIPE, doc: read.data.doc, session: coreSessionStemPaths(state.id), req });
}
