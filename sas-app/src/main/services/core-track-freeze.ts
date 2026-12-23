/**
 * S-578 (part of S-503; ADR 0006 amendment FZ1-FZ3, sas-engine-core `s578-freeze`): track freeze on a project of the
 * engine core. track-freeze-service.ts forks here when a core project is open; a legacy-engine project never reaches this
 * module (D-418).
 *
 * Freeze, on the core:
 *   1. the stem is `scene.renderOnly` with the app's recipe (fader-neutral, bit-honest, trimmed to -0.3 dBFS), with a
 *      `cancelToken` (`cancelCoreFreezeRender`), under the app's render lock;
 *   2. ONE `track.freezeSwap {trackId, filePath, gainDb, meta}`: the core imports the stem into the package, removes
 *      the track's audio clips, inserts the stem, disables every enabled slot and writes the freeze record, as ONE
 *      intent (one log line, one undo step, all or nothing: H1 and H2 closed).
 * Unfreeze is ONE `track.unfreezeSwap {trackId, keepDisabled, meta}`: the stem out, the chain back on except the slots
 * the user had bypassed before the freeze, the record removed.
 *
 * The record lives in the DOCUMENT only (H3, D-452): track meta `app.freeze` = {freezeHash, wavSha, clipGainDb,
 * snapshot, frozenAt}. Every freeze state (frozen, stale, the UI's ❄) is derived from the document, so an undo, a
 * redo, a reopen or a copied package carries it with the stem and the chain. On a core project this module writes NO
 * music-DB row (no `track_freezes`, nothing else) and copies nothing into `userData/audio/<project>/frozen/`; it
 * never imports the music database at all.
 *
 *   - `snapshot` is small (a meta value is at most 1 KiB): the slots the freeze turned off (`disabled`, the
 *     freezeSwap reply), or, when that list would not fit, the slots that were already off before it (`bypassed`).
 *     The plugin states need no snapshot: a disabled slot keeps its state in the document.
 *   - `freezeHash` names its parts (`c1-<role>-<chain>-<midi>-<tempo>`, 8 hex each), so staleness can say what moved.
 *     A slot's `stateRef` is part of the chain's (a stored state that changed reads stale); a plugin's own editor the
 *     document cannot see is what `force` re-renders.
 *
 * A sound edit of a frozen track (doc 12 R14): the edit is checked and written first; only after it succeeded is the
 * freeze lifted (`liftCoreFreezeAfterEdit`), in the same write context, so the edit and the unfreeze are one undo
 * step. The legacy pre-write gate (`autoUnfreezeForSoundEdit`) answers "nothing to lift" on a core project.
 */

import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { BridgeResult } from '../../audio-engine/bridge-interface';
import type { PerformanceDeckRenderOptions } from '../../audio-engine/engine-client';
import { activeCoreDocument, peekCoreDocumentStore } from './core-document-runtime';
import { coreTracks, findCoreTrack, type CoreAudioClip, type CoreDocument, type CoreScene, type CoreSlot, type CoreTrack } from './core-document';
import { getCurrentCoreProject, isCoreProjectClosing, isCoreProjectOpen } from './core-project-state';
import { coreWriteFailure, readOnlyRefusal, type CoreIntent, type CoreWriteResult } from './core-intents';
import { awaitCoreSeq, coreWriteContextFor, coreWriteOptions, currentCoreWrite, resyncIfUncertain, runInCoreWrite, submitCoreIntents } from './core-write-context';
import { inCoreWriteLane } from './core-intent-inflight';
import { getCurrentExecuteContext, getCurrentUserIntent } from './execute-context';
import { coreTrackRole, metaPatchIntent, metaValueBytes, META_VALUE_MAX_BYTES } from './core-meta';
import type { Actor } from '../../shared/types/actor';
import { V1_FREEZE_HASH } from './convert/freeze-carry';
import type { TrackFreezeState } from '../../shared/types/plugin-sdk.types';
import { nameCorePanelEdit } from './core-step-labels';
import { parseRenderPluginNotices, UNRESOLVED_PLUGIN_CODES, type CoreRenderPluginNotice } from './core-playback-notices';

/** The track meta key that holds the freeze record (ADR 0006 amendment FZ3). */
export const CORE_FREEZE_META_KEY = 'app.freeze';

/**
 * S-914 (P0, data loss): the audio clips a freeze replaced, as the document held them (full objects: id, source,
 * offsets, gain, meta). The core's `track.freezeSwap` removes every audio clip of the track and `track.unfreezeSwap`
 * removes them again without putting any back, so on an audio-clip track (a loop with an effect at chain[0]) the
 * user's clip was gone after a freeze and unfreeze (Steve, brostep, 2026-11-25). Every freeze this app makes writes it
 * (`[]` when the track had none); an unfreeze puts them back in the same intent. Its own meta key (1 KiB), so the
 * freeze record keeps its room.
 */
export const CORE_FREEZE_CLIPS_META_KEY = 'app.freezeClips';

/** The replaced clips of a freeze, or null: no list (a freeze made before S-914, or one this app cannot read). */
export function coreFreezeClipsOf(track: CoreTrack): CoreAudioClip[] | null {
  const v = track.meta[CORE_FREEZE_CLIPS_META_KEY];
  if (!Array.isArray(v)) return null;
  const out: CoreAudioClip[] = [];
  for (const c of v) {
    if (!isRecord(c) || typeof c.id !== 'string' || typeof c.source !== 'string') return null;
    for (const k of ['rate', 'startFrames', 'offsetFrames', 'lengthFrames', 'gainDb'] as const) if (typeof c[k] !== 'number' || !Number.isFinite(c[k])) return null;
    out.push(c as unknown as CoreAudioClip);
  }
  return out;
}

/** A clip as the core's `audioClip.insert` takes it (and as the freeze keeps it): every field, `meta` `{}` when none. */
function clipValue(c: CoreAudioClip): Record<string, unknown> {
  return { id: c.id, source: c.source, rate: c.rate, startFrames: c.startFrames, offsetFrames: c.offsetFrames, lengthFrames: c.lengthFrames, gainDb: c.gainDb, meta: c.meta ?? {} };
}

/** The words of a freeze that would not keep the track's audio clips (S-914): nothing is frozen. */
function clipsDoNotFit(label: string, n: number): CoreFreezeError {
  return new CoreFreezeError(
    'engine_error',
    `"${label}" has ${n} audio clip${n === 1 ? '' : 's'}, more than a freeze can keep to put back when it is unfrozen; nothing was frozen (its clips are as they were)`,
    { reason: 'FREEZE_CLIPS_DO_NOT_FIT', clips: n }
  );
}

/** The hash's version prefix (a new part list gets a new prefix; an old record then reads stale, never fresh). */
const HASH_VERSION = 'c1';
// The fourth part is the hash of the four timing values (tempo, length, meter, rate). The names are not in the hash.
const HASH_PARTS = ['role', 'chain', 'midi', 'timing'] as const;
type HashPart = (typeof HASH_PARTS)[number];
/**
 * Why a freeze is stale. `timing` is a freeze whose record does not say which of the four timing values it was made
 * at (every freeze before 2026-12-22, and a record too long to carry them): one of them moved, it cannot say which.
 * A record that carries them names the one that moved: `tempo`, `length` (the scene's bars), `meter`, `rate`.
 */
export type FreezeStaleReason = HashPart | 'tempo' | 'length' | 'meter' | 'rate';

