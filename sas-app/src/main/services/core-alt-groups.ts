/**
 * S-639 B7 (D-499 headless parity): alt-track groups on a project of the engine core. The legacy groups are two
 * music-DB columns (`tracks.alt_group_id` / `alt_group_order`, Migration 080, alt-track-group-service.ts); on a core
 * project the membership is the track's typed pair (S-674 part A, core l2-package cfab5d65): `Track.altGroupId` /
 * `altOrder` (the contract's flat `CatalogTrack` fields, both or neither, absent when none), written by
 * `track.setAltGroup {trackId, altGroupId, altOrder}` (batchable, undoable; both null leaves the group). It lives in the
 * project document, travels with the track (a scene duplicate copies it: the id is opaque and scoped to its scene),
 * and a group edit is ONE batch: one undo step. The music DB is never read nor written (D-488). This module is the ONLY
 * reader and writer of the pair (the first B7 build's `meta['app.altGroup']` is core-reserved now: never set).
 *
 * The core's limits are checked here first, in words: a group id is 1-64 bytes of `[A-Za-z0-9_-]` (the minted ids are
 * uuids), an order is at most 1023, and a scene holds at most 32 groups (`MODEL_LIMIT_EXCEEDED {kind: "altGroups"}`).
 *
 * The rules are the legacy service's exactly (the same AltGroupError codes and words): units of one scene and one
 * owning panel (`app.owner`, the legacy `tracks.plugin_id`), at least two units for a new group, an extension keeps
 * the members' orders and appends new units, a unit mixing two existing orders is refused, a track in two units is
 * refused, and a group with one distinct order left dissolves. A loops-panel sample track (`app.sample`, the legacy
 * `sample_tracks` table) is not a generator track and is refused as the legacy lookup refuses it (TRACK_NOT_FOUND).
 *
 * Since S-674 part B the core rotates the groups itself (one unit per deck-A loop; its pins and pointer are run state,
 * served by `altGroups.getState` / `altGroups.setPinned`, core-alt-rotation.ts), and since part C (S-726) every
 * render bakes one unit per group (the app's export list subtracts the same bake: core-scene-export.ts), so a panel's
 * grouping and drum_fills are served on core (S-740).
 * Since part A the core's own catalog (`catalog_of`) carries the pair, so arrangement picks and the stagger play.
 */

import { randomUUID } from 'crypto';
import { AltGroupError, type AltGroup, type AltUnitInput } from './alt-track-group-service';
import { coreScenes, findCoreScene, type CoreDocument, type CoreProjectModel, type CoreScene, type CoreTrack } from './core-document';
import type { CoreIntent, CoreWriteFailure, CoreWriteResult, CoreSubmitReply } from './core-intents';
import { META_REGISTRY } from './core-meta';
import { activeCoreDocument, peekCoreDocumentStore } from './core-document-runtime';
import { submitCoreIntents } from './core-write-context';

/** S-674 part A: the core's alt-group limits (sas_model `alt_group`). */
export const CORE_ALT_GROUP_ID = /^[A-Za-z0-9_-]{1,64}$/;
export const CORE_ALT_MAX_ORDER = 1023;
export const CORE_ALT_MAX_GROUPS_PER_SCENE = 32;

/** A plan the core's limits refuse (the group count of a scene, the highest order): said in words, nothing sent. */
export class CoreAltLimitError extends Error {
  constructor(
    public readonly code: 'TOO_MANY_GROUPS' | 'ORDER_LIMIT',
    message: string
  ) {
    super(message);
    this.name = 'CoreAltLimitError';
  }
}

export interface CoreAltMembership {
  groupId: string;
  order: number;
}

/** A core track's group membership (the typed pair), or null when it is in none. */
export function coreAltMembership(track: CoreTrack): CoreAltMembership | null {
  if (typeof track.altGroupId !== 'string' || track.altGroupId.length === 0 || typeof track.altOrder !== 'number') return null;
  return { groupId: track.altGroupId, order: track.altOrder };
}

/** A uuid: the core's id grammar holds it (36 bytes of [0-9a-f-]). */
function mintAltGroupId(): string {
  return randomUUID();
}

function ownerOf(track: CoreTrack): string | null {
  const v = track.meta[META_REGISTRY.track.owner];
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/**
 * A track the legacy `tracks` table would hold: not a loops-panel sample track (`meta['app.sample']` naming a library
 * sample, core-sample-tracks.ts `coreSampleRecord`; read here directly so this module imports no host module).
 */
export function isCoreAltEligible(track: CoreTrack): boolean {
  const v = track.meta[META_REGISTRY.track.sample];
  const sampleId = typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>).sampleId : undefined;
  return !(typeof sampleId === 'string' && sampleId.length > 0);
}

/**
 * The scene's groups in the legacy `loadAltGroupsForScene` shape (`dbId` and `engineTrackId` are the track id: one
 * value on core projects), members by order then document order (the legacy `created_at`), groups by id.
 */
