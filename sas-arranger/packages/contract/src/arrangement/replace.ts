/**
 * Replace a document's arrangement with another's in ONE batch (S-199; moved
 * here from the desktop's sync service, where it was `replaceWithOps`, so the
 * web's "Restore this version" and the desktop's "use this proposal" are the
 * same ops): applied to `current`, the batch gives `target`'s timeline and
 * scene contents. Its inverse (applyOps returns it) is exactly the previous
 * document — one undo step, sent as new ops (D-081), never a rewind.
 *
 * - Only what differs is written, with the most specific op (a moved section is
 *   a move_instance, a relabel a set_instance_label), so a restore collides
 *   with another device's edits only where it really changes something.
 * - A variant the user saved to the library stays, keeping its library name.
 * - Mute / solo (`trackStates`) are kept unless `trackStates: true`, scene
 *   gains (S-270) unless `sceneGains: true`, and the Arrange view's row order
 *   (S-284) unless `layout: true`, and each section's take picks (S-319)
 *   unless `altPicks: true` (a version restore brings them all back; a
 *   proposal never had any). The name is kept. A NEW section always brings
 *   its picks. The pickup bars (S-385) are `target`'s unless `keepPickup:
 *   true` — they are the timeline's, so a sync replace must never leave them
 *   behind.
 *
 * Order matters: variants are put before the instances that use them, and
 * instances are deleted only after every insert, so a delete's
 * unreferenced-variant collection never takes a variant `target` still uses.
 */
import { canonicalJson } from './canonical';
import { orderedInstances } from './order';
import type { ArrangementDoc, Instance, Op, SceneId, TrackId, Variant } from './types';

export interface ReplaceDocOptions {
  /** Also make every row's mute / solo `target`'s. */
  trackStates?: boolean;
  /** Also make every scene's gain (S-270) `target`'s. */
  sceneGains?: boolean;
  /** Also make the row order (S-284 / S-285) `target`'s. */
  layout?: boolean;
  /** Also make every section's take picks (S-319) `target`'s. */
  altPicks?: boolean;
  /** Keep `current`'s pickup bars (S-385) instead of taking `target`'s (a proposal that never had any). */
  keepPickup?: boolean;
}

