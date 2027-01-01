/**
 * S-522 (D-403 parity first; sas-engine-core `parity-1` 01e82e6 + `parity-2` 3e6c031): a core project's arrangement
 * transport, its layer stems, its render job and the machine's output pair, over the methods the core now serves
 * in C++'s shapes.
 *
 *   - **Transport** (`arr_play.rs`): `arrangement.play {fromSeconds?, arrangementId?}` / `stop {returnToStart?}` /
 *     `setPosition {seconds}` / `getPosition` / `getState` / `setLoopRange {startFrame, endFrame} | {clear}` with the
 *     additive `arrangementId`. The core plans and cues the arrangement from its own document (no app-side build):
 *     the app names the project's ONE arrangement (`coreProjectArrangementId`) on every play and loop set, so the
 *     core never answers `ARRANGEMENT_EMPTY` for "nothing cued". It hands the output over itself (D-039) and sends
 *     `arrangementStateChanged` / `arrangementEnded`, which the engine-state manager already relays.
 *   - **Stems** (ADR 0008 D9 part 2): a layer plays only from a stem registered in the package's media index, made by
 *     `scene.renderOnly {sceneId, options: {trackIds: [trackId], ...}, register: {kind: 'stem', sceneId, trackId,
 *     recipe}}`. {@link renderCoreStems} registers the layers a cue reports missing or stale (`getState.missingStems`,
 *     `tracks[].stemFresh`). The core's freshness is its own basis (chain, scene, tempo, recipe, options, render law).
 *   - **Loops**: the core plays any range and keeps it across a reopen, in beats (S-632, l2-package f08ef08: KI-9 and
 *     KI-10 closed); an older core's `UNSUPPORTED` is shown in its own words. A seek with a loop set rolls in to it
 *     (`setPosition {rollIn: true}`, `capabilities.seekRollIn`: KI-12 closed), as the legacy path does (S-224).
 *   - **Render** (`arr_render.rs`, Family B): `arrangement.renderStart {outputs[]}` → `{jobId}`, polled with
 *     `renderStatus {jobId}` until `status` is no longer `running`; `renderCancel {jobId}`.
 *   - **Output** (`output.rs`, Family E): the core plays on one output pair. Routing to any other output is its
 *     `UNSUPPORTED` refusal; on a real device the reads and routes are `NOT_AVAILABLE` until T5.
 *
 * With no core project open nothing here runs.
 */

import type { BridgeResult } from '../../audio-engine/bridge-interface';
import type { ArrangementLoopRange, ArrangementRenderParams } from '../../audio-engine/arrangement-types';
import type { PerformanceDeckRenderOptions } from '../../audio-engine/engine-client';
import type { SceneRenderRegister } from '../../audio-engine/engine-mixins/performance-render';
import { activeCoreDocument, peekCoreDocumentStore } from './core-document-runtime';
import { getKnownEngineSampleRate } from './engine-sample-rate';
import { findCoreScene, findCoreTrack, type CoreDocument } from './core-document';
import { notPlayedCause, notPlayedWords, type NotPlayedCause } from './layers-not-played';
import { layerPace, noteLayerSeconds } from './core-arrangement-ahead';
import { CORE_ARRANGEMENT_ABSENCE_WORDS, coreProjectArrangementId, readCoreArrangement, songEndQn, type CoreArrangementAbsence } from './core-arrangement-doc';
import { PLAY_CANCELLED } from './play-cancelled';
import { toEveryPage, type Broadcast } from './arrangement-page-events';
import { parseFailedTreatments, type CoreFailedTreatment } from './core-treatment-notices';
import { layerIdOfTrackKey, layerTrackKey } from './arranger/arrangement-planner-keys';
import type { ProjectPlace } from './song-transition-files';
import { arrangementBusFxRef, parseRenderPluginNotices, PLUGIN_STATE_NOT_READ_CODE, type ArrangementBusFxRef, type CoreRenderPluginNotice } from './core-playback-notices';

// ---------------------------------------------------------------------------------------------------------------
// The engine seam
// ---------------------------------------------------------------------------------------------------------------

/** The shared engine's methods this module calls (the core serves them; the test fake implements them). */
export interface CoreTransportEngine {
  arrangementPlay(opts: { fromSeconds?: number; arrangementId?: string }): Promise<BridgeResult<unknown>>;
  arrangementStop(opts: { returnToStart?: boolean }): Promise<BridgeResult<unknown>>;
  arrangementSetPosition(seconds: number, opts?: { rollIn?: boolean }): Promise<BridgeResult<unknown>>;
  arrangementGetPosition(): Promise<BridgeResult<unknown>>;
  arrangementGetState(): Promise<BridgeResult<unknown>>;
  arrangementSetLoopRange(range: ArrangementLoopRange, arrangementId?: string): Promise<BridgeResult<unknown>>;
  arrangementSetLevelStreaming(enabled: boolean, intervalMs?: number): Promise<BridgeResult<unknown>>;
  arrangementSetHearWithout(sceneGains: boolean): Promise<BridgeResult<unknown>>;
  arrangementRenderStart(params: ArrangementRenderParams): Promise<BridgeResult<unknown>>;
  arrangementRenderStatus(jobId: string): Promise<BridgeResult<unknown>>;
  arrangementRenderCancel(jobId: string): Promise<BridgeResult<unknown>>;
  sceneRenderOnly(sceneId: string, options?: PerformanceDeckRenderOptions, register?: SceneRenderRegister): Promise<BridgeResult<unknown>>;
  testTone(frequency?: number, level?: number): Promise<{ success: boolean; trackId?: string; frequency?: number; level?: number; error?: string; errorCode?: string }>;
  listAudioDevices(): Promise<BridgeResult<unknown>>;
  getCurrentAudioDevice(): Promise<BridgeResult<unknown>>;
  setAudioOutputDevice(deviceId: string): Promise<BridgeResult<unknown>>;
  setTrackOutputDevice(trackId: string, deviceId: string): Promise<BridgeResult<unknown>>;
}

let engineOverride: CoreTransportEngine | null = null;

export async function coreTransportEngine(): Promise<CoreTransportEngine> {
  if (engineOverride) return engineOverride;
  const { getSharedEngine } = await import('../../audio-engine/engine-client');
  return getSharedEngine();
}