/** The render's RPC bound is the mixin's (60 s); the app's render lock waits at most this long. */
const RENDER_LOCK_TIMEOUT_MS = 10 * 60 * 1000;
/** A stem at or under this peak, for a track with notes, is silence (the legacy belt). */
const SILENT_STEM_DB = -90;

export type CoreFreezeSnapshot = { disabled: string[] } | { bypassed: string[] };

export interface CoreFreezeRecord {
  freezeHash: string;
  wavSha: string;
  clipGainDb: number;
  snapshot: CoreFreezeSnapshot;
  frozenAt: string;
  /**
   * The four timing values this freeze was rendered at, beside the hash that covers them, so a stale freeze can name
   * the one that moved. Written by every freeze this app makes since 2026-12-22; absent on older records, on carried
   * ones until they are re-based, and when the record would not fit with it.
   */
  timing?: CoreFreezeTempo;
  /**
   * S-677 / D-527: a freeze the copy converter carried whose chain an unfreeze cannot fully restore (a plugin's state
   * not carried, or a plugin the new engine cannot load): the slot ids, or `true` when they did not fit the record.
   * Written by stage B only; absent on every freeze this app makes.
   */
  unrestorable?: string[] | true;
}

/** The typed failure of this module (track-freeze-service.ts rethrows it as its `TrackFreezeError`). */
export class CoreFreezeError extends Error {
  constructor(
    public readonly code:
      | 'track_not_found'
      | 'transition_unsupported'
      | 'not_frozen'
      | 'render_failed'
      | 'playback_active'
      | 'engine_error'
      | 'rollback_failed'
      | 'no_project',
    message: string,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'CoreFreezeError';
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The engine seam
// ---------------------------------------------------------------------------------------------------------------

/** The shared engine's methods this module calls (the core serves them; the tests fake them). */
export interface CoreFreezeEngine {
  sceneRenderOnly(sceneId: string, options?: PerformanceDeckRenderOptions): Promise<BridgeResult<unknown>>;
  sceneRenderCancel(cancelToken: string): Promise<BridgeResult<unknown>>;
  coreHostingCall(method: string, params: Record<string, unknown>): Promise<BridgeResult<unknown>>;
}

export interface CoreFreezeDeps {
  engine(): Promise<CoreFreezeEngine>;
  /** Stop every deck before the swap (the core deck wire); throws when it cannot. */
  stopPlayback(): Promise<void>;
  /** The app's render lock around the render (deck starts refused meanwhile). */
  withRenderLock<T>(fn: () => Promise<T>): Promise<T>;
  /** The ❄ push to the renderer (and the main-process listeners). */
  notify(payload: { trackId: string; frozen: boolean }): Promise<void>;
  /** sha-256 of a file, hex. */
  sha256(file: string): Promise<string>;
  /** Whether a file exists (the previous stem in the package, for a failed re-render's rollback). */
  fileExists(file: string): boolean;
  now(): Date;
}

async function defaultEngine(): Promise<CoreFreezeEngine> {
  const { getSharedEngine } = await import('../../audio-engine/engine-client');
  return getSharedEngine();
}

async function defaultStopPlayback(): Promise<void> {
  const { coreDeckStopAll } = await import('./core-deck-play');
  const r = await coreDeckStopAll();
  if (!r.success) throw new CoreFreezeError('playback_active', `Playback could not be stopped: ${r.error ?? 'the new engine did not stop the decks'}`);
}

async function defaultWithRenderLock<T>(fn: () => Promise<T>): Promise<T> {
  const { getTransitionRenderLock } = await import('./transition-render-lock');
  let lock: ReturnType<typeof getTransitionRenderLock> | null = null;
  try {
    lock = getTransitionRenderLock();
  } catch {
    lock = null; // not configured (a test, a headless start): render without the app's lock
  }
  return lock ? lock.withLock(() => fn(), { kind: 'track-freeze', timeoutMs: RENDER_LOCK_TIMEOUT_MS }) : fn();
}

async function defaultNotify(payload: { trackId: string; frozen: boolean }): Promise<void> {
  const { notifyFreezeTrackChanged } = await import('./freeze-change-notify');
  await notifyFreezeTrackChanged(payload);
}

function defaultSha256(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    const s = fs.createReadStream(file);
    s.on('data', (c) => h.update(c));
    s.on('error', reject);
    s.on('end', () => resolve(h.digest('hex')));
  });
}

const DEFAULT_DEPS: CoreFreezeDeps = {
  engine: defaultEngine,
  stopPlayback: defaultStopPlayback,
  withRenderLock: defaultWithRenderLock,
  notify: defaultNotify,
  sha256: defaultSha256,
  fileExists: (file: string): boolean => fs.existsSync(file),
  now: () => new Date(),
};

let deps: CoreFreezeDeps = DEFAULT_DEPS;

/** Test seam: replace some dependencies (null: the defaults). */
export function _setCoreFreezeDepsForTests(next: Partial<CoreFreezeDeps> | null): void {
  deps = next ? { ...DEFAULT_DEPS, ...next } : DEFAULT_DEPS;
}

// ---------------------------------------------------------------------------------------------------------------
// The record, read from the document
// ---------------------------------------------------------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function strings(v: unknown): string[] | null {
  return Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : null;
}

/** The track's freeze record, or null (absent, or a value this app cannot read: then the track reads live). */
export function coreFreezeRecordOf(track: CoreTrack): CoreFreezeRecord | null {
  const v = track.meta[CORE_FREEZE_META_KEY];
  if (!isRecord(v)) return null;
  const { freezeHash, wavSha, clipGainDb, frozenAt, snapshot } = v;
  if (typeof freezeHash !== 'string' || typeof wavSha !== 'string' || typeof frozenAt !== 'string') return null;
  if (typeof clipGainDb !== 'number' || !Number.isFinite(clipGainDb)) return null;
  if (!isRecord(snapshot)) return null;
  const disabled = strings(snapshot.disabled);
  const bypassed = strings(snapshot.bypassed);
  const snap: CoreFreezeSnapshot | null = disabled ? { disabled } : bypassed ? { bypassed } : null;
  if (!snap) return null;
  const u = v.unrestorable;
  const unrestorable = u === true ? true : strings(u);
  const timing = timingOf(v.timing);
  return { freezeHash, wavSha, clipGainDb, frozenAt, snapshot: snap, ...(timing ? { timing } : {}), ...(unrestorable && (unrestorable === true || unrestorable.length > 0) ? { unrestorable } : {}) };
}

/** A record's timing values, in the order they are hashed in; null when any is missing or not a number. */
function timingOf(v: unknown): CoreFreezeTempo | null {
  if (!isRecord(v)) return null;
  const { bpm, bars, num, den, sampleRate } = v;
  if (typeof bpm !== 'number' || typeof bars !== 'number' || typeof num !== 'number' || typeof den !== 'number') return null;
  if (sampleRate !== null && typeof sampleRate !== 'number') return null;
  return { bpm, bars, num, den, sampleRate };
}

/**
 * S-677 (mgmt ruling; red team M1): a record carrying the copy converter's marker hash (`convert.freeze` with
 * {@link V1_FREEZE_HASH}) is an IMPORTED BASELINE: the frozen audio is the album's truth (D-452), so it reads frozen
 * and current, nothing re-renders or unfreezes it on its account, and its hash is re-based to this app's form at the
 * project's first open WITHOUT a render ({@link rebaselineImportedCoreFreezes}). Keyed on the marker exactly, never on
 * "not this version": a hash of another app version still reads stale (staleReasonsOf).
 */