export function coreAltGroupsForScene(scene: CoreScene): AltGroup[] {
  const byGroup = new Map<string, Array<{ m: AltGroup['members'][number]; at: number }>>();
  scene.tracks.forEach((t, at) => {
    const a = coreAltMembership(t);
    if (!a) return;
    const list = byGroup.get(a.groupId) ?? [];
    list.push({ m: { dbId: t.id, engineTrackId: t.id, order: a.order, dbMuted: t.muted, displayName: t.name }, at });
    byGroup.set(a.groupId, list);
  });
  return [...byGroup.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([groupId, list]) => ({ groupId, members: list.sort((x, y) => x.m.order - y.m.order || x.at - y.at).map((x) => x.m) }));
}

/** One membership write: a track's new `{id, order}`, or null to clear it. */
export interface CoreAltWrite {
  trackId: string;
  membership: CoreAltMembership | null;
}

/**
 * The legacy `groupTracksAsAlternatives` over a core scene: validates and plans every write before any is sent (no
 * partial groups). Throws AltGroupError with the legacy codes and words.
 */
export function planCoreAltGroup(
  scene: CoreScene,
  members: ReadonlyArray<AltUnitInput>,
  mintId: () => string = mintAltGroupId
): { groupId: string; writes: CoreAltWrite[] } {
  const units: string[][] = [];
  const seenString = new Set<string>();
  const seenAll = new Set<string>();
  for (const input of members) {
    if (typeof input === 'string') {
      if (seenString.has(input)) continue;
      if (seenAll.has(input)) throw new AltGroupError('DUPLICATE_TRACK', `Track "${input}" appears in more than one unit`);
      seenString.add(input);
      seenAll.add(input);
      units.push([input]);
    } else {
      const ids = [...new Set(input)];
      if (ids.length === 0) continue;
      for (const id of ids) {
        if (seenAll.has(id)) throw new AltGroupError('DUPLICATE_TRACK', `Track "${id}" appears in more than one unit`);
        seenAll.add(id);
      }
      units.push(ids);
    }
  }
  if (units.length === 0) throw new AltGroupError('TOO_FEW_TRACKS', 'An alternatives group needs at least 2 units');

  const byId = new Map<string, CoreTrack>();
  for (const unit of units) {
    for (const id of unit) {
      const t = scene.tracks.find((x) => x.id === id);
      if (!t || !isCoreAltEligible(t)) throw new AltGroupError('TRACK_NOT_FOUND', `Track "${id}" not found in this scene — alternatives must all live in one scene`);
      byId.set(id, t);
    }
  }
  const tracks = [...byId.values()];
  if (new Set(tracks.map((t) => ownerOf(t) ?? '')).size > 1) {
    throw new AltGroupError('CROSS_PANEL', 'Alternatives must belong to the same panel (v1 groups are same-panel only)');
  }
  const existing = new Set(tracks.map((t) => coreAltMembership(t)?.groupId).filter((g): g is string => typeof g === 'string'));
  if (existing.size > 1) {
    throw new AltGroupError('SPANS_MULTIPLE_GROUPS', 'Tracks span two existing alternatives groups — remove members from one group first');
  }
  if (existing.size === 0 && units.length < 2) throw new AltGroupError('TOO_FEW_TRACKS', 'An alternatives group needs at least 2 units');

  const groupId = existing.size === 1 ? [...existing][0] : mintId();
  if (existing.size === 0) {
    const groups = new Set(scene.tracks.map((t) => coreAltMembership(t)?.groupId).filter((g): g is string => typeof g === 'string'));
    if (groups.size >= CORE_ALT_MAX_GROUPS_PER_SCENE) {
      throw new CoreAltLimitError('TOO_MANY_GROUPS', `The scene already holds ${groups.size} alternatives groups, the most a scene can hold — remove one first`);
    }
  }
  const orders = scene.tracks.map((t) => coreAltMembership(t)).filter((a): a is CoreAltMembership => a !== null && a.groupId === groupId).map((a) => a.order);
  let nextOrder = (orders.length > 0 ? Math.max(...orders) : -1) + 1;
  const writes: CoreAltWrite[] = [];
  for (const unit of units) {
    const unitTracks = unit.map((id) => byId.get(id) as CoreTrack);
    const unitOrders = new Set(
      unitTracks.map((t) => coreAltMembership(t)).filter((a): a is CoreAltMembership => a !== null && a.groupId === groupId).map((a) => a.order)
    );
    if (unitOrders.size > 1) throw new AltGroupError('UNIT_SPANS_ORDERS', 'A unit mixes members of two existing alternatives — split them first');
    const order = unitOrders.size === 1 ? [...unitOrders][0] : nextOrder++;
    if (order > CORE_ALT_MAX_ORDER) throw new CoreAltLimitError('ORDER_LIMIT', `An alternatives group holds at most ${CORE_ALT_MAX_ORDER + 1} units`);
    for (const t of unitTracks) {
      if (coreAltMembership(t)?.groupId === groupId) continue;
      writes.push({ trackId: t.id, membership: { groupId, order } });
    }
  }
  return { groupId, writes };
}