/** Test seam: route every call to `engine` (null: the shared engine). */
export function _setCoreTransportEngineForTests(engine: CoreTransportEngine | null): void {
  engineOverride = engine;
}

// ---------------------------------------------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------------------------------------------

export type CoreTransportResult<T> = { ok: true; data: T } | { ok: false; errorCode: string; error: string; retryable: boolean; details?: unknown };

/**
 * The core's codes a caller may simply retry (busy, stems still loading, a render or lock that ends by itself, and
 * S-761: a held play that was cancelled, `PLAY_CANCELLED`: retryable by code, since the core nests its `retryable`
 * under `details`; the agent's remediation still never retries it on its own, play-cancelled.ts).
 */
const RETRYABLE = new Set(['ENGINE_BUSY', 'SAMPLES_PENDING', 'RENDER_IN_PROGRESS', 'ARRANGEMENT_RENDER_LOCKED', 'RPC_TIMEOUT', PLAY_CANCELLED]);

function failOf(r: BridgeResult<unknown>, fallback: string): { ok: false; errorCode: string; error: string; retryable: boolean; details?: unknown } {
  const errorCode = r.errorCode ?? 'ENGINE_ERROR';
  return {
    ok: false,
    errorCode,
    error: (errorCode === 'STEMS_MISSING' ? refusedLayersWords(r.details) : null) ?? r.error ?? fallback,
    retryable: RETRYABLE.has(errorCode),
    ...(r.details !== undefined ? { details: r.details } : {}),
  };
}

/** Why a render was refused, by the cause that the engine names beside each layer (null: it names none). */
function refusedLayersWords(details: unknown): string | null {
  const named = (Array.isArray(details) ? details : []).map(rec).filter((r) => typeof r?.cause === 'string');
  if (named.length === 0) return null;
  const project = activeCoreDocument()?.doc.project;
  const words = notPlayedWords(named.flatMap((r) => {
    const cause = notPlayedCause(r?.cause);
    const trackId = layerIdOfTrackKey(String(r?.trackKey));
    return cause ? [{ cause, name: (project && findCoreTrack(project, trackId)?.track.name) ?? trackId }] : [];
  }), 'export');
  if (!words && named.some((r) => notPlayedCause(r?.cause))) return null; // an engine that refuses what others export says so itself
  return words ?? 'The sound of the arrangement has to be made again. Press Play in the Arranger, then try again.';
}