export function isImportedFreezeBaseline(rec: CoreFreezeRecord): boolean {
  return rec.freezeHash === V1_FREEZE_HASH;
}

/** A slot's plugin as the user knows it: the app's load record, else the VST3 name in its identifier, else the id. */
function slotLabel(track: CoreTrack, slot: CoreSlot): string {
  const rec = (track.meta['app.plugins'] as Record<string, { name?: unknown }> | undefined)?.[slot.id];
  if (rec && typeof rec.name === 'string' && rec.name !== '') return rec.name;
  const ident = typeof slot.fields.identifier === 'string' ? slot.fields.identifier : '';
  const m = /^VST3-(.+)-[0-9a-f]{8}-[0-9a-f]{8}$/i.exec(ident);
  if (m && m[1]) return m[1];
  return ident || slot.type || 'a plugin';
}

/** The words and remedy when an edit would lift a freeze that cannot be fully restored (D-527), or null. */
export interface UnrestorableRefusal {
  message: string;
  remediation: string;
  plugins: string[];
}

/**
 * S-677 / D-527 (mgmt ruling): an edit-driven lift (R14) of a converted freeze flagged unrestorable is refused BEFORE
 * the edit; only an explicit unfreeze lifts it. A fully restorable freeze (no flag) lifts as in v1. Null: allowed.
 */
export function unrestorableEditRefusal(track: CoreTrack, editLabel: string): UnrestorableRefusal | null {
  const rec = coreFreezeRecordOf(track);
  if (!rec?.unrestorable) return null;
  const ids = rec.unrestorable === true ? null : new Set(rec.unrestorable);
  const plugins = ids ? track.chain.filter((x: CoreSlot) => ids.has(x.id)).map((x: CoreSlot) => slotLabel(track, x)) : [];
  const which = plugins.length === 0 ? 'one of its plugins' : plugins.length === 1 ? (plugins[0] as string) : `${plugins.slice(0, -1).join(', ')} and ${plugins[plugins.length - 1] as string}`;
  const name = track.name || track.id;
  return {
    message: `${name} is frozen on its v1 sound and ${which} can't be fully restored; unfreeze it explicitly to ${editLabel}, which loses ${plugins.length > 1 ? "those plugins' original presets" : "that plugin's original preset"}.`,
    remediation: `Unfreeze "${name}" explicitly first (track_unfreeze, or the track's freeze toggle), then ${editLabel}.`,
    plugins,
  };
}

/** Is the track frozen in this document? (the record is the truth; it rides the swap's own intent) */
export function isCoreTrackFrozen(track: CoreTrack): boolean {
  return coreFreezeRecordOf(track) !== null;
}

/**
 * The slots an unfreeze keeps off: the ones that were off before the freeze, and stay off now. A slot the freeze
 * turned off comes back on; a slot added or switched on since (an edit while frozen) is left as it is.
 */
export function coreKeepDisabled(track: CoreTrack, rec: CoreFreezeRecord, alsoKeep: readonly string[] = []): string[] {
  const extra = new Set(alsoKeep);
  if ('disabled' in rec.snapshot) {
    const turnedOff = new Set(rec.snapshot.disabled);
    return track.chain.filter((s: CoreSlot) => extra.has(s.id) || (!turnedOff.has(s.id) && !s.enabled)).map((s: CoreSlot) => s.id);
  }
  const before = new Set(rec.snapshot.bypassed);
  return track.chain.filter((s: CoreSlot) => extra.has(s.id) || (before.has(s.id) && !s.enabled)).map((s: CoreSlot) => s.id);
}

// ---------------------------------------------------------------------------------------------------------------
// The freeze hash (from the document only)
// ---------------------------------------------------------------------------------------------------------------

function h8(v: unknown): string {
  return createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 8);
}

/**
 * A slot as its sound depends on it: everything but `enabled` (the freeze's own toggle). The `stateRef` (the stored
 * state's blob) is part of it (mgmt review): a state change around the wrappers must read stale.
 */
function slotSound(s: CoreSlot): unknown {
  const fields: Record<string, unknown> = {};
  for (const k of Object.keys(s.fields).sort()) if (k !== 'enabled') fields[k] = s.fields[k];
  return { type: s.type, id: s.id, fields };
}

export interface CoreFreezeTempo {
  bpm: number;
  bars: number;
  num: number;
  den: number;
  sampleRate: number | null;
}

function tempoOf(doc: CoreDocument, scene: CoreScene, sampleRate: number | null): CoreFreezeTempo {
  return { bpm: doc.project.tempo, bars: scene.lengthBars, num: scene.meter.num, den: scene.meter.den, sampleRate };
}

/**
 * `c1-<role>-<chain>-<midi>-<tempo>`. `notes` null: the clip could not be read (its part then never matches).
 * Exported for the staleness tests, which write a record as a freeze would.
 */
export function freezeHashOf(track: CoreTrack, notes: unknown[] | null, tempo: CoreFreezeTempo): string {
  const parts: Record<HashPart, string> = {
    role: h8(coreTrackRole(track) ?? null),
    chain: h8(track.chain.map(slotSound)),
    midi: notes === null ? 'xxxxxxxx' : h8(notes),
    timing: h8(tempo),
  };
  return [HASH_VERSION, ...HASH_PARTS.map((p) => parts[p])].join('-');
}

/**
 * Which parts differ (`external-fx` / `instrument` are named `chain`); a hash of another version differs in all. A
 * moved timing part is named by its value when the record carries the values it was made at.
 */
function staleReasonsOf(rec: CoreFreezeRecord, current: string, now: CoreFreezeTempo): FreezeStaleReason[] {
  const a = rec.freezeHash.split('-');
  const b = current.split('-');
  if (a[0] !== HASH_VERSION || a.length !== HASH_PARTS.length + 1) return [...HASH_PARTS];
  const reasons: FreezeStaleReason[] = [];
  HASH_PARTS.forEach((part, i) => {
    const frozen = a[i + 1];
    if (frozen === b[i + 1] && b[i + 1] !== 'xxxxxxxx') return;
    if (part === 'timing') reasons.push(...timingReasons(rec.timing, frozen, now));
    else reasons.push(part);
  });
  return reasons;
}

/**
 * The timing values that moved since the freeze. The stored values count only while they are the ones the hash was
 * made of (a record edited by hand, or a number the document did not keep exactly, says nothing): then, and when no
 * value is stored, the answer is the unnamed `timing`.
 */
function timingReasons(was: CoreFreezeTempo | undefined, frozenPart: string | undefined, now: CoreFreezeTempo): FreezeStaleReason[] {
  if (!was || h8(was) !== frozenPart) return ['timing'];
  const named: FreezeStaleReason[] = [];
  if (was.bpm !== now.bpm) named.push('tempo');
  if (was.bars !== now.bars) named.push('length');
  if (was.num !== now.num || was.den !== now.den) named.push('meter');
  if (was.sampleRate !== now.sampleRate) named.push('rate');
  return named.length > 0 ? named : ['timing'];
}

type FreezeNote = { start: number; dur: number; pitch: number; vel: number };

async function trackNotes(track: CoreTrack): Promise<FreezeNote[] | null> {
  return (await notesOfTracks([track])).get(track.id) ?? null;
}