export function replaceDocOps(current: ArrangementDoc, target: ArrangementDoc, opts: ReplaceDocOptions = {}): Op[] {
  const ops: Op[] = [];

  // 1. The variants `target` has, as it has them (a library variant of ours stays in the library, with its name).
  for (const variant of Object.values(target.variants).sort(byId)) {
    const mine = current.variants[variant.id];
    const kept: Variant = mine?.inLibrary ? { ...variant, inLibrary: true as const, ...(mine.name !== undefined ? { name: mine.name } : {}) } : variant;
    if (!mine || canonicalJson(mine) !== canonicalJson(kept)) ops.push({ op: 'put_variant', variant: kept });
  }

  // 2. New sections, in target order.
  const targetInstances = orderedInstances(target);
  for (const inst of targetInstances) {
    if (current.instances[inst.id]) continue;
    ops.push({
      op: 'insert_instance',
      instanceId: inst.id,
      orderKey: inst.orderKey,
      variantId: inst.variantId,
      ...(inst.label !== undefined ? { label: inst.label } : {}),
      ...(inst.color !== undefined ? { color: inst.color } : {}),
      ...(inst.altPicks ? { altPicks: inst.altPicks } : {}),
    });
  }

  // 3. Sections in both: only the fields that differ.
  for (const inst of targetInstances) {
    const mine = current.instances[inst.id];
    if (!mine) continue;
    ops.push(...instanceChanges(mine, inst, opts.altPicks === true));
  }

  // 4. Sections `target` doesn't have (after the inserts: their variants may be in use again).
  for (const inst of orderedInstances(current)) {
    if (!target.instances[inst.id]) ops.push({ op: 'delete_instance', instanceId: inst.id });
  }

  // 5. Our variants `target` doesn't have and the library doesn't keep (idempotent if a delete already collected one).
  for (const variant of Object.values(current.variants).sort(byId)) {
    if (!variant.inLibrary && !target.variants[variant.id]) ops.push({ op: 'delete_variant', variantId: variant.id });
  }

  // 6. Mute / solo, on request.
  if (opts.trackStates) {
    const rows = new Set<TrackId>([...(Object.keys(current.trackStates ?? {}) as TrackId[]), ...(Object.keys(target.trackStates ?? {}) as TrackId[])]);
    for (const trackId of [...rows].sort()) {
      const was = current.trackStates?.[trackId] ?? {};
      const now = target.trackStates?.[trackId] ?? {};
      if (!!was.muted !== !!now.muted) ops.push({ op: 'set_track_mute', trackId, muted: !!now.muted });
      if (!!was.soloed !== !!now.soloed) ops.push({ op: 'set_track_solo', trackId, soloed: !!now.soloed });
    }
  }

  // 7. Scene gains, on request.
  if (opts.sceneGains) {
    const scenes = new Set<SceneId>([...(Object.keys(current.sceneGains ?? {}) as SceneId[]), ...(Object.keys(target.sceneGains ?? {}) as SceneId[])]);
    for (const sceneId of [...scenes].sort()) {
      const was = current.sceneGains?.[sceneId] ?? null;
      const now = target.sceneGains?.[sceneId] ?? null;
      if (canonicalJson(was) !== canonicalJson(now)) ops.push({ op: 'set_scene_gain', sceneId, gain: now });
    }
  }

  // 8. The row order, on request.
  if (opts.layout) {
    const was = current.layout?.sceneOrder ?? null;
    const now = target.layout?.sceneOrder ?? null;
    if (canonicalJson(was) !== canonicalJson(now)) ops.push({ op: 'set_scene_order', order: now });
    const groups = new Set<SceneId>([
      ...(Object.keys(current.layout?.trackOrder ?? {}) as SceneId[]),
      ...(Object.keys(target.layout?.trackOrder ?? {}) as SceneId[]),
    ]);
    for (const sceneId of [...groups].sort()) {
      const before = current.layout?.trackOrder?.[sceneId] ?? null;
      const after = target.layout?.trackOrder?.[sceneId] ?? null;
      if (canonicalJson(before) !== canonicalJson(after)) ops.push({ op: 'set_track_order', sceneId, order: after });
    }
  }

  // 9. The pickup bars (S-385): the timeline's, so `target`'s unless asked to keep ours.
  if (!opts.keepPickup && (current.pickupBars ?? 0) !== (target.pickupBars ?? 0)) ops.push({ op: 'set_pickup_bars', pickupBars: target.pickupBars ?? null });
  return ops;
}

const byId = (a: { id: string }, b: { id: string }): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function instanceChanges(mine: Instance, theirs: Instance, altPicks: boolean): Op[] {
  const ops: Op[] = [];
  if (altPicks) {
    const groups = new Set([...Object.keys(mine.altPicks ?? {}), ...Object.keys(theirs.altPicks ?? {})]);
    for (const groupId of [...groups].sort()) {
      const was = mine.altPicks?.[groupId] ?? null;
      const now = theirs.altPicks?.[groupId] ?? null;
      if (was !== now) ops.push({ op: 'set_instance_alt_pick', instanceId: mine.id, groupId, order: now });
    }
  }
  if (mine.orderKey !== theirs.orderKey) ops.push({ op: 'move_instance', instanceId: mine.id, orderKey: theirs.orderKey });
  if (mine.variantId !== theirs.variantId) ops.push({ op: 'set_instance_variant', instanceId: mine.id, variantId: theirs.variantId });
  if ((mine.label ?? null) !== (theirs.label ?? null)) ops.push({ op: 'set_instance_label', instanceId: mine.id, label: theirs.label ?? null });
  if ((mine.color ?? null) !== (theirs.color ?? null)) ops.push({ op: 'set_instance_color', instanceId: mine.id, color: theirs.color ?? null });
  return ops;
}