function rec(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function num(v: unknown, d = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : d;
}

function strOrNull(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

async function guarded<T>(fn: () => Promise<CoreTransportResult<T>>): Promise<CoreTransportResult<T>> {
  try {
    return await fn();
  } catch (err: unknown) {
    return { ok: false, errorCode: 'ENGINE_ERROR', error: err instanceof Error ? err.message : String(err), retryable: false };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The project's arrangement
// ---------------------------------------------------------------------------------------------------------------

export interface CoreArrangementTarget {
  projectId: string;
  arrangementId: string;
  doc: CoreDocument;
  /** The id in the package and its folder: what is kept beside the project is filed by them. */
  place?: ProjectPlace;
}

/** The open core project's ONE arrangement, or why there is none. */
export function coreArrangementTarget(): { ok: true; target: CoreArrangementTarget } | { ok: false; absence: CoreArrangementAbsence | 'not-loaded'; error: string } {
  const active = activeCoreDocument();
  if (!active) return { ok: false, absence: 'not-loaded', error: 'The project document is not loaded yet.' };
  const which = coreProjectArrangementId(active.doc);
  if (!which.ok) return { ok: false, absence: which.absence, error: CORE_ARRANGEMENT_ABSENCE_WORDS[which.absence] };
  return { ok: true, target: { projectId: active.state.id, arrangementId: which.arrangementId, doc: active.doc, place: { uuid: active.state.uuid, folder: active.state.path, known: active.state.identity?.state === 'ok' } } };
}

// ---------------------------------------------------------------------------------------------------------------
// getState / getPosition, read
// ---------------------------------------------------------------------------------------------------------------

export interface CoreArrangementTrackState {
  trackKey: string;
  sceneId: string;
  trackId: string;
  /** The planned bus key (`{sceneId}|{panel}`, or the bus id), or null for a layer played without a bus. */
  busKey: string | null;
  missingStem: boolean;
  stemFresh: boolean;
  /** Its row is silent in the Arranger, by its own Mute or another's Solo. */
  muted: boolean;
}

export interface CoreMissingStem {
  trackKey: string;
  sceneId: string;
  trackId: string;
  stemPath: string | null;
  /** This computer cannot play the layer, and a new render would not change that. */
  cause?: NotPlayedCause;
}

export interface CoreArrangementState {
  /** A plan is cued (the core has no build: `built` means "cued"). */
  built: boolean;
  arrangementId: string | null;
  planId: string | null;
  playing: boolean;
  owner: string;
  positionSeconds: number;
  /** The length the engine plays: to the end of the last ring. Where the song ends is {@link coreSongEndFrames}. */
  lengthSeconds: number;
  lengthFrames: number;
  /** Where the last section ends, on an engine that says it. */
  songFrames: number | null;
  sampleRate: number;
  loopRange: { startFrame: number; endFrame: number } | null;
  tracks: CoreArrangementTrackState[];
  missingStems: CoreMissingStem[];
  stemsLoading: boolean;
  renderLock: { held: boolean; holders: number };
  /** `capabilities.seekRollIn` (S-632): a seek with `rollIn` respects the loop (C++'s seekRespectingLoop). */
  seekRollIn: boolean;
  /** `capabilities.renderExcept`: a render's output can leave single layers of a bus out (`exceptTrackKeys`). */
  renderExcept: boolean;
  /** `capabilities.treatments`: the placed treatments this engine plays; an engine without the list plays bar loops only. */
  treatments: readonly string[];
  /** The placed treatments the cued arrangement plays without. */
  treatmentsFailed: CoreFailedTreatment[];
  /**
   * S-719 (core S-717): the bus effects the cued arrangement does not play: each enabled `buses[].fx` entry with
   * hosting `"notCompiled"` (the core hosts none yet; the bus plays without it), in bus and chain order.
   */
  busFx: ArrangementBusFxRef[];
}

/** A planned key `{sceneId}|{trackId}` (`arr_play.rs` `key2`) as its two ids. */
export function splitTrackKey(key: string): { sceneId: string; trackId: string } | null {
  const i = key.indexOf('|');
  if (i <= 0 || i === key.length - 1) return null;
  return { sceneId: key.slice(0, i), trackId: key.slice(i + 1) };
}

/** `arrangement.getState` as the app reads it (unknown fields ignored; a missing field reads as its empty value). */
export function parseCoreArrangementState(v: unknown): CoreArrangementState {
  const o = rec(v) ?? {};
  const planned = (Array.isArray(o.tracks) ? o.tracks : []).map(rec);
  const tracks: CoreArrangementTrackState[] = [];
  const layers = new Set(planned.map((r) => r?.trackKey));
  const noStem = new Set((Array.isArray(o.missingStems) ? o.missingStems : []).map((m) => rec(m)?.trackKey));
  for (const r of planned) {
    const played = r && typeof r.trackKey === 'string' ? r.trackKey : null;
    // A layer's placed treatments play on a track of their own, made from the layer's stem: no layer, and no stem to
    // render. A hit or riser that plays through its treatments alone is the layer they are made from; the engine does
    // not say whether its stem is up to date, only (in `missingStems`) that there is none.
    const key = played && layerTrackKey(played);
    const ids = key ? splitTrackKey(key) : null;
    if (!r || !key || !ids) continue;
    const treatments = key !== played;
    if (treatments && layers.has(key)) continue;
    tracks.push({ trackKey: key, ...ids, busKey: strOrNull(r.busKey), missingStem: r.missingStem === true || (treatments && noStem.has(key)), stemFresh: treatments || r.stemFresh === true, muted: r.muted === true });
  }
  const missingStems: CoreMissingStem[] = [];
  const seen = new Set<string>();
  for (const m of Array.isArray(o.missingStems) ? o.missingStems : []) {
    const r = rec(m);
    const key = r && typeof r.trackKey === 'string' ? layerTrackKey(r.trackKey) : null;
    const ids = key ? splitTrackKey(key) : null;
    if (!r || !key || !ids || seen.has(key)) continue;
    seen.add(key);
    const cause = notPlayedCause(r.cause);
    // A layer whose notes changed since is another file after its render: that one may well be played.
    const outOfDate = tracks.some((t) => t.trackKey === key && !t.stemFresh);
    missingStems.push({ trackKey: key, ...ids, stemPath: strOrNull(r.stemPath), ...(cause && !outOfDate ? { cause } : {}) });
  }
  const busFx: ArrangementBusFxRef[] = [];
  for (const b of Array.isArray(o.buses) ? o.buses : []) {
    const r = rec(b);
    if (!r || !Array.isArray(r.fx)) continue;
    const busKey = strOrNull(r.busKey);
    r.fx.forEach((f: unknown, i: number): void => {
      const x = rec(f);
      if (!x || x.hosting !== 'notCompiled' || x.enabled !== true) return;
      const ref = arrangementBusFxRef(x, busKey, i);
      if (!busFx.some((y) => y.id === ref.id)) busFx.push(ref);
    });
  }
  const loop = rec(o.loopRange);
  const lock = rec(o.renderLock);
  return {
    built: o.built === true,
    arrangementId: strOrNull(o.arrangementId),
    planId: strOrNull(o.planId),
    playing: o.playing === true,
    owner: typeof o.owner === 'string' ? o.owner : 'composition',
    positionSeconds: num(o.positionSeconds),
    lengthSeconds: num(o.lengthSeconds),
    lengthFrames: num(o.lengthFrames),
    songFrames: typeof o.songFrames === 'number' ? o.songFrames : null,
    sampleRate: num(o.sampleRate),
    loopRange: loop && typeof loop.endFrame === 'number' ? { startFrame: num(loop.startFrame), endFrame: loop.endFrame } : null,
    tracks,
    missingStems,
    stemsLoading: o.stemsLoading === true,
    renderLock: { held: lock?.held === true, holders: num(lock?.holders) },
    seekRollIn: rec(o.capabilities)?.seekRollIn === true,
    renderExcept: rec(o.capabilities)?.renderExcept === true,
    treatments: playable(rec(o.capabilities)?.treatments),
    treatmentsFailed: parseFailedTreatments(o.treatmentsFailed),
    busFx,
  };
}

function playable(v: unknown): readonly string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : ['loop'];
}

export interface CoreArrangementPosition {
  positionSeconds: number;
  lengthSeconds: number;
  playing: boolean;
  bar: number;
  beat: number;
  instanceId: string | null;
  looping: boolean;
}

export function parseCoreArrangementPosition(v: unknown): CoreArrangementPosition {
  const o = rec(v) ?? {};
  return {
    positionSeconds: num(o.positionSeconds),
    lengthSeconds: num(o.lengthSeconds),
    playing: o.playing === true,
    bar: num(o.bar, 1),
    beat: num(o.beat, 1),
    instanceId: strOrNull(o.instanceId),
    looping: o.looping === true,
  };
}

/** Frames per quarter note at the project tempo (the core's one bpm) and the plan's rate. */
export function framesPerBeat(doc: CoreDocument, s: Pick<CoreArrangementState, 'sampleRate'>): number {
  return (s.sampleRate * 60) / Math.max(1e-9, doc.project.tempo);
}

/**
 * The frame where the song of the cued state ends: the end of its last section. The engine's own length goes on to the
 * end of the last ring, so a loop of the whole song, a fixed tail and every length that is told count from here.
 * An engine that does not say it (`songFrames`) is asked for the arrangement instead.
 */
export async function coreSongEndFrames(t: CoreArrangementTarget, s: CoreArrangementState): Promise<CoreTransportResult<number>> {
  if (s.songFrames !== null) return { ok: true, data: s.songFrames };
  return guarded(async () => {
    const read = await readCoreArrangement();
    if (!read.ok) return { ok: false, errorCode: read.errorCode, error: read.error, retryable: false };
    if (read.data.arrangementId !== t.arrangementId) return { ok: false, errorCode: 'NO_ARRANGEMENT', error: 'The open arrangement changed meanwhile.', retryable: true };
    return { ok: true, data: Math.min(s.lengthFrames, Math.round(songEndQn(read.data.summary) * framesPerBeat(t.doc, s))) };
  });
}

/** The layers that stay silent on this computer whatever is rendered ({@link notPlayedWords} says why). */
export function layersNotPlayed(s: CoreArrangementState): Array<{ sceneId: string; trackId: string; cause: NotPlayedCause }> {
  return s.missingStems.flatMap(({ sceneId, trackId, cause }) => (cause ? [{ sceneId, trackId, cause }] : []));
}

/** The layers a cued state says need a stem: missing ones first, then the planned ones whose stem is stale. */
export function layersNeedingStems(s: CoreArrangementState): Array<{ sceneId: string; trackId: string; why: 'missing' | 'stale' }> {
  const out: Array<{ sceneId: string; trackId: string; why: 'missing' | 'stale' }> = [];
  const seen = new Set<string>();
  for (const m of s.missingStems) {
    if (seen.has(m.trackKey)) continue;
    seen.add(m.trackKey);
    if (!m.cause) out.push({ sceneId: m.sceneId, trackId: m.trackId, why: 'missing' });
  }
  for (const t of s.tracks) {
    if (seen.has(t.trackKey) || t.stemFresh) continue;
    seen.add(t.trackKey);
    out.push({ sceneId: t.sceneId, trackId: t.trackId, why: t.missingStem ? 'missing' : 'stale' });
  }
  return out;
}

export interface CoreStemCounts {
  total: number;
  fresh: number;
  stale: number;
  missing: number;
  /** Rendered, but not to be played on this computer; no render changes that, so they count as up to date. */
  notPlayed?: number;
  upToDate: boolean;
}

export function coreStemCounts(s: CoreArrangementState): CoreStemCounts {
  const planned = new Set(s.tracks.map((t) => t.trackKey));
  const notPlayed = layersNotPlayed(s).length;
  const missing = s.missingStems.filter((m) => !planned.has(m.trackKey)).length + s.tracks.filter((t) => t.missingStem).length - notPlayed;
  const fresh = s.tracks.filter((t) => t.stemFresh && !t.missingStem).length;
  const total = s.tracks.length + s.missingStems.filter((m) => !planned.has(m.trackKey)).length;
  const stale = Math.max(0, total - fresh - missing - notPlayed);
  return { total, fresh, stale, missing, ...(notPlayed > 0 ? { notPlayed } : {}), upToDate: total > 0 && fresh + notPlayed === total };
}

// ---------------------------------------------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------------------------------------------

export async function coreArrangementState(): Promise<CoreTransportResult<CoreArrangementState>> {
  return guarded(async () => {
    const r = await (await coreTransportEngine()).arrangementGetState();
    return r.ok ? { ok: true, data: parseCoreArrangementState(r.data) } : failOf(r, 'arrangement.getState failed');
  });
}

export async function coreArrangementPosition(): Promise<CoreTransportResult<CoreArrangementPosition>> {
  return guarded(async () => {
    const r = await (await coreTransportEngine()).arrangementGetPosition();
    return r.ok ? { ok: true, data: parseCoreArrangementPosition(r.data) } : failOf(r, 'arrangement.getPosition failed');
  });
}

export async function coreArrangementPlay(arrangementId: string, fromSeconds?: number): Promise<CoreTransportResult<{ positionSeconds: number }>> {
  return guarded(async () => {
    const r = await (await coreTransportEngine()).arrangementPlay({ ...(fromSeconds !== undefined ? { fromSeconds } : {}), arrangementId });
    return r.ok ? { ok: true, data: { positionSeconds: num(rec(r.data)?.positionSeconds) } } : failOf(r, 'arrangement.play failed');
  });
}

let broadcaster: Broadcast = toEveryPage;

export function _setCoreTransportBroadcastForTests(next: Broadcast | null): void {
  broadcaster = next ?? toEveryPage;
}

/** The engine moves its position without a word, so whoever asked for it, the page's line hears it here. */
function moved(positionSeconds: number): CoreTransportResult<{ positionSeconds: number }> {
  broadcaster('arrangement:playback-event', { type: 'moved', positionSeconds });
  return { ok: true, data: { positionSeconds } };
}

export async function coreArrangementStop(returnToStart: boolean): Promise<CoreTransportResult<{ positionSeconds: number }>> {
  return guarded(async () => {
    const r = await (await coreTransportEngine()).arrangementStop(returnToStart ? { returnToStart: true } : {});
    if (!r.ok) return failOf(r, 'arrangement.stop failed');
    const positionSeconds = num(rec(r.data)?.positionSeconds);
    return returnToStart ? moved(positionSeconds) : { ok: true, data: { positionSeconds } };
  });
}

/**
 * `setPosition`; `rollIn` (KI-12 closed, S-632): with a loop set on a core that seeks with it, the seek respects the
 * loop (a playhead before the loop rolls in to it, as the legacy path's S-224 seek), else a plain seek.
 */
export function coreSeekRollIn(state: Pick<CoreArrangementState, 'seekRollIn' | 'loopRange'>): boolean {
  return state.seekRollIn && state.loopRange !== null;
}

export async function coreArrangementSeek(seconds: number, opts: { rollIn?: boolean } = {}): Promise<CoreTransportResult<{ positionSeconds: number }>> {
  return guarded(async () => {
    const r = await (await coreTransportEngine()).arrangementSetPosition(seconds, opts.rollIn ? { rollIn: true } : undefined);
    return r.ok ? moved(num(rec(r.data)?.positionSeconds, seconds)) : failOf(r, 'arrangement.setPosition failed');
  });
}

export interface CoreLoopApplied {
  looping: boolean;
  startFrame: number;
  endFrame: number;
}

/** A cue sets the loop it has just read: a loop that is set meanwhile waits, or it would be taken back. */
let loopTurn: Promise<unknown> = Promise.resolve();
function inLoopTurn<T>(work: () => Promise<T>): Promise<T> {
  const mine = loopTurn.then(work, work);
  loopTurn = mine.catch(() => undefined);
  return mine;
}

/** `setLoopRange` for the project's arrangement (it cues it first); `null` clears. `beat` is the length of a beat in frames. */
export function coreArrangementSetLoop(arrangementId: string, range: { startFrame: number; endFrame: number } | null, beat: number): Promise<CoreTransportResult<CoreLoopApplied>> {
  return inLoopTurn(async () => {
    const set = await setLoop(arrangementId, range);
    // Whoever set it, the ruler on the page shows it; the engine tells nobody.
    if (set.ok) {
      const { looping, startFrame, endFrame } = set.data;
      broadcaster('arrangement:playback-event', { type: 'loop-changed', loop: looping ? { startBeat: startFrame / beat, endBeat: endFrame / beat } : null });
    }
    return set;
  });
}

async function setLoop(arrangementId: string, range: { startFrame: number; endFrame: number } | null): Promise<CoreTransportResult<CoreLoopApplied>> {
  return guarded(async () => {
    const r = await (await coreTransportEngine()).arrangementSetLoopRange(range ?? { clear: true }, arrangementId);
    if (!r.ok) return failOf(r, 'arrangement.setLoopRange failed');
    const o = rec(r.data) ?? {};
    return { ok: true, data: { looping: o.looping === true, startFrame: num(o.startFrame), endFrame: num(o.endFrame) } };
  });
}

/**
 * S-593: "Hear without" (the arranger's scene-levels A/B): `arrangement.setHearWithout {sceneGains: on}`. The core
 * keeps the switch for the session only (never in the document, never persisted, no undo step) and re-plans a cued
 * arrangement in place, its playhead kept. Answers what the core set.
 */
export async function coreArrangementSetHearWithout(on: boolean): Promise<CoreTransportResult<{ hearWithout: boolean }>> {
  return guarded(async () => {
    const r = await (await coreTransportEngine()).arrangementSetHearWithout(on);
    return r.ok ? { ok: true, data: { hearWithout: rec(r.data)?.sceneGains === true } } : failOf(r, 'arrangement.setHearWithout failed');
  });
}

export async function coreArrangementLevelStreaming(enabled: boolean): Promise<CoreTransportResult<{ enabled: boolean }>> {
  return guarded(async () => {
    const r = await (await coreTransportEngine()).arrangementSetLevelStreaming(enabled);
    return r.ok ? { ok: true, data: { enabled: rec(r.data)?.enabled === true } } : failOf(r, 'arrangement.setLevelStreaming failed');
  });
}

/**
 * Cue the project's arrangement (so `getState` reads its plan at the head) and read the state. The cue is a
 * `setLoopRange` naming the arrangement: the loop the core already holds for it is set again, anything else clears
 * (a loop the core restored on reopen is the same arrangement's, so it is kept).
 */
export function cueCoreArrangement(arrangementId: string): Promise<CoreTransportResult<CoreArrangementState>> {
  return inLoopTurn(() => cue(arrangementId));
}

/** How long an export waits for the engine to have an arrangement's sounds ready. */
const READY_WITHIN_MS = 120_000;

/**
 * The cued arrangement with all of its layers. While the engine still reads the files and makes the placed sounds, as just after
 * an open, a hit that plays only where it is placed is no track of the plan yet, and an export's list of stems would miss it.
 */
export async function loadedCoreArrangement(arrangementId: string, signal?: AbortSignal): Promise<CoreTransportResult<CoreArrangementState>> {
  const until = Date.now() + READY_WITHIN_MS;
  let s = await cueCoreArrangement(arrangementId);
  while (s.ok && s.data.stemsLoading && !signal?.aborted) {
    if (Date.now() > until) return { ok: false, errorCode: 'STEMS_LOADING', error: 'The sounds of the arrangement are still being read from the disk. Nothing was exported. Try again in a moment.', retryable: true };
    await new Promise((next) => setTimeout(next, 100));
    s = await coreArrangementState();
  }
  return s;
}

async function cue(arrangementId: string): Promise<CoreTransportResult<CoreArrangementState>> {
  const before = await coreArrangementState();
  if (!before.ok) return before;
  const keep = before.data.arrangementId === arrangementId ? before.data.loopRange : null;
  let cued = await setLoop(arrangementId, keep);
  // The arrangement got shorter than the kept loop: the core refuses the range; clear it instead.
  if (!cued.ok && keep !== null && cued.errorCode === 'INVALID_PARAMS') {
    cued = await setLoop(arrangementId, null);
    if (cued.ok) broadcaster('arrangement:playback-event', { type: 'loop-cleared' });
  }
  if (!cued.ok) return cued;
  return coreArrangementState();
}

// ---------------------------------------------------------------------------------------------------------------
// Stems (D9 part 2)
// ---------------------------------------------------------------------------------------------------------------

/** The app's stem recipe on core projects (the key's `recipe`; part of the core's basis). Never starts `stems/`. */
export const CORE_STEM_RECIPE = 'sas-app/arranger-stem-v1';

/**
 * The render options of a registered stem: one scene loop at the project tempo and the scene's meter, bit-honest
 * (no normalisation, no limiter: the core refuses normaliseByRMS without the limiter), fader- and pan-neutral (the
 * arrangement applies the mix live), 32-bit float, the layer alone.
 */
export function coreStemRenderOptions(doc: CoreDocument, sceneId: string, trackId: string): PerformanceDeckRenderOptions | null {
  const place = findCoreScene(doc.project, sceneId);
  if (!place) return null;
  const s = place.scene;
  return {
    loopBars: s.lengthBars,
    bpm: doc.project.tempo,
    timeSigNumerator: s.meter.num,
    timeSigDenominator: s.meter.den,
    bitDepth: 32,
    normaliseByRMS: false,
    peakLimitEnabled: false,
    neutralizePan: true,
    neutralizeVolume: true,
    trackIds: [trackId],
  };
}

export interface CoreStemRenderOutcome {
  registered: Array<{ sceneId: string; trackId: string; path: string | null }>;
  failed: Array<{ sceneId: string; trackId: string; errorCode: string; error: string }>;
  /** r3 (S-5): the job was cancelled between layers; the layers after it were not sent. */
  aborted?: boolean;
  /** `next` ended it: these are still to be rendered. */
  left?: CoreLayer[];
  /**
   * S-533 (S-530, D-425): the plugins each layer's render played bypassed (the reply's `pluginNotices`, render.rs:
   * an External the render's plugin host could not resolve, rendered as live plays it), by layer. Empty: none.
   */
  pluginNotices: Array<{ sceneId: string; trackId: string } & CoreRenderPluginNotice>;
}

/** How long a layer waits for the read model to catch up with the core before it is skipped (VIEW_LAGGING). */
export const STEM_VIEW_LAG_WAIT_MS = 2_000;

/**
 * r2 (red team B1): the document a layer's render options are built from, read NOW (not when the job started), and
 * only once the read model holds every seq the app has seen: the core bases a registered stem on ITS model plus the
 * app's options exactly as sent, so options from a stale read (an older tempo, scene length or meter) would be
 * registered as fresh. Null + the reason when the project changed or the store does not catch up in time.
 */
async function currentDocFor(projectId: string, lagWaitMs: number): Promise<{ ok: true; doc: CoreDocument } | { ok: false; errorCode: string; error: string }> {
  const active = activeCoreDocument();
  if (!active || active.state.id !== projectId) {
    return { ok: false, errorCode: 'PROJECT_CHANGED_WHILE_WAITING', error: 'the project changed during the stem render; nothing more was rendered' };
  }
  const store = peekCoreDocumentStore();
  const target = Math.max(store?.getSeenSeq() ?? -1, store?.basePoint()?.seq ?? -1);
  if (!store || active.doc.seq >= target) return { ok: true, doc: active.doc };
  try {
    const doc = await store.whenAtLeast(target, lagWaitMs);
    if (activeCoreDocument()?.state.id !== projectId) {
      return { ok: false, errorCode: 'PROJECT_CHANGED_WHILE_WAITING', error: 'the project changed during the stem render; nothing more was rendered' };
    }
    return { ok: true, doc };
  } catch {
    return {
      ok: false,
      errorCode: 'VIEW_LAGGING',
      error: `the app's view of the project is behind the engine (seq ${active.doc.seq} < ${target}); this layer is rendered on the next start`,
    };
  }
}

export interface RenderCoreStemsOptions {
  /** The project the job started on (`core:<path>`): a switch stops the job. */
  projectId: string;
  onProgress?: (done: number, total: number) => void;
  lagWaitMs?: number;
  /** r3 (red team S-5): checked before each layer; once aborted no further layer is sent. */
  signal?: AbortSignal;
  /**
   * The layer to render next, of those that are left; null ends here. Without it they come in the order given. One that
   * was sent before may still be on its way: `settled` waits until all of those are in the song.
   */
  next?: (left: readonly CoreLayer[], settled: () => Promise<void>) => Promise<CoreLayer | null>;
}

export interface CoreLayer { sceneId: string; trackId: string }

/**
 * S-664: the stems {@link renderCoreStems} registered in this session, by project then `sceneId\u0000trackId` (the
 * package path the core answered). The package's `arrangement/media.json` holds them only after the core's next
 * commit, so the pane's waveforms overlay these on it (arranger/core-stem-peaks.ts).
 */
const sessionStems = new Map<string, Map<string, string>>();

/** S-664: the stem paths registered in this session for `projectId` (`sceneId\u0000trackId` -> path). */
export function coreSessionStemPaths(projectId: string): ReadonlyMap<string, string> {
  return sessionStems.get(projectId) ?? new Map();
}

/**
 * The stems whose render did not get a plugin's last settings in time (`pluginStateNotRead`), by project. The engine
 * calls such a stem fresh until the plugin answers, and it may have been made in the background, where nobody was
 * told: an export makes it again, and says so again when the plugin still does not answer.
 */
const unreadStems = new Map<string, Map<string, { sceneId: string; trackId: string }>>();

/** The planned layers of `projectId` whose stem was made without a plugin's last settings. */
export function layersWithUnreadSettings(projectId: string, s: CoreArrangementState): Array<{ sceneId: string; trackId: string }> {
  const planned = new Set(s.tracks.map((t) => `${t.sceneId}\u0000${t.trackId}`));
  return [...(unreadStems.get(projectId) ?? [])].filter(([key]) => planned.has(key)).map(([, layer]) => layer);
}

/** Test seam. */
export function _resetCoreSessionStemsForTests(): void {
  sessionStems.clear();
  unreadStems.clear();
}

/** While a layer takes less than this, the next one is asked for before it is done. */
const OVERLAP_BELOW_SECONDS = 0.5;

/**
 * Render and register each layer's stem, in order. The engine makes the sound of a layer in one thread and puts its files
 * in the song in another, and the files take longer: so, as long as layers are short, the next one is asked for while the
 * last is put away. With long ones it would only keep a jump waiting. Each layer's options come from the document as it
 * stands when that layer is sent (r2, B1).
 */
export async function renderCoreStems(
  layers: ReadonlyArray<{ sceneId: string; trackId: string }>,
  opts: RenderCoreStemsOptions
): Promise<CoreStemRenderOutcome> {
  const out: CoreStemRenderOutcome = { registered: [], failed: [], pluginNotices: [] };
  const engine = await coreTransportEngine();
  let [done, ended] = [0, 0];
  const renderOne = async (l: CoreLayer): Promise<void> => {
    const began = performance.now();
    const cur = await currentDocFor(opts.projectId, opts.lagWaitMs ?? STEM_VIEW_LAG_WAIT_MS);
    const options = cur.ok ? coreStemRenderOptions(cur.doc, l.sceneId, l.trackId) : null;
    if (!cur.ok) {
      out.failed.push({ ...l, errorCode: cur.errorCode, error: cur.error });
    } else if (!options) {
      out.failed.push({ ...l, errorCode: 'NOT_FOUND', error: `the scene ${l.sceneId} is not in the document` });
    } else {
      try {
        // The device rate once the app has read it (a stem at another rate is the core's SAMPLE_RATE_MISMATCH);
        // unknown, the core renders at its own device rate.
        const sampleRate = getKnownEngineSampleRate();
        const r = await engine.sceneRenderOnly(l.sceneId, sampleRate !== null ? { ...options, sampleRate } : options, { kind: 'stem', sceneId: l.sceneId, trackId: l.trackId, recipe: CORE_STEM_RECIPE });
        const d = rec(r.data);
        const reg = rec(d?.registered);
        if (r.ok && d?.success === true && reg) {
          const regPath = strOrNull(reg.path);
          out.registered.push({ ...l, path: regPath });
          if (regPath !== null) {
            let m = sessionStems.get(opts.projectId);
            if (!m) sessionStems.set(opts.projectId, (m = new Map()));
            // A layer that rings past its scene is drawn by its first round, where the engine names it.
            m.set(`${l.sceneId}\u0000${l.trackId}`, strOrNull(reg.cold) ?? regPath);
          }
          const notices = parseRenderPluginNotices(d.pluginNotices);
          for (const n of notices) out.pluginNotices.push({ ...l, ...n });
          const unread = unreadStems.get(opts.projectId) ?? new Map<string, { sceneId: string; trackId: string }>();
          if (notices.some((n) => n.code === PLUGIN_STATE_NOT_READ_CODE)) unread.set(`${l.sceneId}\u0000${l.trackId}`, { sceneId: l.sceneId, trackId: l.trackId });
          else unread.delete(`${l.sceneId}\u0000${l.trackId}`);
          unreadStems.set(opts.projectId, unread);
        } else if (!r.ok) {
          out.failed.push({ ...l, errorCode: r.errorCode ?? 'ENGINE_ERROR', error: r.error ?? 'scene.renderOnly failed' });
        } else {
          // r2 (NIT-1): the core's own reason for a render it did not register (`registerError`).
          const why =
            strOrNull(d?.registerError) ?? strOrNull(d?.errorMessage) ?? strOrNull(d?.error) ?? (d?.success === true ? 'the core rendered but registered nothing' : 'the render failed');
          out.failed.push({ ...l, errorCode: strOrNull(d?.errorCode) ?? (d?.success === true ? 'NOT_REGISTERED' : 'RENDER_FAILED'), error: why });
        }
      } catch (err: unknown) {
        out.failed.push({ ...l, errorCode: 'ENGINE_ERROR', error: err instanceof Error ? err.message : String(err) });
      }
    }
    noteLayerSeconds((performance.now() - Math.max(began, ended)) / 1000);
    ended = performance.now();
    done += 1;
    opts.onProgress?.(done, layers.length);
  };
  const left: CoreLayer[] = [...layers];
  const running = new Set<Promise<void>>();
  try {
    while (left.length > 0) {
      if (opts.signal?.aborted) {
        out.aborted = true;
        break;
      }
      if (running.size >= ((layerPace()?.usual ?? Infinity) < OVERLAP_BELOW_SECONDS ? 2 : 1)) {
        await Promise.race(running);
        continue;
      }
      const l = opts.next ? await opts.next(left, async () => { await Promise.all(running); }) : left[0];
      if (!l) {
        out.left = left;
        break;
      }
      if (opts.signal?.aborted) continue;
      left.splice(left.indexOf(l), 1);
      const one: Promise<void> = renderOne(l).finally(() => running.delete(one));
      running.add(one);
    }
    await Promise.all(running);
  } finally {
    await Promise.allSettled(running);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// The render job (Family B)
// ---------------------------------------------------------------------------------------------------------------

export interface CoreRenderFile {
  outputPath: string;
  durationSeconds: number;
  sampleRate: number;
  bitDepth: number;
  peakDb: number;
}

export interface CoreRenderDone {
  /** S-844: notices for successfully written outputs, even on aggregate failure/cancel. */
  pluginNotices: CoreRenderPluginNotice[];
  /** The placed treatments the engine does not play yet: the files are without them. */
  treatmentsFailed: CoreFailedTreatment[];
  jobId: string;
  status: string;
  results: CoreRenderFile[];
  errorCode: string | null;
  error: string | null;
}

function parseRenderDone(jobId: string, v: unknown): CoreRenderDone | null {
  const o = rec(v) ?? {};
  if (!['done', 'failed', 'cancelled'].includes(String(o.status)) || !Array.isArray(o.results)) return null;
  const results: CoreRenderFile[] = [];
  for (const x of o.results) {
    const r = rec(x);
    if (!r || typeof r.outputPath !== 'string' || r.outputPath.length === 0 || r.success === false ||
        (r.status !== undefined && r.status !== 'done') ||
        ![r.durationSeconds, r.sampleRate, r.bitDepth, r.peakDb].every((n) => typeof n === 'number' && Number.isFinite(n)) ||
        num(r.durationSeconds) < 0 || num(r.sampleRate) <= 0 || ![16, 24, 32].includes(num(r.bitDepth))) return null;
    results.push({ outputPath: r.outputPath, durationSeconds: num(r.durationSeconds), sampleRate: num(r.sampleRate), bitDepth: num(r.bitDepth), peakDb: num(r.peakDb) });
  }
  return { jobId, status: typeof o.status === 'string' ? o.status : 'unknown', results, treatmentsFailed: [], pluginNotices: parseRenderPluginNotices(o.pluginNotices), errorCode: strOrNull(o.errorCode), error: strOrNull(o.error) };
}

/**
 * r3 (red team S-4): every core render job this app is waiting on, in start order. Each job removes only its own id
 * when it ends, so one export's end never clears the marker of another render still being polled.
 */
const runningRenders: string[] = [];

/** The core render job this app is waiting on (the oldest still running), if any. */
export function runningCoreRenderJobId(): string | null {
  return runningRenders[0] ?? null;
}

/** r3 (red team S-6): how long a render job may stay `running` before the app gives up on it (cancels it). */
export const CORE_RENDER_DEADLINE_MS = 17 * 60_000;

export interface RunCoreRenderOptions {
  pollMs?: number;
  onProgress?: (progress: number) => void;
  sleep?: (ms: number) => Promise<void>;
  /** Called once with the core's job id, right after `renderStart` answers. */
  onStarted?: (jobId: string) => void;
  /** r3 (S-5): once aborted, the job is cancelled on the core and polled to its (cancelled) end. */
  signal?: AbortSignal;
  /** r3 (S-6): the overall deadline (default {@link CORE_RENDER_DEADLINE_MS}); past it the job is cancelled. */
  deadlineMs?: number;
  /** Test seam: the clock. */
  now?: () => number;
  /**
   * S-877 F1: how long `renderStart` may keep answering `SAMPLES_PENDING` (the cued arrangement's stems are still
   * loading; no job exists yet) before the render gives up with the core's own words. 0 (the default): no wait.
   * The wait polls `renderStart` every `pollMs` and ends at once on an abort.
   */
  pendingWaitMs?: number;
  /** S-877 F1: called once when `renderStart` first answers `SAMPLES_PENDING` and the render starts waiting. */
  onPending?: () => void;
}

/** S-877 F1: the answer of a render cancelled while it waited for the stems to load (no job was started). */
export const RENDER_CANCELLED_WHILE_PENDING = 'RENDER_CANCELLED';

/**
 * Start a render job and poll it to its end (`status` other than `running`). An abort sends `renderCancel` once and
 * keeps polling until the core says the job ended. A job still `running` past the deadline is cancelled and answered
 * `RENDER_TIMEOUT` in words (the caller removes what it wrote).
 */
export async function runCoreRender(params: ArrangementRenderParams, opts: RunCoreRenderOptions = {}): Promise<CoreTransportResult<CoreRenderDone>> {
  return guarded(async () => {
    const engine = await coreTransportEngine();
    const sleep = opts.sleep ?? ((ms: number): Promise<void> => new Promise((res) => setTimeout(res, ms)));
    const now = opts.now ?? ((): number => Date.now());
    // S-877 F1: a cue whose stems are still loading answers SAMPLES_PENDING (retryable, before any job exists):
    // wait it out within the bound, honouring a cancel, then answer with the core's own refusal.
    const pendingUntil = now() + Math.max(0, opts.pendingWaitMs ?? 0);
    let started = await engine.arrangementRenderStart(params);
    let waited = false;
    while (!started.ok && started.errorCode === 'SAMPLES_PENDING' && now() < pendingUntil) {
      if (!waited) {
        waited = true;
        opts.onPending?.();
      }
      if (opts.signal?.aborted) break;
      await sleep(opts.pollMs ?? 250);
      if (opts.signal?.aborted) break;
      started = await engine.arrangementRenderStart(params);
    }
    if (!started.ok && opts.signal?.aborted) {
      return { ok: false, errorCode: RENDER_CANCELLED_WHILE_PENDING, error: 'The render was cancelled while the stems were still loading; no render was started.', retryable: false };
    }
    if (!started.ok) return failOf(started, 'arrangement.renderStart failed');
    const treatmentsFailed = parseFailedTreatments(rec(started.data)?.treatmentsFailed);
    const jobId = strOrNull(rec(started.data)?.jobId);
    if (!jobId) return { ok: false, errorCode: 'REPLY_SHAPE', error: 'arrangement.renderStart answered no jobId', retryable: false };
    runningRenders.push(jobId);
    opts.onStarted?.(jobId);
    const deadlineMs = opts.deadlineMs ?? CORE_RENDER_DEADLINE_MS;
    const deadline = now() + deadlineMs;
    let cancelSent = false;
    const cancelOnce = async (): Promise<void> => {
      if (cancelSent) return;
      cancelSent = true;
      try {
        const c = await engine.arrangementRenderCancel(jobId);
        // A refusal (the job already ended, or is unknown) is logged: the poll below still reads how the job ended.
        if (!c.ok) console.warn(`[core-render] renderCancel ${jobId} refused: ${c.errorCode ?? 'ENGINE_ERROR'} ${c.error ?? ''}`);
      } catch {
        // the poll below still reads how the job ended
      }
    };
    try {
      for (;;) {
        if (opts.signal?.aborted) await cancelOnce();
        const st = await engine.arrangementRenderStatus(jobId);
        if (!st.ok) return failOf(st, 'arrangement.renderStatus failed');
        const o = rec(st.data) ?? {};
        if (o.status !== 'running') {
          const data = parseRenderDone(jobId, o);
          return data ? { ok: true, data: { ...data, treatmentsFailed } } : { ok: false, errorCode: 'REPLY_SHAPE', error: 'The render returned an invalid completion receipt.', retryable: false };
        }
        if (now() > deadline) {
          await cancelOnce();
          const minutes = Math.max(1, Math.round(deadlineMs / 60_000));
          return {
            ok: false,
            errorCode: 'RENDER_TIMEOUT',
            error: `The render did not finish within ${minutes} minute${minutes === 1 ? '' : 's'}; it was cancelled and nothing was exported. Try the export again; if it stops again, restart S&S.`,
            retryable: false,
          };
        }
        opts.onProgress?.(num(o.progress));
        await sleep(opts.pollMs ?? 250);
      }
    } finally {
      const i = runningRenders.indexOf(jobId);
      if (i >= 0) runningRenders.splice(i, 1);
    }
  });
}

export async function cancelCoreRender(jobId: string): Promise<CoreTransportResult<{ cancelling: boolean }>> {
  return guarded(async () => {
    const r = await (await coreTransportEngine()).arrangementRenderCancel(jobId);
    return r.ok ? { ok: true, data: { cancelling: rec(r.data)?.cancelling === true } } : failOf(r, 'arrangement.renderCancel failed');
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Output (Family E)
// ---------------------------------------------------------------------------------------------------------------

/** `{success, error?}` answers (audio/track.setOutputDevice) as a result: `success: false` is the core's refusal. */
function successReply(r: BridgeResult<unknown>, fallback: string, notFoundCode: string): CoreTransportResult<Record<string, unknown>> {
  if (!r.ok) return failOf(r, fallback);
  const d = rec(r.data) ?? {};
  if (d.success === true) return { ok: true, data: d };
  return { ok: false, errorCode: notFoundCode, error: strOrNull(d.error) ?? fallback, retryable: false };
}

export async function coreSetOutputDevice(deviceId: string): Promise<CoreTransportResult<Record<string, unknown>>> {
  return guarded(async () => successReply(await (await coreTransportEngine()).setAudioOutputDevice(deviceId), 'Device not found', 'DEVICE_NOT_FOUND'));
}

export async function coreSetTrackOutput(trackId: string, deviceId: string): Promise<CoreTransportResult<Record<string, unknown>>> {
  return guarded(async () => successReply(await (await coreTransportEngine()).setTrackOutputDevice(trackId, deviceId), 'The track is not in the document', 'TRACK_NOT_FOUND'));
}
