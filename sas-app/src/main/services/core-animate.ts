/**
 * S-592: the Animate panel on a project of the engine core (D-486, D-475; ADR 0006 D23/D27).
 *
 * Animate never automates an external plugin's parameters. It drives three mechanisms per target track, each of which
 * the core serves as a document intent (sas-engine-core l2-package `builtins.rs` / `facade.rs`):
 *   - `plugin.setMotion`            the Motion filter (cyclic types, sweeps, autopan, gates);
 *   - `plugin.setSidechain`         the Ducker (pumper, duck);
 *   - `track.setVolumeAutomation`   the fader's volume lane (fade-in / fade-out, points `{time, db}`).
 * The specs compile exactly as on the legacy engine (animate-compiler.ts); only where the inputs come from and where the
 * pushes and the records go differ:
 *   - the specs (`animate`, the user's knobs) and the push record (`animatePushState`, which slots each animation last
 *     touched, so a removal or a retarget clears them) are the panel's scene data in the DOCUMENT (the S6 panel-data
 *     port: `entity.putData` on the scene, `<pluginId>/animate`), never `plugin_data` in the music DB (D-452/D-488: the
 *     v1 database stays untouched on core projects);
 *   - the census (the scene's tracks), the scene's shape (meter, length) and the tempo come from the document; a duck's
 *     MIDI onsets from the document's clips of its source tracks;
 *   - every write of one call (the specs, the pushes, a freeze lift) runs in ONE write context: one undo step.
 * A push that would change nothing is not sent (the core makes no intent of an unchanged Motion or Ducker either;
 * `mix.setVolumeAutomation` it would), and a clear is sent only to a track whose chain holds that mechanism, so
 * nothing creates an idle slot on a track it never touched (the legacy rule).
 *
 * The refresh (`refreshAnimations`, sidechain-refresh-service.ts) follows the DOCUMENT's changes on core projects
 * (`core:document-changed` scopes that move an animation's inputs: notes, tracks, roles, a scene's meter or length,
 * the tempo; {@link isAnimateInputChange}), and its scene list comes from the document's data
 * ({@link coreAnimateRefreshRows}).
 *
 * S-602 (S-599 D33, ADR 0006 amendment `0006-s599-derived-writes-amendment.md`): derived writes. On a core that names
 * `undo.stackSeq` in its snapshot (S-599, l2-package 280f148+):
 *   - A1: the user's Animate edit is the blob (scene entity data, on the undo stack). `setAnimation` /
 *     `removeAnimation` still push Ducker and Motion configs as ordinary writes in the user's step (a slot in or out,
 *     the user's amount); EVERY volume-lane write is `derived: true` (D33(g) point 8: the lane is a pure function of
 *     the blob), so an undo of the blob leaves the lane to the re-derive, never to a second stack entry;
 *   - every push a refresh computes (onsets, velocities, lengths, fades, clears) is `derived: true` with
 *     `derivedBasis` = the `stackSeq` of the document its inputs were read from (A6): off the undo stack, so a
 *     refresh after an undo never clears the redo (the S-599 acceptance test);
 *   - DERIVED_STALE: the document is re-read and the scene re-derived once; a second one is dropped (the stack move
 *     that caused it has its own refresh). DERIVED_WOULD_CREATE (A4: the slot is gone, an undone engage): skipped,
 *     never resurrected. DERIVED_LANE_OWNED (the user drew the lane): the user is told once, never retried;
 *     `setAnimation` refuses a fade onto such a lane before anything is written. `derivedTouchesUserField`: skipped
 *     (a user field moved under the record; the next user edit pushes it).
 * A core before S-599 (no `stackSeq`) gets exactly the S-592 writes.
 */

import { randomUUID } from 'crypto';
import {
  PluginError,
  type AnimateState,
  type AnimateTrackRef,
  type AnimationInfo,
  type AnimationSpec,
  type SceneTrackSummary,
} from '../../shared/types/plugin-sdk.types';
import type { Actor } from '../../shared/types/actor';
import {
  ANIMATE_KEY,
  ANIMATE_PUSH_STATE_KEY,
  clearPushForSlot,
  compileAnimation,
  findSlotConflict,
  ghostGrid,
  slotForType,
  validateAnimationSpec,
  type AnimateBlob,
  type AnimatePush,
  type AnimateSceneShape,
  type AnimateSlot,
} from './animate-compiler';
import { activeCoreDocument, peekCoreDocumentStore } from './core-document-runtime';
import { TICKS_PER_QUARTER, coreScenes, findCoreScene, type CoreScene, type CoreTrack } from './core-document';
import { CORE_LANE_DERIVED_META_KEY, coreTrackRole } from './core-meta';
import { corePanelDataPort, type CorePanelDataCaller, type CorePanelDataScope } from './core-panel-data-port';
import { coreHostingKit, type CoreHostingCall } from './core-plugin-hosting';
import { isCoreAudioTrack } from './core-sample-tracks';
import { isCoreTrackFrozen, liftCoreFreezeAfterEdit, unrestorableEditRefusal } from './core-track-freeze';
import { coreWriteContextFor, currentCoreWrite } from './core-write-context';
import { getCurrentExecuteContext } from './execute-context';
import { coreHostUnsupportedError } from './plugin-host-core-classification';