/** The notes of each track's clip, in the order they are hashed in, in ONE read; a track whose clip cannot be read is absent. */
async function notesOfTracks(tracks: readonly CoreTrack[]): Promise<Map<string, FreezeNote[]>> {
  const out = new Map<string, FreezeNote[]>();
  const store = peekCoreDocumentStore();
  const withClip = tracks.filter((t) => !!t.clipId);
  if (!store || withClip.length === 0) return out;
  const r = await store.getClips(withClip.map((t) => t.clipId));
  if (!r.ok) return out;
  for (const track of withClip) {
    const clip = r.data.find((c) => c.id === track.clipId);
    if (clip) out.set(track.id, [...clip.notes].sort((x, y) => x.start - y.start || x.pitch - y.pitch || x.dur - y.dur || x.vel - y.vel));
  }
  return out;
}

/**
 * The engine's rate, asked of the engine itself (S-638). The cache is not the truth on a core project: it can still
 * hold the legacy boot engine's rate (44.1 kHz) from before the swap to the core, or be cold. A freeze hashed that
 * stale rate, and the first render that re-asked the engine (an export, a preview) made every frozen track read stale
 * "tempo" (trial s638-r4/r5: record 44100, current 48000). The core renders at this rate.
 */
/** The engine's own answer (the core's rate), or null when it gave none (no cache, no fallback). */
async function engineRateNow(): Promise<number | null> {
  try {
    const { getSharedEngine } = await import('../../audio-engine/engine-client');
    const r = await (await getSharedEngine()).getEngineSampleRate();
    return r.ok && r.data && typeof r.data.sampleRate === 'number' && r.data.sampleRate > 0 ? r.data.sampleRate : null;
  } catch {
    return null;
  }
}