export interface CoreAltRemoval {
  removed: boolean;
  groupId: string | null;
  dissolvedGroupId: string | null;
  /** The tracks whose membership is cleared (the track itself first, as the legacy `cleared`). */
  cleared: Array<{ dbId: string; engineTrackId: string; dbMuted: boolean }>;
  writes: CoreAltWrite[];
}

/**
 * The legacy `removeTrackFromAltGroup` (`unit` false) / `removeUnitFromAltGroup` (`unit` true) over a core scene,
 * with the same dissolve rule (one distinct order left: every remaining member is cleared too). Throws
 * TRACK_NOT_FOUND when the scene holds no such track.
 */
export function planCoreAltRemoval(scene: CoreScene, trackId: string, unit: boolean): CoreAltRemoval {
  const track = scene.tracks.find((t) => t.id === trackId);
  if (!track) throw new AltGroupError('TRACK_NOT_FOUND', `Track "${trackId}" not found`);
  const a = coreAltMembership(track);
  if (!a) return { removed: false, groupId: null, dissolvedGroupId: null, cleared: [], writes: [] };
  const members = scene.tracks.filter((t) => coreAltMembership(t)?.groupId === a.groupId);
  const leaving = unit ? members.filter((t) => coreAltMembership(t)?.order === a.order) : [track];
  const ordered = [track, ...leaving.filter((t) => t.id !== track.id)];
  const left = members.filter((t) => !leaving.includes(t));
  const dissolves = left.length > 0 && new Set(left.map((t) => coreAltMembership(t)?.order ?? 0)).size <= 1;
  const clearedTracks = dissolves ? [...ordered, ...left] : ordered;
  return {
    removed: true,
    groupId: a.groupId,
    dissolvedGroupId: dissolves ? a.groupId : null,
    cleared: clearedTracks.map((t) => ({ dbId: t.id, engineTrackId: t.id, dbMuted: t.muted })),
    writes: clearedTracks.map((t) => ({ trackId: t.id, membership: null })),
  };
}

/** The `track.setAltGroup` intents of a plan (one per track; sent as one batch: one undo step; null/null leaves). */
export function coreAltIntents(writes: readonly CoreAltWrite[]): CoreIntent[] {
  return writes.map((w): CoreIntent => ({
    command: 'track.setAltGroup',
    params: { trackId: w.trackId, altGroupId: w.membership ? w.membership.groupId : null, altOrder: w.membership ? w.membership.order : null },
  }));
}

/** How many times a group write re-reads and re-plans after SEQ_CONFLICT (another edit landed in between). */
export const CORE_ALT_SEQ_RETRIES = 2;

export type CoreAltCommit<P> = { ok: true; plan: P; seq: number | null } | { ok: false; failure: CoreWriteFailure } | { ok: false; notLoaded: true };

/**
 * Plan against the document held now and send the plan's writes as ONE batch with that document's `baseSeq`; a
 * SEQ_CONFLICT re-reads and re-plans (bounded). A plan with no writes sends nothing. `plan` may throw AltGroupError.
 */
export async function commitCoreAltPlan<P extends { writes: CoreAltWrite[] }>(plan: (doc: CoreDocument) => P): Promise<CoreAltCommit<P>> {
  for (let attempt = 0; ; attempt++) {
    const held = activeCoreDocument();
    if (!held) return { ok: false, notLoaded: true };
    const p = plan(held.doc);
    if (p.writes.length === 0) return { ok: true, plan: p, seq: null };
    const r: CoreWriteResult<CoreSubmitReply & { caughtUp: boolean }> = await submitCoreIntents(coreAltIntents(p.writes), { baseSeq: held.doc.seq, baseEpoch: held.doc.openEpoch });
    if (r.ok) return { ok: true, plan: p, seq: r.data.seq };
    const f = r as CoreWriteFailure;
    if (f.errorCode !== 'SEQ_CONFLICT' || attempt >= CORE_ALT_SEQ_RETRIES) return { ok: false, failure: f };
    const store = peekCoreDocumentStore();
    if (store?.getDocument()) await store.resync();
  }
}

/** The scene of a track in the document, or null. */
export function coreSceneOfTrack(p: CoreProjectModel, trackId: string): CoreScene | null {
  for (const { scene } of coreScenes(p)) if (scene.tracks.some((t) => t.id === trackId)) return scene;
  return null;
}

/** A scene of the document by id, or null. */
export function coreSceneById(p: CoreProjectModel, sceneId: string): CoreScene | null {
  return findCoreScene(p, sceneId)?.scene ?? null;
}