/** The host call (core-host-methods.ts `CoreHostCall`), restated; `assertCapability` is the host's manifest check. */
export interface CoreAnimateCall extends CoreHostingCall {
  /** The panel's manifest capability check (PluginHostImpl `assertCapability`); absent: refused (fail-closed). */
  assertCapability?: (name: 'crossTrackAutomation' | 'requiresSurgeXT') => void;
}

export type CoreAnimateHandler = (call: CoreAnimateCall, args: readonly unknown[]) => Promise<unknown>;

/** The legacy push record (plugin-host-mixins/animate.ts `AnimatePushStateBlob`). */
interface PushState {
  version: 1;
  pushed: Record<string, { slots: Array<{ trackDbId: string; slot: AnimateSlot }>; onsetCount?: number }>;
}

interface CensusRow {
  id: string;
  name: string;
}

const kit = coreHostingKit;

// ---------------------------------------------------------------------------------------------------------------
// S-602: derived writes (S-599 D33)
// ---------------------------------------------------------------------------------------------------------------

/**
 * How one pass pushes. `user`: the user's own edit (`setAnimation` / `removeAnimation`): Ducker and Motion on the
 * stack, lanes derived without a basis. `refresh`: every push derived, with the basis its inputs were read at.
 * `legacy`: a core before S-599: every push an ordinary write (S-592).
 */
type PushMode = { kind: 'legacy' } | { kind: 'user' } | { kind: 'refresh'; basis: number };

/** The outcome of one push: applied (or nothing to do), or the pass must stop and re-derive (DERIVED_STALE). */
type PushOutcome = 'ok' | 'stale';

/** The open document's `stackSeq` (S-599), or null on a core before it: then no derived write is ever sent. */
export function coreStackSeq(): number | null {
  const v = activeCoreDocument()?.doc.undo.stackSeq;
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null;
}

function userMode(): PushMode {
  return coreStackSeq() === null ? { kind: 'legacy' } : { kind: 'user' };
}

/** Whether the track's lane is the user's (non-empty, not marked derived): a derived write would be refused. */
export function laneOwnedByUser(track: CoreTrack): boolean {
  return (track.volumeAutomation?.length ?? 0) > 0 && track.meta[CORE_LANE_DERIVED_META_KEY] !== true;
}

/**
 * The one wording for a lane Animate did not write (mgmt red team: on a converted project it may be the old engine's,
 * not hand-drawn), shared by the toast and setAnimation's refusal.
 */
export function laneOwnedMessage(trackName: string): string {
  return `"${trackName}" has volume automation Animate did not write here (hand-drawn, or carried over from the old engine); Animate leaves it as it is. Clear the track's volume automation to let Animate manage it.`;
}

/** Who tells the user about a lane Animate did not write (a toast; a seam for tests). */
type LaneNotice = (trackName: string) => void;

function defaultLaneNotice(trackName: string): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { toast } = require('../toast-helper') as typeof import('../toast-helper');
    toast.warning('Animate fade not applied', laneOwnedMessage(trackName), 8000);
  } catch (err: unknown) {
    console.warn(`[CoreAnimate] the lane notice was not shown: ${err instanceof Error ? err.message : String(err)}`);
  }
}

let laneNotice: LaneNotice = defaultLaneNotice;
/** The tracks the user was told about (once each, until a derived lane write lands there again). */
const laneNoticed = new Set<string>();

export function _setCoreAnimateLaneNoticeForTests(fn: LaneNotice | null): void {
  laneNotice = fn ?? defaultLaneNotice;
  laneNoticed.clear();
}

function noticeLaneOwned(track: CoreTrack): void {
  if (laneNoticed.has(track.id)) return;
  laneNoticed.add(track.id);
  laneNotice(track.name);
}