async function knownSampleRate(): Promise<number | null> {
  try {
    const { getEngineSampleRate } = await import('./engine-sample-rate');
    return await getEngineSampleRate();
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------------------------------------------

interface Place {
  doc: CoreDocument;
  track: CoreTrack;
  scene: CoreScene;
}

function placeOf(trackId: string): Place {
  const a = activeCoreDocument();
  if (!a) throw new CoreFreezeError('no_project', 'The project document is not loaded yet.');
  const place = findCoreTrack(a.doc.project, trackId);
  if (!place) throw new CoreFreezeError('track_not_found', `Track not found: ${trackId}`, { trackId });
  return { doc: a.doc, track: place.track, scene: place.scene };
}

function freezable(scene: CoreScene): boolean {
  return scene.kind.type !== 'transition';
}

/** `getTrackFreezeState` on a core project: derived from the document (the record, the hash recomputed). */
export async function coreTrackFreezeState(trackId: string): Promise<TrackFreezeState> {
  const { doc, track, scene } = placeOf(trackId);
  const rec = coreFreezeRecordOf(track);
  const base: TrackFreezeState = { frozen: false, stale: false, staleReasons: [], missingDeps: [], deps: [], latentFreshFreeze: false, freezable: freezable(scene) };
  if (!rec) return base;
  // S-677: an imported baseline is current until it is re-based (never stale, so never re-rendered for staleness)
  const reasons = isImportedFreezeBaseline(rec) ? [] : staleReasonsNow(rec, track, await trackNotes(track), tempoOf(doc, scene, await knownSampleRate()));
  return { ...base, frozen: true, stale: reasons.length > 0, staleReasons: reasons, frozenAt: rec.frozenAt, freezeId: `core-${rec.wavSha.slice(0, 12)}` };
}

/**
 * Part by part, never the whole hash at once: a part made while the clip could not be read matches nothing, not
 * even itself, so such a record reads stale until it is rendered again from notes that can be read.
 */
function staleReasonsNow(rec: CoreFreezeRecord, track: CoreTrack, notes: FreezeNote[] | null, now: CoreFreezeTempo): FreezeStaleReason[] {
  return staleReasonsOf(rec, freezeHashOf(track, notes, now), now);
}

/** A track's freeze mark as a track list carries it. */
export interface CoreFreezeMark {
  frozen: boolean;
  stale: boolean;
  /** Why it is stale (`FreezeStaleReason`s, as `track_freeze_state` answers them); empty when it is not. */
  staleReasons: string[];
}

/**
 * The freeze mark of every track of the document, whoever made the track: the same judgement as
 * `coreTrackFreezeState`, read-only, with one read of the frozen tracks' notes and one of the rate (none at all when
 * nothing is frozen).
 */
export async function coreFreezeMarks(doc: CoreDocument): Promise<Map<string, CoreFreezeMark>> {
  const marks = new Map<string, CoreFreezeMark>();
  const judged: Array<{ track: CoreTrack; scene: CoreScene; rec: CoreFreezeRecord }> = [];
  for (const { track, scene } of coreTracks(doc.project)) {
    const rec = coreFreezeRecordOf(track);
    if (!rec) marks.set(track.id, { frozen: false, stale: false, staleReasons: [] });
    else if (isImportedFreezeBaseline(rec)) marks.set(track.id, { frozen: true, stale: false, staleReasons: [] });
    else judged.push({ track, scene, rec });
  }
  if (judged.length === 0) return marks;
  const [notes, rate] = await Promise.all([notesOfTracks(judged.map((j) => j.track)), knownSampleRate()]);
  for (const { track, scene, rec } of judged) {
    const reasons = staleReasonsNow(rec, track, notes.get(track.id) ?? null, tempoOf(doc, scene, rate));
    marks.set(track.id, { frozen: true, stale: reasons.length > 0, staleReasons: reasons });
  }
  return marks;
}

/** The scene ❄ counts on a core project (`freeze:scene-states`, the legacy shape), from the document. */
export function coreSceneFreezeStates(): Record<string, { frozen: number; freezable: number }> {
  const a = activeCoreDocument();
  const out: Record<string, { frozen: number; freezable: number }> = {};
  if (!a) return out;
  for (const { track, scene } of coreTracks(a.doc.project)) {
    if (!freezable(scene)) continue;
    const s = (out[scene.id] ??= { frozen: 0, freezable: 0 });
    s.freezable += 1;
    if (isCoreTrackFrozen(track)) s.frozen += 1;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// The write context and the swap calls
// ---------------------------------------------------------------------------------------------------------------

function appActor(): Actor {
  return { participantId: 'app', kind: 'human', surface: 'ui', verified: true };
}

/**
 * Run `fn` in a core write context: the caller's when there is one (a tool's, a panel call's), else one of its own
 * (the execute context's actor or the app's, `plan:call-<intent>`: one undo step).
 */
export function inFreezeWrite<R>(fn: () => Promise<R>, actor?: Actor): Promise<R> {
  if (currentCoreWrite()) return fn();
  const exec = getCurrentExecuteContext();
  const user = getCurrentUserIntent();
  const ctx = coreWriteContextFor(actor ?? exec?.actor ?? appActor(), exec?.intentId ?? user?.intentId ?? randomUUID());
  return runInCoreWrite(ctx, fn);
}

function assertWritable(what: string): void {
  if (isCoreProjectClosing()) throw new CoreFreezeError('no_project', `${what}: the project is closing; nothing was written`);
  const ro = readOnlyRefusal<unknown>();
  if (ro && !ro.ok) throw new CoreFreezeError('engine_error', `${what}: ${ro.error}`, { coreCode: ro.errorCode });
}

/** A swap method in the write lane, with the context's actor and group; the store is waited on for its seq. */
async function swapCall(method: 'track.freezeSwap' | 'track.unfreezeSwap', params: Record<string, unknown>): Promise<CoreWriteResult<Record<string, unknown>>> {
  const engine = await deps.engine();
  const o = coreWriteOptions();
  let before = 0;
  const r = await inCoreWriteLane<Record<string, unknown>>(async () => {
    const store = peekCoreDocumentStore();
    before = Math.max(store?.getDocument()?.seq ?? 0, store?.getSeenSeq() ?? 0);
    const res = await engine.coreHostingCall(method, { ...params, actor: o.actor, ...(o.group !== undefined ? { group: o.group } : {}) });
    if (!res.ok) return coreWriteFailure<Record<string, unknown>>(res);
    return { ok: true, data: isRecord(res.data) ? res.data : {} };
  });
  if (r.ok && r.data.success === false) return { ok: false, errorCode: 'REFUSED', error: typeof r.data.error === 'string' ? r.data.error : `${method} was refused`, retryable: false };
  if (!r.ok) {
    await resyncIfUncertain(r);
    return r;
  }
  if (!(await awaitCoreSeq(before + 1))) {
    const store = peekCoreDocumentStore();
    if (store?.getDocument()) await store.resync().catch((): undefined => undefined);
  } else nameCorePanelEdit(before + 1, method);
  return r;
}

/**
 * The record as a meta value that fits (1 KiB): the `disabled` list, else the `bypassed` list. Exported for the tests
 * of what a record gives up when it is too long.
 */
export function coreFreezeRecordValue(full: Omit<CoreFreezeRecord, 'snapshot'>, disabled: readonly string[] | null, bypassed: readonly string[]): CoreFreezeRecord {
  // The timing values are the first thing a record that does not fit gives up: without them it still says "timing".
  const bare = { ...full };
  delete bare.timing;
  for (const base of full.timing ? [full, bare] : [bare]) {
    const a: CoreFreezeRecord = { ...base, snapshot: { disabled: [...(disabled ?? [])] } };
    const b: CoreFreezeRecord = { ...base, snapshot: { bypassed: [...bypassed] } };
    if (disabled !== null && metaValueBytes(a) <= META_VALUE_MAX_BYTES) return a;
    if (metaValueBytes(b) <= META_VALUE_MAX_BYTES) return b;
  }
  throw new CoreFreezeError('engine_error', `The freeze record would not fit in the track's 1 KiB (a chain of ${bypassed.length} bypassed slots); nothing was frozen`);
}

// ---------------------------------------------------------------------------------------------------------------
// Freeze
// ---------------------------------------------------------------------------------------------------------------

export interface CoreFreezeOptions {
  force?: boolean;
  /** The caller's actor when it is not the context's (a panel call: `plugin:<id>`). */
  actor?: Actor;
}

export interface CoreFreezeResult {
  state: TrackFreezeState;
  rendered: boolean;
  /** S-821: what the stem's render named (`CODE: words`: a built-in passed through, the track's audio not heard). */
  warnings?: string[];
}

/** In-flight freeze renders, by track: `cancelCoreFreezeRender` sends their `scene.renderCancel`. */
const renderTokens = new Map<string, string>();

/** Cancel the track's running freeze render (nothing is frozen; the track stays as it was). */
export async function cancelCoreFreezeRender(trackId: string): Promise<boolean> {
  const token = renderTokens.get(trackId);
  if (!token) return false;
  const r = await (await deps.engine()).sceneRenderCancel(token);
  return r.ok;
}

function recipe(scene: CoreScene, doc: CoreDocument, trackId: string, sampleRate: number | null, cancelToken: string): PerformanceDeckRenderOptions {
  return {
    trackIds: [trackId],
    neutralizePan: true,
    neutralizeVolume: true,
    // the core keeps the volume lane in a neutralizeVolume render (C++ parity); the stem must not (the lane stays live
    // on the frozen track's fader, so it would apply twice)
    dropVolumeLane: true,
    normaliseByRMS: false,
    peakLimitEnabled: false,
    trimToCeiling: true,
    peakLimitCeilingDb: -0.3,
    endAllowanceSeconds: 0,
    loopBars: scene.lengthBars,
    bpm: doc.project.tempo,
    timeSigNumerator: scene.meter.num,
    timeSigDenominator: scene.meter.den,
    ...(sampleRate !== null ? { sampleRate } : {}),
    cancelToken,
  };
}

interface RenderedStem {
  outputPath: string;
  clipGainDb: number;
  /** S-821: the reply's `pluginNotices` (a built-in passed through, the track's audio not heard), never a refusal. */
  notices: CoreRenderPluginNotice[];
}

async function renderStem(place: Place, label: string, hasNotes: boolean): Promise<RenderedStem> {
  const engine = await deps.engine();
  const token = `freeze-${place.track.id}-${randomUUID()}`;
  const sampleRate = await knownSampleRate();
  renderTokens.set(place.track.id, token);
  try {
    return await deps.withRenderLock(async () => {
      const r = await engine.sceneRenderOnly(place.scene.id, recipe(place.scene, place.doc, place.track.id, sampleRate, token));
      const d = isRecord(r.data) ? r.data : {};
      if (!r.ok || d.success !== true) {
        const cancelled = d.cancelled === true || d.errorCode === 'RENDER_CANCELLED' || r.errorCode === 'RENDER_CANCELLED';
        const why = r.error ?? (typeof d.errorMessage === 'string' ? d.errorMessage : typeof d.error === 'string' ? d.error : 'render failed');
        throw new CoreFreezeError('render_failed', cancelled ? `The freeze of "${label}" was cancelled; nothing was frozen.` : `Freeze render failed: ${why}`, {
          trackId: place.track.id,
          ...(cancelled ? { cancelled: true } : {}),
        });
      }
      const peakDb = d.peakDb;
      if (hasNotes && (typeof peakDb !== 'number' || !Number.isFinite(peakDb))) {
        throw new CoreFreezeError('render_failed', `Freeze of "${label}" refused: the render reported no peak level, so silence could not be ruled out. Nothing was frozen.`, { trackId: place.track.id, retryable: true });
      }
      if (hasNotes && typeof peakDb === 'number' && peakDb <= SILENT_STEM_DB) {
        throw new CoreFreezeError('render_failed', `The instrument on "${label}" made no sound for its notes. Is an instrument or patch loaded? Nothing was frozen.`, { trackId: place.track.id, peakDb, retryable: false, cause: 'no-sound' });
      }
      const trim = d.appliedTrimDb;
      if (typeof trim === 'number' && trim > 0) {
        throw new CoreFreezeError('render_failed', `Freeze render reported a positive trim (${trim} dB): refusing to install a mis-compensated stem.`, { trackId: place.track.id, appliedTrimDb: trim });
      }
      const outputPath = d.outputPath;
      if (typeof outputPath !== 'string' || outputPath.length === 0) throw new CoreFreezeError('render_failed', 'Freeze render failed: the new engine named no stem file', { trackId: place.track.id });
      console.log(`[CoreFreeze] "${label}": stem rendered, peak ${typeof peakDb === 'number' ? peakDb.toFixed(2) : '?'} dBFS, trim ${typeof trim === 'number' ? trim.toFixed(2) : 0} dB`);
      return { outputPath, clipGainDb: typeof trim === 'number' ? -trim : 0, notices: parseRenderPluginNotices(d.pluginNotices) };
    });
  } finally {
    if (renderTokens.get(place.track.id) === token) renderTokens.delete(place.track.id);
  }
}

/**
 * S-860c (D-860): a stem whose render passed a plugin through because this computer could not resolve it (the
 * reply's `pluginNotices` with a scan code) is refused, nothing frozen. The freeze hash is the document's alone
 * (`freezeHashOf`: role, chain, notes, tempo), so a dry stem frozen here would read fresh on a computer with the plugin
 * and be played there as the track's sound for good (the core's registered renders refuse the same, core #113).
 * A built-in passed through (S-821 `builtinNotRendered`) passes through on every computer: it still freezes.
 * Mutation (hand): return null here, and the S-860c test in core-track-freeze.s578 goes red.
 */
function unresolvedPluginRefusal(track: CoreTrack, label: string, notices: readonly CoreRenderPluginNotice[]): CoreFreezeError | null {
  const ids = [...new Set(notices.filter((n) => UNRESOLVED_PLUGIN_CODES.has(n.code ?? '')).map((n) => n.slotId))];
  if (ids.length === 0) return null;
  const plugins = [
    ...new Set(
      ids.map((id) => {
        const slot = track.chain.find((x: CoreSlot) => x.id === id);
        return slot ? `"${slotLabel(track, slot)}"` : 'a plugin';
      })
    ),
  ];
  const which = plugins.length === 1 ? (plugins[0] as string) : `${plugins.slice(0, -1).join(', ')} and ${plugins[plugins.length - 1] as string}`;
  const many = ids.length > 1;
  return new CoreFreezeError(
    'render_failed',
    `"${label}" wasn't frozen: ${which} ${many ? "aren't" : "isn't"} available on this computer, so the frozen sound would be missing ${many ? 'them' : 'it'}. Freeze it on a computer with ${many ? 'those plugins' : plugins[0] === 'a plugin' ? 'that plugin' : which}.`,
    { trackId: track.id, slotIds: ids, retryable: false, cause: 'plugin-unavailable' }
  );
}

/**
 * The stem among a frozen track's audio clips: the clip that plays the file its record names. None does: the stem is
 * gone, and no other clip is taken for it. With no record this app can read, the first (a freeze puts the stem there).
 * The engine's own unfreeze finds it the same way.
 */
function stemClipOf(track: CoreTrack): CoreAudioClip | undefined {
  const sha = coreFreezeRecordOf(track)?.wavSha;
  return sha ? track.audioClips.find((c) => path.posix.basename(c.source).split('.')[0] === sha) : track.audioClips[0];
}

/** The package path of the track's current stem (a re-render's rollback), or null. */
function stemFileOf(track: CoreTrack): string | null {
  const state = getCurrentCoreProject();
  const clip = stemClipOf(track);
  if (!state || !clip || !clip.source) return null;
  const file = path.isAbsolute(clip.source) ? clip.source : path.join(state.path, clip.source);
  return deps.fileExists(file) ? file : null;
}

/**
 * Freeze a track of the open core project. A fresh frozen track is a no-op (`rendered: false`) unless `force`; a
 * stale or forced re-freeze puts the live chain back first (one unfreeze swap), renders, and freezes again; if that
 * render fails, the previous stem goes back on (one freeze swap with the old record) and the error says so.
 */
export async function coreFreezeTrack(trackId: string, opts: CoreFreezeOptions = {}): Promise<CoreFreezeResult> {
  return inFreezeWrite(() => freezeOnce(trackId, opts), opts.actor);
}

async function freezeOnce(trackId: string, opts: CoreFreezeOptions): Promise<CoreFreezeResult> {
  assertWritable('freeze');
  const projectRef = getCurrentCoreProject()?.id;
  let place = placeOf(trackId);
  const label = place.track.name || trackId;
  if (!freezable(place.scene)) {
    throw new CoreFreezeError(
      'transition_unsupported',
      'Tracks in a TRANSITION scene cannot be frozen yet: transition fades are live volume automation, and a frozen stem would apply them twice. Freeze the source/target scenes instead.',
      { sceneId: place.scene.id }
    );
  }
  const existing = coreFreezeRecordOf(place.track);
  if (existing && !opts.force) {
    const state = await coreTrackFreezeState(trackId);
    if (!state.stale) return { state, rendered: false };
  }

  await deps.stopPlayback();

  // A frozen track renders its stem (the chain is off): put the live chain back first.
  const oldStem = existing ? stemFileOf(place.track) : null;
  if (existing) {
    // S-914: a freeze with no clip list on a track with no notes is the stem alone: re-rendering it would bake the
    // frozen render into the next one (and unfreeze would delete it); refused, nothing written.
    const refused = await preListAudioFreezeRefusal(place.track, existing);
    if (refused) throw refused;
    const keep = coreKeepDisabled(place.track, existing);
    const u = await thawWrite(place.track, keep);
    if (!u.ok) throw new CoreFreezeError('engine_error', `Re-freeze of "${label}": the live chain could not be put back first (${u.error}); the track stays frozen on its old stem`, { coreCode: u.errorCode });
    place = placeOf(trackId);
  }
  const notes = await trackNotes(place.track);
  const hasNotes = notes === null || notes.length > 0;
  const bypassed = place.track.chain.filter((s: CoreSlot) => !s.enabled).map((s: CoreSlot) => s.id);
  // S-914: the clips the swap will replace, kept with the freeze so the unfreeze puts them back (checked before the
  // render: a list that does not fit freezes nothing).
  const originals = place.track.audioClips.map(clipValue);
  if (metaValueBytes(originals) > META_VALUE_MAX_BYTES) {
    if (existing) await refreezeOldStem(trackId, existing, oldStem, label, clipsDoNotFit(label, originals.length), originals);
    throw clipsDoNotFit(label, originals.length);
  }
  const sampleRate = await knownSampleRate();
  const timing = tempoOf(place.doc, place.scene, sampleRate);
  const freezeHash = freezeHashOf(place.track, notes, timing);

  let stem: RenderedStem;
  let wavSha: string;
  try {
    stem = await renderStem(place, label, hasNotes);
    const unresolved = unresolvedPluginRefusal(place.track, label, stem.notices);
    if (unresolved) throw unresolved;
    wavSha = await deps.sha256(stem.outputPath);
  } catch (err: unknown) {
    if (existing) await refreezeOldStem(trackId, existing, oldStem, label, err, originals);
    throw err;
  }
  if (getCurrentCoreProject()?.id !== projectRef) throw new CoreFreezeError('no_project', 'The project changed while the freeze rendered; nothing was frozen');

  // The record's snapshot is the reply's `disabled` list; it is only known after the swap, so the record sent with
  // the swap holds what the app knows now (the slots off before it), and is exact either way (coreKeepDisabled).
  const base = { freezeHash, wavSha, clipGainDb: stem.clipGainDb, frozenAt: deps.now().toISOString(), timing };
  const enabledNow = place.track.chain.filter((s: CoreSlot) => s.enabled).map((s: CoreSlot) => s.id);
  const rec = coreFreezeRecordValue(base, enabledNow, bypassed);
  const r = await swapCall('track.freezeSwap', { trackId, filePath: stem.outputPath, gainDb: stem.clipGainDb, position: 0, meta: { set: { [CORE_FREEZE_META_KEY]: rec, [CORE_FREEZE_CLIPS_META_KEY]: originals } } });
  if (!r.ok) {
    const err = new CoreFreezeError('engine_error', `Failed to freeze "${label}": ${r.error}`, { coreCode: r.errorCode, ...(r.errorCode === 'RPC_TIMEOUT' || r.errorCode === 'UNCERTAIN' ? { maybeApplied: true } : {}) });
    if (existing && r.errorCode !== 'RPC_TIMEOUT' && r.errorCode !== 'UNCERTAIN') await refreezeOldStem(trackId, existing, oldStem, label, err, originals);
    throw err;
  }
  const disabled = strings(r.data.disabled);
  if (disabled && 'disabled' in rec.snapshot && disabled.join() !== rec.snapshot.disabled.join()) {
    // The core disabled another set than the app read (the chain moved under the swap): the record is still exact for
    // the unfreeze (it keeps off only what was off and is still off), so this is logged, not repaired.
    console.warn(`[CoreFreeze] "${label}": the swap disabled ${disabled.length} slot(s), the record lists ${rec.snapshot.disabled.length}`);
  }
  await deps.notify({ trackId, frozen: true });
  const { coreRenderNoticeWarnings } = await import('./core-scene-export');
  const warnings = await coreRenderNoticeWarnings(place.doc, stem.notices, 'freeze');
  return { state: await coreTrackFreezeState(trackId), rendered: true, ...(warnings.length > 0 ? { warnings } : {}) };
}

/**
 * A failed re-render: the previous stem (`oldStem`, its file in the package, read before the unfreeze swap) goes back
 * on with its record, or the error says the track is live now.
 */
async function refreezeOldStem(
  trackId: string,
  old: CoreFreezeRecord,
  oldStem: string | null,
  label: string,
  cause: unknown,
  originals: readonly Record<string, unknown>[]
): Promise<void> {
  const why = cause instanceof Error ? cause.message : String(cause);
  const say = (m: string): void => {
    if (cause instanceof Error) cause.message = m;
  };
  let place: Place;
  try {
    place = placeOf(trackId);
  } catch {
    return;
  }
  if (oldStem === null || !deps.fileExists(oldStem)) {
    say(`${why}. The track is live now (its chain is back on; the previous stem could not be found); freeze it again when the render works`);
    return;
  }
  const chain = place.track.chain;
  const rec = coreFreezeRecordValue(
    { freezeHash: old.freezeHash, wavSha: old.wavSha, clipGainDb: old.clipGainDb, frozenAt: old.frozenAt, ...(old.timing ? { timing: old.timing } : {}) },
    chain.filter((s: CoreSlot) => s.enabled).map((s: CoreSlot) => s.id),
    chain.filter((s: CoreSlot) => !s.enabled).map((s: CoreSlot) => s.id)
  );
  // S-914: the clips the unfreeze just put back go with the old stem's freeze again.
  const r = await swapCall('track.freezeSwap', { trackId, filePath: oldStem, gainDb: old.clipGainDb, position: 0, meta: { set: { [CORE_FREEZE_META_KEY]: rec, [CORE_FREEZE_CLIPS_META_KEY]: [...originals] } } });
  say(r.ok ? `${why}. "${label}" stays frozen on its previous stem` : `${why}. Putting the previous stem back also failed (${r.error}): "${label}" is live now`);
}

// ---------------------------------------------------------------------------------------------------------------
// Unfreeze
// ---------------------------------------------------------------------------------------------------------------

export interface CoreUnfreezeOptions {
  actor?: Actor;
  /** An edit lifted the freeze (R14): playback is not stopped (the swap is one intent), the toast names the edit. */
  editLabel?: string;
  /** Slots to keep off besides the ones the user had off before the freeze (an edit that just turned one off). */
  alsoKeepDisabled?: readonly string[];
}

/**
 * S-914: a frozen track's audio is only its stem when no clip list came with the freeze and the track plays no notes
 * of its own: a freeze made before S-914 of an audio-clip track. Its original clips were dropped by that freeze;
 * unfreezing would delete the frozen render too, the only audio left, so it is refused (nothing is written).
 */
async function preListAudioFreezeRefusal(track: CoreTrack, rec: CoreFreezeRecord): Promise<CoreFreezeError | null> {
  if (coreFreezeClipsOf(track) !== null || isImportedFreezeBaseline(rec)) return null;
  // A MIDI layer (the panels mark it; the copy converter carries it, and v1 froze synth tracks only): no clip to lose.
  if (track.meta['app.contentType'] === 'midi') return null;
  const notes = await trackNotes(track);
  if (notes !== null && notes.length > 0) return null;
  const label = track.name || track.id;
  return new CoreFreezeError(
    'engine_error',
    `"${label}" was frozen before S&S kept a frozen track's audio clips, so its original clip is not in the freeze; unfreezing would delete the frozen render, its only audio. Nothing was changed: keep it frozen, or undo back past the freeze to get the original clip`,
    { reason: 'FREEZE_CLIPS_UNKNOWN', trackId: track.id }
  );
}

/**
 * The unfreeze write: `track.unfreezeSwap` when the freeze replaced no clips and none came to the frozen track; else ONE batch that is that swap's
 * members (the stem out, the chain back on except `keep`, not dormant, the records removed) plus the replaced clips
 * put back where they were, exactly: all or nothing, one undo step, so a clip is never lost between two writes. Only the
 * stem goes: a clip added to the frozen track stays, behind the ones put back.
 */
async function thawWrite(track: CoreTrack, keep: readonly string[]): Promise<CoreWriteResult<Record<string, unknown>>> {
  const clips = coreFreezeClipsOf(track) ?? [];
  const stem = stemClipOf(track);
  const remove = [CORE_FREEZE_META_KEY, ...(track.meta[CORE_FREEZE_CLIPS_META_KEY] !== undefined ? [CORE_FREEZE_CLIPS_META_KEY] : [])];
  if (clips.length === 0 && track.audioClips.length === (stem ? 1 : 0)) return swapCall('track.unfreezeSwap', { trackId: track.id, keepDisabled: [...keep], meta: { remove } });
  const meta = metaPatchIntent({ kind: 'track', id: track.id }, {}, remove);
  if (!meta.ok) return { ok: false, errorCode: 'INVALID_PARAMS', error: meta.error, retryable: false };
  const kept = new Set(keep);
  const intents: CoreIntent[] = [
    ...(stem ? [{ command: 'audioClip.remove', params: { clipId: stem.id } } as CoreIntent] : []),
    ...track.chain.filter((s: CoreSlot) => s.enabled !== !kept.has(s.id)).map((s: CoreSlot): CoreIntent => ({ command: 'slot.setEnabled', params: { slotId: s.id, enabled: !kept.has(s.id) } })),
    { command: 'track.setDormant', params: { trackId: track.id, dormant: false } },
    ...clips.map((c, index): CoreIntent => ({ command: 'audioClip.insert', params: { trackId: track.id, index, clip: clipValue(c) } })),
    meta.intent,
  ];
  const r = await submitCoreIntents(intents);
  return r.ok ? { ok: true, data: { success: true, restoredClips: clips.length } } : r;
}

/** Unfreeze a track of the open core project: ONE `track.unfreezeSwap`, the record removed in the same intent. */
export async function coreUnfreezeTrack(trackId: string, opts: CoreUnfreezeOptions = {}): Promise<TrackFreezeState> {
  return inFreezeWrite(async () => {
    assertWritable('unfreeze');
    const { track } = placeOf(trackId);
    const rec = coreFreezeRecordOf(track);
    if (!rec) throw new CoreFreezeError('not_frozen', 'Track is not frozen', { trackId });
    if (opts.editLabel === undefined) await deps.stopPlayback();
    const refused = await preListAudioFreezeRefusal(track, rec);
    if (refused) throw refused;
    const keep = coreKeepDisabled(track, rec, opts.alsoKeepDisabled ?? []);
    const r = await thawWrite(track, keep);
    if (!r.ok) throw new CoreFreezeError('engine_error', `Failed to unfreeze "${track.name || trackId}": ${r.error}`, { coreCode: r.errorCode });
    await deps.notify({ trackId, frozen: false });
    return coreTrackFreezeState(trackId);
  }, opts.actor);
}

/**
 * R14: after a sound edit of a track SUCCEEDED, lift its freeze so the edit is audible. Runs in the caller's write
 * context (the edit and the unfreeze are one undo step). A track that is not frozen (or a document not held) is left
 * alone. An unfreeze that fails throws a CoreFreezeError (the edit landed; the track is still frozen, the message says
 * so): the callers turn it into a warning, never a failed edit.
 */
export async function liftCoreFreezeAfterEdit(trackId: string, editLabel: string, alsoKeepDisabled: readonly string[] = []): Promise<boolean> {
  if (!isCoreProjectOpen()) return false;
  const a = activeCoreDocument();
  const place = a ? findCoreTrack(a.doc.project, trackId) : null;
  if (!place || !isCoreTrackFrozen(place.track)) return false;
  // D-527 belt: the callers refuse such an edit before writing it; a lift that reaches here stays frozen
  const refusal = unrestorableEditRefusal(place.track, editLabel);
  if (refusal) throw new CoreFreezeError('engine_error', refusal.message, { reason: 'FREEZE_UNRESTORABLE', trackId, plugins: refusal.plugins, remediation: refusal.remediation });
  try {
    await coreUnfreezeTrack(trackId, { editLabel, alsoKeepDisabled });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new CoreFreezeError('engine_error', `The ${editLabel} was applied, but "${place.track.name || trackId}" is still frozen, so it is not audible yet: ${msg}. Unfreeze the track to hear it.`);
  }
  await notifyAutoUnfrozen(trackId, place.track.name || trackId, editLabel);
  return true;
}

async function notifyAutoUnfrozen(trackId: string, trackName: string, editLabel: string): Promise<void> {
  try {
    const { BrowserWindow } = await import('electron');
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send('freeze:auto-unfrozen', { trackId, trackName, editLabel });
  } catch {
    /* headless (tests): no window */
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The document watch: an undo, a redo, another client's write or a reopen moves the record; the ❄ follows
// ---------------------------------------------------------------------------------------------------------------

let watched: { projectId: string; frozen: Map<string, boolean> } | null = null;

/** S-677: the projects whose imported baselines were re-based this session (once per open: an undo of it stays undone). */
const rebased = new Set<string>();
let rebasing: Promise<number> | null = null;
/** S-677 (red team M2): a failed re-base is retried (and warned about) at most once per back-off, per project. */
const rebaseRetry = new Map<string, { at: number; backoffMs: number }>();
export const REBASE_RETRY_FIRST_MS = 30_000;
export const REBASE_RETRY_MAX_MS = 10 * 60_000;

/**
 * S-677: re-base every imported freeze baseline of the open project to this app's hash, as the document holds the
 * track now, in ONE meta write: no render, no swap, the stem and the chain untouched. Once per project per session; it
 * waits (and is retried on the next document change) while the engine gives no sample rate (a hash part) or a
 * track's notes cannot be read. Returns the records re-based.
 *
 * Undo (red team M2): the core keeps no off-stack write for an app client (only its own `core:open` / `core:deck`
 * lines are off the undo stack), so the re-base is ONE ordinary undo step, the first of the session. An undo of it puts
 * the converter's marker back: the track stays frozen and current (an imported baseline still), nothing renders or
 * unfreezes, and it is not re-based again until the next open (so the redo stack is never cleared under the user).
 */
export function rebaselineImportedCoreFreezes(): Promise<number> {
  if (!rebasing) rebasing = rebaseOnce().finally(() => (rebasing = null));
  return rebasing;
}

async function rebaseOnce(): Promise<number> {
  const a = activeCoreDocument();
  if (!a || rebased.has(a.state.id) || isCoreProjectClosing()) return 0;
  const retry = rebaseRetry.get(a.state.id);
  if (retry && deps.now().getTime() < retry.at) return 0;
  const ro = readOnlyRefusal<unknown>();
  if (ro && !ro.ok) return 0;
  // S-638 x S-677: the rate the engine answers NOW, never the cache (it can hold the legacy boot engine's) nor the
  // fallback: a re-base hashed with a guessed rate would read stale "tempo" at the next real read of the engine
  const sampleRate = await engineRateNow();
  if (sampleRate === null) return 0;
  const intents: CoreIntent[] = [];
  for (const { track, scene } of coreTracks(a.doc.project)) {
    const rec = coreFreezeRecordOf(track);
    if (!rec || !isImportedFreezeBaseline(rec)) continue;
    const timing = tempoOf(a.doc, scene, sampleRate);
    const freezeHash = freezeHashOf(track, await trackNotes(track), timing);
    if (freezeHash.includes('xxxxxxxx')) return 0; // the notes are not readable yet: the next document change retries
    // The re-based record carries the timing values it was hashed at, unless it would not fit with them.
    const named = metaPatchIntent({ kind: 'track', id: track.id }, { [CORE_FREEZE_META_KEY]: { ...rec, freezeHash, timing } });
    const p = named.ok ? named : metaPatchIntent({ kind: 'track', id: track.id }, { [CORE_FREEZE_META_KEY]: { ...rec, freezeHash } });
    if (p.ok) intents.push(p.intent);
    else console.warn(`[CoreFreeze] "${track.name}": the imported freeze could not be re-based (${p.error})`);
  }
  if (intents.length > 0) {
    const r = await inFreezeWrite(() => submitCoreIntents(intents));
    if (!r.ok) {
      const backoffMs = retry ? Math.min(retry.backoffMs * 2, REBASE_RETRY_MAX_MS) : REBASE_RETRY_FIRST_MS;
      rebaseRetry.set(a.state.id, { at: deps.now().getTime() + backoffMs, backoffMs });
      console.warn(`[CoreFreeze] imported freezes not re-based (${r.error}); they stay frozen and current; next try in ${Math.round(backoffMs / 1000)} s`);
      return 0;
    }
  }
  rebaseRetry.delete(a.state.id);
  rebased.add(a.state.id);
  return intents.length;
}

/**
 * Called on every adopted document change (core-document-runtime.ts relay): a track whose derived freeze state
 * flipped gets the ❄ push (`freeze:track-changed`), so every badge, drawer and scene count re-reads it. The first
 * document of a project only records the states.
 */
export async function noteCoreFreezeChanges(): Promise<void> {
  const a = activeCoreDocument();
  if (!a) {
    watched = null;
    return;
  }
  const now = new Map<string, boolean>();
  for (const { track } of coreTracks(a.doc.project)) now.set(track.id, isCoreTrackFrozen(track));
  const prev = watched?.projectId === a.state.id ? watched.frozen : null;
  watched = { projectId: a.state.id, frozen: now };
  // S-677: the first open of a converted project re-bases its imported freezes (a meta write; never a render)
  if (!rebased.has(a.state.id)) {
    void rebaselineImportedCoreFreezes().catch((err: unknown) => console.warn(`[CoreFreeze] re-base failed: ${err instanceof Error ? err.message : String(err)}`));
  }
  if (!prev) return;
  for (const [id, frozen] of now) {
    if ((prev.get(id) ?? false) !== frozen) await deps.notify({ trackId: id, frozen });
  }
}

/** Test seam. */
export function _resetCoreFreezeForTests(): void {
  watched = null;
  rebased.clear();
  rebaseRetry.clear();
  rebasing = null;
  renderTokens.clear();
  deps = DEFAULT_DEPS;
}