function refusalReason(details: unknown): string | null {
  return isRecord(details) && typeof details.reason === 'string' ? details.reason : null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// ---------------------------------------------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------------------------------------------

function assertCapability(call: CoreAnimateCall): void {
  if (call.assertCapability) {
    call.assertCapability('crossTrackAutomation');
    return;
  }
  throw new PluginError('CAPABILITY_DENIED', `Plugin "${call.pluginId}" requires capability "crossTrackAutomation" but it is not declared in the manifest.`, {
    pluginId: call.pluginId,
    capability: 'crossTrackAutomation',
  });
}

/** The legacy `animateAssertScene`: a scene id, and the host's active scene when it has one. */
function assertEditScene(call: CoreAnimateCall, sceneId: unknown): string {
  const id = typeof sceneId === 'string' ? sceneId : '';
  if (!id) throw new PluginError('NO_ACTIVE_SCENE', 'Animate needs a scene id');
  if (call.activeSceneId && id !== call.activeSceneId) {
    throw new PluginError('VALIDATION_ERROR', `Animate edits target the active scene (${call.activeSceneId}), got ${id}`);
  }
  return id;
}

/** The scene as the document holds it now, or null (a scene of another project, or deleted). */
function sceneNow(sceneId: string): CoreScene | null {
  const doc = activeCoreDocument()?.doc;
  return doc ? findCoreScene(doc.project, sceneId)?.scene ?? null : null;
}

function sceneOrThrow(sceneId: string, what: string): CoreScene {
  kit.docOrThrow();
  const scene = sceneNow(sceneId);
  if (!scene) throw new PluginError('VALIDATION_ERROR', `${what}: scene "${sceneId}" is not in the open project`, { reason: 'SCENE_NOT_IN_PROJECT', sceneId });
  return scene;
}

// ---------------------------------------------------------------------------------------------------------------
// The records (the S6 port: the scene's data in the document)
// ---------------------------------------------------------------------------------------------------------------

function panelActor(pluginId: string): Actor {
  return { participantId: `plugin:${pluginId}`, kind: 'human', surface: 'plugin', verified: true };
}

/** Who reads or writes: the write context of the call when there is one (its actor and group), else the panel's. */
function dataCaller(call: CoreAnimateCall): CorePanelDataCaller {
  const w = currentCoreWrite();
  const exec = getCurrentExecuteContext();
  const ctx = w ?? coreWriteContextFor(exec?.actor ?? panelActor(call.pluginId), exec?.intentId ?? randomUUID());
  return { pluginId: call.pluginId, actor: ctx.actor, ...(ctx.group !== undefined ? { group: ctx.group } : {}), projectRef: call.projectRef };
}

function sceneScope(sceneId: string): CorePanelDataScope {
  return { kind: 'scene', sceneId };
}

function blobOf(raw: unknown): AnimateBlob | null {
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.animations)) return null;
  return raw as unknown as AnimateBlob;
}

function pushStateOf(raw: unknown): PushState {
  if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.pushed)) return { version: 1, pushed: {} };
  return raw as unknown as PushState;
}

/** A record read: with no S6 storage registered (or a read that fails) nothing is stored. */
async function readRecord(call: CoreAnimateCall, sceneId: string, key: string): Promise<unknown> {
  const port = corePanelDataPort();
  if (!port) return null;
  try {
    return (await port.get(dataCaller(call), sceneScope(sceneId), key)) ?? null;
  } catch (err: unknown) {
    console.warn(`[CoreAnimate:${call.pluginId}] ${key} of scene ${sceneId} not read: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

async function readBlob(call: CoreAnimateCall, sceneId: string): Promise<AnimateBlob | null> {
  return blobOf(await readRecord(call, sceneId, ANIMATE_KEY));
}

async function readPushState(call: CoreAnimateCall, sceneId: string): Promise<PushState> {
  return pushStateOf(await readRecord(call, sceneId, ANIMATE_PUSH_STATE_KEY));
}

/** What Undo calls the step of this call, in the words Web uses. */
function nameStep(name: string): void {
  const write = currentCoreWrite();
  if (write) write.stepName = name;
}

/** A record write in the call's write context (its group: the same undo step as the pushes). */
async function writeRecord(call: CoreAnimateCall, method: string, sceneId: string, key: string, value: unknown): Promise<void> {
  const port = corePanelDataPort();
  if (!port) throw coreHostUnsupportedError(call.pluginId, method, 'panel data on these projects arrives with S6');
  await port.set(dataCaller(call), sceneScope(sceneId), key, value);
}

// ---------------------------------------------------------------------------------------------------------------
// Derivations (the document; never the music DB)
// ---------------------------------------------------------------------------------------------------------------

/** The legacy census: every track of the scene (MIDI, sample and audio alike), by id. */
function censusOf(scene: CoreScene): Map<string, CensusRow> {
  return new Map(scene.tracks.map((t) => [t.id, { id: t.id, name: t.name }]));
}

/** The legacy `animateSceneShape`: one bar and the loop in quarter notes (0: no length yet), and the tempo. */
export function coreAnimateSceneShape(scene: CoreScene, tempo: number): AnimateSceneShape {
  const barQn = scene.meter.den > 0 ? (scene.meter.num * 4) / scene.meter.den : 4;
  const loopLengthQn = scene.lengthBars > 0 ? scene.lengthBars * barQn : 0;
  return { barQn, loopLengthQn, bpm: Number.isFinite(tempo) && tempo > 0 ? tempo : 0 };
}

/**
 * The legacy `deriveTrackOnsets` on the document: every note start (>= 0) of the source tracks' clips in quarter notes,
 * hits within 1e-3 qn merged at the harder velocity, velocities relative to the loudest (a flat loop is all 1.0).
 */
export async function coreSourceOnsets(scene: CoreScene, sources: readonly string[]): Promise<number[]> {
  const tracks = scene.tracks.filter((t) => sources.includes(t.id));
  const store = peekCoreDocumentStore();
  if (tracks.length === 0 || !store) return [];
  const clips = await store.getClips(tracks.map((t) => t.clipId));
  if (!clips.ok) {
    console.warn(`[CoreAnimate] the source tracks' notes were not read: ${clips.error}`);
    return [];
  }
  const raw: number[] = [];
  for (const c of clips.data) for (const n of c.notes) if (n.start >= 0) raw.push(n.start / TICKS_PER_QUARTER);
  raw.sort((a, b) => a - b);
  const merged: number[] = [];
  for (const qn of raw) {
    const last = merged[merged.length - 1];
    if (last === undefined || qn - last > 1e-3) merged.push(qn);
  }
  return merged;
}

async function onsetsFor(spec: AnimationSpec, scene: CoreScene, shape: AnimateSceneShape, known: Map<string, CensusRow>): Promise<number[] | undefined> {
  const listen = spec.listen;
  if (!listen) return undefined;
  if (listen.derive === 'ghost-four-floor') return ghostGrid(shape.loopLengthQn, 1);
  if (listen.derive === 'ghost-eighths') return ghostGrid(shape.loopLengthQn, 0.5);
  return coreSourceOnsets(scene, listen.sources.filter((s) => known.has(s)));
}

// ---------------------------------------------------------------------------------------------------------------
// The pushes (the core's three methods, in the call's write context)
// ---------------------------------------------------------------------------------------------------------------

/** The core's lane value (`volume_automation::normalise_db`): clamped to [-80, +6] dB, an f32. */
function laneDb(db: number): number {
  return Math.fround(Math.min(6, Math.max(-80, Number.isFinite(db) ? db : 0)));
}

/** Whether the track's lane already is these points (the core sorts stably by time and stores normalised dB). */
export function sameVolumeLane(held: ReadonlyArray<{ time: number; db: number }>, points: ReadonlyArray<{ time: number; db: number }>): boolean {
  const want = points.map((p, i) => ({ time: p.time, db: laneDb(p.db), i })).sort((a, b) => a.time - b.time || a.i - b.i);
  if (want.length !== held.length) return false;
  return want.every((p, i) => {
    const h = held[i] as { time: number; db: number };
    return Math.abs(h.time - p.time) <= 1e-9 && Math.abs(Math.fround(h.db) - p.db) <= 1e-4;
  });
}

function holds(track: CoreTrack, slot: AnimateSlot): boolean {
  if (slot === 'motion') return track.chain.some((s) => s.type === 'motion');
  if (slot === 'ducker') return track.chain.some((s) => s.type === 'ducker');
  return (track.volumeAutomation?.length ?? 0) > 0;
}

function trackNow(trackId: string): CoreTrack | null {
  const doc = activeCoreDocument()?.doc;
  if (!doc) return null;
  for (const { scene } of coreScenes(doc.project)) {
    const t = scene.tracks.find((x) => x.id === trackId);
    if (t) return t;
  }
  return null;
}

/**
 * One push: skipped when the document already holds it (a lane) or the track is gone; a refusal is logged (legacy).
 * S-602: in `user` mode a lane is derived (no basis), in `refresh` mode every push is derived with the basis; a
 * derived write never creates structure, so it is never `structural`.
 */
async function applyPush(call: CoreAnimateCall, sceneId: string, push: AnimatePush, mode: PushMode): Promise<PushOutcome> {
  const track = trackNow(push.trackDbId);
  if (!track) {
    console.warn(`[CoreAnimate:${call.pluginId}] animate: no track ${push.trackDbId} (scene ${sceneId}): skipped`);
    return 'ok';
  }
  let method: string;
  let params: Record<string, unknown>;
  let structural = false;
  const derived = mode.kind === 'refresh' || (mode.kind === 'user' && push.kind === 'volume-curve');
  switch (push.kind) {
    case 'track-motion': {
      const c = push.config;
      method = 'plugin.setMotion';
      structural = !holds(track, 'motion');
      params = {
        trackId: track.id,
        amount: c.amount,
        target: c.target ?? 'filter',
        mode: c.mode,
        filter: c.filter,
        shape: c.shape,
        rateQn: c.rateQn,
        patternQn: c.patternQn ?? [],
        phase01: c.phase01 ?? 0,
        baseHz: c.baseHz ?? 16000,
        depthOct: c.depthOct ?? 4,
        resonance01: c.resonance01 ?? 0.35,
        sweepFromHz: c.sweepFromHz ?? 200,
        sweepToHz: c.sweepToHz ?? 16000,
        sweepCurve: c.sweepCurve ?? 'lin',
        barQn: c.barQn ?? 4,
        loopLengthQn: c.loopLengthQn ?? 0,
      };
      break;
    }
    case 'track-duck': {
      const c = push.config;
      method = 'plugin.setSidechain';
      structural = !holds(track, 'ducker');
      params = {
        trackId: track.id,
        amount: c.amount,
        presetId: c.presetId,
        onsetsQn: c.onsetsQn,
        onsetVels: c.onsetVels ?? [],
        duckLengthQn: c.duckLengthQn ?? 0,
        loopLengthQn: c.loopLengthQn ?? 0,
      };
      break;
    }
    case 'volume-curve':
      if (sameVolumeLane(track.volumeAutomation ?? [], push.points)) return 'ok';
      method = 'track.setVolumeAutomation';
      params = { trackId: track.id, points: push.points };
      break;
  }
  if (derived) {
    // D33(c): a derived write sets fields of a slot that is there; one that is not is an undone engage (A4): skip.
    if (push.kind !== 'volume-curve' && structural) return 'ok';
    // D33(g): a lane the user drew is never overwritten (the core would refuse it): tell the user, no retry.
    if (push.kind === 'volume-curve' && laneOwnedByUser(track)) {
      if (push.points.length > 0) noticeLaneOwned(track);
      return 'ok';
    }
    params = { ...params, derived: true, ...(mode.kind === 'refresh' ? { derivedBasis: mode.basis } : {}) };
    structural = false;
  }
  const r = await kit.facade(call, method, params, structural);
  if (!r.ok) {
    const reason = refusalReason(r.details);
    if (r.errorCode === 'DERIVED_STALE') return 'stale';
    if (r.errorCode === 'DERIVED_WOULD_CREATE') {
      console.info(`[CoreAnimate:${call.pluginId}] animate ${push.kind} on ${push.trackDbId}: the slot is gone (an undone engage): skipped`);
      return 'ok';
    }
    if (r.errorCode === 'DERIVED_LANE_OWNED') {
      if (push.kind === 'volume-curve' && push.points.length > 0) noticeLaneOwned(track);
      console.info(`[CoreAnimate:${call.pluginId}] animate lane on ${push.trackDbId}: the user drew this lane: left as it is`);
      return 'ok';
    }
    if (reason === 'derivedTouchesUserField') {
      const field = isRecord(r.details) && typeof r.details.field === 'string' ? r.details.field : '?';
      console.warn(`[CoreAnimate:${call.pluginId}] animate ${push.kind} re-derive on ${push.trackDbId} skipped: its ${field} is not the record's`);
      return 'ok';
    }
    console.warn(`[CoreAnimate:${call.pluginId}] animate ${push.kind} push failed for ${push.trackDbId}: ${r.error}`);
  } else if (isRecord(r.data) && r.data.success === false) {
    console.warn(`[CoreAnimate:${call.pluginId}] animate ${push.kind} push refused for ${push.trackDbId}: the track was not found`);
  } else if (derived && push.kind === 'volume-curve') {
    laneNoticed.delete(track.id);
  }
  return 'ok';
}

/**
 * The legacy `animateApply` (inside the caller's write context): recompile every enabled animation of the scene, clear
 * the slots last pushed that nothing claims now (only where the track holds that mechanism), push the rest, and keep
 * the push record (written only when it changed).
 */
async function applyScene(call: CoreAnimateCall, method: string, sceneId: string, blob: AnimateBlob | null, previous: PushState, mode: PushMode): Promise<PushOutcome> {
  const scene = sceneNow(sceneId);
  if (!scene) return 'ok';
  const doc = kit.docOrThrow();
  const shape = coreAnimateSceneShape(scene, doc.project.tempo);
  const known = censusOf(scene);
  const next: PushState = { version: 1, pushed: {} };
  const desired: AnimatePush[] = [];
  for (const spec of blob?.animations ?? []) {
    if (!spec.enabled) continue;
    const targets = spec.targets.filter((t) => known.has(t));
    if (targets.length === 0) continue;
    const effective: AnimationSpec = { ...spec, targets };
    const onsetsQn = await onsetsFor(effective, scene, shape, known);
    const compiled = compileAnimation(effective, shape, onsetsQn);
    desired.push(...compiled.pushes);
    next.pushed[spec.id] = {
      slots: targets.map((trackDbId) => ({ trackDbId, slot: slotForType(spec.type) })),
      ...(compiled.onsetCount !== undefined ? { onsetCount: compiled.onsetCount } : {}),
    };
  }
  const desiredKeys = new Set<string>();
  for (const e of Object.values(next.pushed)) for (const s of e.slots) desiredKeys.add(`${s.trackDbId}|${s.slot}`);
  const clears: AnimatePush[] = [];
  const cleared = new Set<string>();
  for (const e of Object.values(previous.pushed)) {
    for (const s of e.slots) {
      const key = `${s.trackDbId}|${s.slot}`;
      if (desiredKeys.has(key) || cleared.has(key)) continue;
      cleared.add(key);
      const t = trackNow(s.trackDbId);
      // Never an idle slot on a track that does not hold the mechanism (an undo took it out, or it never landed).
      if (t && holds(t, s.slot)) clears.push(clearPushForSlot(s.trackDbId, s.slot));
    }
  }
  for (const push of [...clears, ...desired]) {
    // DERIVED_STALE: the inputs were read from a stack state that is gone; nothing more of this pass is sent.
    if ((await applyPush(call, sceneId, push, mode)) === 'stale') return 'stale';
  }
  if (JSON.stringify(next) !== JSON.stringify(previous)) await writeRecord(call, method, sceneId, ANIMATE_PUSH_STATE_KEY, next);
  return 'ok';
}

// ---------------------------------------------------------------------------------------------------------------
// The SDK surface
// ---------------------------------------------------------------------------------------------------------------

function infoFor(spec: AnimationSpec, known: Map<string, CensusRow>, pushState: PushState): AnimationInfo {
  const ref = (dbId: string): AnimateTrackRef => {
    const row = known.get(dbId);
    return { dbId, name: row?.name ?? dbId, missing: !row };
  };
  const onsetCount = pushState.pushed[spec.id]?.onsetCount;
  return {
    spec,
    targets: spec.targets.map(ref),
    sources: (spec.listen?.sources ?? []).map(ref),
    ...(onsetCount !== undefined ? { onsetCount } : {}),
  };
}

async function stateOf(call: CoreAnimateCall, sceneId: string): Promise<AnimateState> {
  const scene = sceneNow(sceneId);
  if (!scene) return { animations: [] };
  const [blob, pushState] = await Promise.all([readBlob(call, sceneId), readPushState(call, sceneId)]);
  const known = censusOf(scene);
  return { animations: (blob?.animations ?? []).map((spec) => infoFor(spec, known, pushState)) };
}

/** Specs + the census, from the document; a scene the document does not hold has none (a read never refuses). */
const getAnimateState: CoreAnimateHandler = async (call, [sceneId]) => {
  assertCapability(call);
  kit.docOrThrow();
  return stateOf(call, typeof sceneId === 'string' ? sceneId : '');
};

/**
 * The legacy `setAnimation` (upsert by `spec.id`): validated in the legacy order (structure, targets and sources in
 * the scene, slot conflicts), a frozen target's freeze lifted first, then the specs, the pushes and the push record,
 * all one undo step.
 */
const setAnimation: CoreAnimateHandler = async (call, args) => {
  const [sceneIdArg, specArg] = args;
  assertCapability(call);
  const sceneId = assertEditScene(call, sceneIdArg);
  const spec = specArg as AnimationSpec;
  validateAnimationSpec(spec);
  const scene = sceneOrThrow(sceneId, 'setAnimation');
  const known = censusOf(scene);
  const missingTargets = spec.targets.filter((t) => !known.has(t));
  if (missingTargets.length > 0) throw new PluginError('VALIDATION_ERROR', `Animation targets not found in this scene: ${missingTargets.join(', ')}`);
  const missingSources = (spec.listen?.sources ?? []).filter((s) => !known.has(s));
  if (missingSources.length > 0) throw new PluginError('VALIDATION_ERROR', `Listen sources not found in this scene: ${missingSources.join(', ')}`);
  await kit.hostingWrite(call, 'setAnimation', args, async () => {
    const blob = (await readBlob(call, sceneId)) ?? { version: 1 as const, animations: [] };
    const others = blob.animations.filter((a) => a.id !== spec.id);
    nameStep(others.length < blob.animations.length ? 'Change animation' : 'Add animation');
    const conflict = findSlotConflict(spec, others);
    if (conflict) {
      const claiming = others.find((a) => a.id === conflict.animationId);
      const trackName = known.get(conflict.trackDbId)?.name ?? conflict.trackDbId;
      throw new PluginError(
        'VALIDATION_ERROR',
        `'${spec.type}' conflicts with the enabled '${claiming?.type ?? conflict.animationId}' animation on "${trackName}" — ` +
          `both need the track's ${conflict.slot} slot. Disable one or retarget.`
      );
    }
    // S-602 (D33(g)): a fade is a derived lane; a lane the user drew is never overwritten, so the edit is refused
    // before anything is written (the panel shows it on the card).
    const mode = userMode();
    if (mode.kind === 'user' && spec.enabled && slotForType(spec.type) === 'volume-curve') {
      for (const id of spec.targets) {
        const t = trackNow(id);
        if (t && laneOwnedByUser(t)) {
          throw new PluginError(
            'VALIDATION_ERROR',
            laneOwnedMessage(t.name),
            { reason: 'LANE_OWNED_BY_USER', trackId: id }
          );
        }
      }
    }
    // The freeze gate (legacy): an animation on a frozen track would be inaudible, so the edit lifts the freeze first.
    if (spec.enabled) {
      // S-677 / D-527: every target is checked before any lift or write (a converted freeze that cannot be fully
      // restored is lifted by an explicit unfreeze only)
      for (const id of spec.targets) {
        const t = trackNow(id);
        const refusal = t && isCoreTrackFrozen(t) ? unrestorableEditRefusal(t, `add ${spec.type} animation`) : null;
        if (refusal) throw new PluginError('VALIDATION_ERROR', refusal.message, { reason: 'FREEZE_UNRESTORABLE', trackId: id, plugins: refusal.plugins, remediation: refusal.remediation });
      }
      for (const id of spec.targets) {
        const t = trackNow(id);
        if (t && isCoreTrackFrozen(t)) await liftCoreFreezeAfterEdit(id, `add ${spec.type} animation`);
      }
    }
    const previous = await readPushState(call, sceneId);
    const nextBlob: AnimateBlob = { version: 1, animations: [...others, spec] };
    await writeRecord(call, 'setAnimation', sceneId, ANIMATE_KEY, nextBlob);
    await applyScene(call, 'setAnimation', sceneId, nextBlob, previous, mode);
  });
  return stateOf(call, sceneId);
};

/** The legacy `removeAnimation`: the spec out, every slot it pushed cleared, one undo step. */
const removeAnimation: CoreAnimateHandler = async (call, args) => {
  const [sceneIdArg, animationId] = args;
  assertCapability(call);
  const sceneId = assertEditScene(call, sceneIdArg);
  sceneOrThrow(sceneId, 'removeAnimation');
  const blob = await readBlob(call, sceneId);
  if (blob) {
    await kit.hostingWrite(call, 'removeAnimation', args, async () => {
      nameStep('Remove animation');
      const previous = await readPushState(call, sceneId);
      const nextBlob: AnimateBlob = { version: 1, animations: blob.animations.filter((a) => a.id !== animationId) };
      await writeRecord(call, 'removeAnimation', sceneId, ANIMATE_KEY, nextBlob);
      await applyScene(call, 'removeAnimation', sceneId, nextBlob, previous, userMode());
    });
  }
  return stateOf(call, sceneId);
};

/**
 * The legacy `refreshAnimations` (system-facing, scene-explicit, never active-scene-asserted): a no-op when nothing is
 * configured or the scene is gone; else the scene re-applied in one write context. Unchanged pushes are not sent, so a
 * refresh after a change that moved nothing writes nothing.
 *
 * S-602: on an S-599 core every push is derived, its basis the `stackSeq` of the document the inputs (the blob, the
 * notes, the shape) are read from. DERIVED_STALE re-reads the document and re-derives once; a second is dropped.
 */
const refreshAnimations: CoreAnimateHandler = async (call, args) => {
  const [sceneIdArg] = args;
  assertCapability(call);
  const sceneId = typeof sceneIdArg === 'string' ? sceneIdArg : '';
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!sceneId || !sceneNow(sceneId)) return;
    // The basis first: every input below is read from this document (or a later one, which the core then refuses).
    const basis = coreStackSeq();
    const [blob, previous] = await Promise.all([readBlob(call, sceneId), readPushState(call, sceneId)]);
    if ((blob?.animations.length ?? 0) === 0 && Object.keys(previous.pushed).length === 0) return;
    const mode: PushMode = basis === null ? { kind: 'legacy' } : { kind: 'refresh', basis };
    const outcome = await kit.hostingWrite(call, 'refreshAnimations', args, () => applyScene(call, 'refreshAnimations', sceneId, blob, previous, mode));
    if (outcome === 'ok') return;
    const store = peekCoreDocumentStore();
    if (attempt === 0 && store) {
      console.info(`[CoreAnimate:${call.pluginId}] refresh of scene ${sceneId}: the undo stack moved under it (DERIVED_STALE): re-reading and re-deriving once`);
      try {
        await store.resync();
      } catch (err: unknown) {
        console.warn(`[CoreAnimate:${call.pluginId}] re-read failed: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
    }
  }
  console.info(`[CoreAnimate:${call.pluginId}] refresh of scene ${sceneId}: stale again; dropped (the stack move has its own refresh)`);
};

/**
 * The legacy `listSceneTracks` (the Animate panel's target picker, and every panel's reference list): the ACTIVE
 * scene's MIDI tracks, or those of the scene that is named, from the document (sample and audio tracks are `listSceneAudioTracks`'), any panel's,
 * read-only; `hasMidi` from the tracks' clips (one read).
 */
const listSceneTracks: CoreAnimateHandler = async (call, [named]): Promise<SceneTrackSummary[]> => {
  const doc = activeCoreDocument()?.doc;
  const sceneId = typeof named === 'string' ? named : call.activeSceneId;
  if (!doc || !sceneId) return [];
  const scene = findCoreScene(doc.project, sceneId)?.scene;
  if (!scene) return [];
  const tracks = scene.tracks.filter((t) => !isCoreAudioTrack(t));
  const store = peekCoreDocumentStore();
  const clips = tracks.length > 0 && store ? await store.getClips(tracks.map((t) => t.clipId)) : null;
  const withNotes = new Set((clips?.ok ? clips.data : []).filter((c) => c.notes.length > 0).map((c) => c.id));
  return tracks.map((t): SceneTrackSummary => {
    const role = coreTrackRole(t);
    return { dbId: t.id, name: t.name, ...(role ? { role } : {}), hasMidi: withNotes.has(t.clipId) };
  });
};

export const CORE_ANIMATE_HANDLERS: Readonly<Record<string, CoreAnimateHandler>> = {
  getAnimateState,
  setAnimation,
  removeAnimation,
  refreshAnimations,
  listSceneTracks,
};

// ---------------------------------------------------------------------------------------------------------------
// The refresh's inputs (sidechain-refresh-service.ts on core projects)
// ---------------------------------------------------------------------------------------------------------------

/**
 * The document change scopes (model `apply.rs` keys) that can move an animation's inputs: a clip's notes (a duck's
 * onsets), a track in or out or its meta (the census, a role), a scene in or out or its meter or length (the shape),
 * the project's tempo or meter (fades), and a resync. Animate's own writes (slots, a volume lane, the scene's data)
 * are none of these, so a refresh never triggers itself.
 */
export function isAnimateInputChange(scope: readonly string[]): boolean {
  return scope.some(
    (k) =>
      k === '*' ||
      /^clip:[^:]+:notes$/.test(k) ||
      /^track:[^:]+(:meta)?$/.test(k) ||
      /^scene:[^:]+(:meter|:lengthBars)?$/.test(k) ||
      /^project:[^:]+:(tempo|meter)$/.test(k)
  );
}

/**
 * The scenes of the open document whose data holds an Animate record, by the plugin that stored it. The snapshot
 * holds each key's ref only (D27 `{ref, blobs, ids, undo}`), so a listed scene may hold no animation any more (all
 * removed): its refresh reads the record and does nothing then.
 */
export function coreAnimateRefreshRows(): Array<{ pluginId: string; sceneId: string; animate: true }> {
  const doc = activeCoreDocument()?.doc;
  if (!doc) return [];
  const suffix = `/${ANIMATE_KEY}`;
  const rows: Array<{ pluginId: string; sceneId: string; animate: true }> = [];
  for (const { scene } of coreScenes(doc.project)) {
    for (const key of Object.keys(scene.data)) {
      if (key.endsWith(suffix) && key.length > suffix.length) rows.push({ pluginId: key.slice(0, -suffix.length), sceneId: scene.id, animate: true });
    }
  }
  return rows;
}
