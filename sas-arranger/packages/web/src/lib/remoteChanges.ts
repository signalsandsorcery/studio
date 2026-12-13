/**
 * Another device's edits, as this one shows them (S-199, D-081): a toast
 * "3 changes from your Mac · Undo", the changed sections and rows outlined
 * for a moment, and — for the lists of what didn't apply — each op said in
 * words. Undo sends the batch's exact inverse as NEW ops, field-filtered: a
 * field written since (here, or by the other device again) is kept. Pure,
 * tested.
 */
import {
  defaultInstanceLabel,
  fieldKeysOverlap,
  opFieldKeys,
  orderedInstances,
  sceneCounts,
  type ArrangementDoc,
  type InstanceId,
  type Op,
  type SceneCatalog,
  type TrackId,
  type VariantId,
} from '@signalsandsorcery/arranger-contract';

import { whoChanged, type Attribution } from './attribution';

/** "3 changes from your Mac". */
export function remoteChangeText(count: number, from: Attribution | null | undefined): string {
  return `${count} change${count === 1 ? '' : 's'} from ${whoChanged(from)}`;
}

/** The sections and rows a batch touched, in `doc` (the document after it): what to outline. */
export function changedTargets(ops: readonly Op[], doc: ArrangementDoc): { instanceIds: InstanceId[]; trackIds: TrackId[] } {
  const instances = new Set<string>();
  const variants = new Set<string>();
  const tracks = new Set<string>();
  const scenes = new Set<string>();
  for (const op of ops) {
    const o = op as unknown as Record<string, unknown>;
    for (const key of ['instanceId', 'newInstanceId']) if (typeof o[key] === 'string') instances.add(o[key] as string);
    for (const key of ['variantId', 'newVariantId']) if (typeof o[key] === 'string') variants.add(o[key] as string);
    const variant = o.variant as { id?: unknown } | undefined;
    if (variant && typeof variant.id === 'string') variants.add(variant.id);
    const init = o.newVariant as { variantId?: unknown } | undefined;
    if (init && typeof init.variantId === 'string') variants.add(init.variantId);
    if (typeof o.trackId === 'string') tracks.add(o.trackId);
    // A scene's level (S-270): every section that plays the scene.
    if (o.op === 'set_scene_gain' && typeof o.sceneId === 'string') scenes.add(o.sceneId);
    // A group's tracks reordered (S-285): the rows that moved.
    if (o.op === 'set_track_order' && Array.isArray(o.order)) for (const id of o.order) if (typeof id === 'string') tracks.add(id);
    // The pickup bars (S-385): the section they lead in to.
    if (o.op === 'set_pickup_bars') {
      const first = orderedInstances(doc)[0];
      if (first) instances.add(first.id);
    }
  }
  // A change inside a scene's content shows on every section that plays it.
  const instanceIds = orderedInstances(doc)
    .filter((inst) => instances.has(inst.id) || variants.has(inst.variantId) || scenes.has(doc.variants[inst.variantId]?.sceneId ?? ''))
    .map((inst) => inst.id);
  return { instanceIds, trackIds: [...tracks] as TrackId[] };
}

/**
 * Undo of the latest remote batch (the toast's Undo). `arm` holds its inverse;
 * every later write (`touched`: this device's edits and further remote
 * batches) is remembered by field, and `take` hands back the inverse minus
 * the ops on those fields.
 */
export class RemoteUndo {
  private inverse: Op[] = [];
  private later: string[] = [];

  arm(inverse: Op[]): void {
    this.inverse = inverse;
    this.later = [];
  }

  touched(ops: readonly Op[] | null): void {
    if (this.inverse.length === 0) return;
    this.later.push(...(ops === null ? ['*'] : ops.flatMap(opFieldKeys)));
  }

  /** The ops to send (and how many were kept as they are now); disarms. */
  take(): { ops: Op[]; skipped: number } {
    const ops = this.later.length === 0 ? this.inverse : this.inverse.filter((op) => !fieldKeysOverlap(opFieldKeys(op), this.later));
    const result = { ops, skipped: this.inverse.length - ops.length };
    this.arm([]);
    return result;
  }

  get armed(): boolean {
    return this.inverse.length > 0;
  }
}

/** An op in a few words, for "these didn't apply" lists: "mute kick1", "a fade on bass in Verse (2)". */
export function describeOp(op: Op, doc: ArrangementDoc | null, catalog: SceneCatalog): string {
  const track = (id: TrackId): string => catalog.tracks.find((t) => t.id === id)?.name ?? id;
  const labels = sectionLabels(doc, catalog);
  const section = (id: InstanceId): string => labels.byInstance.get(id) ?? 'a section';
  const inScene = (variantId: VariantId): string => {
    const names = labels.byVariant.get(variantId);
    return names && names.length > 0 ? ` in ${names.join(', ')}` : '';
  };
  switch (op.op) {
    case 'set_track_mute':
      return `${op.muted ? 'mute' : 'unmute'} ${track(op.trackId)}`;
    case 'set_track_solo':
      return `${op.soloed ? 'solo' : 'unsolo'} ${track(op.trackId)}`;
    case 'set_layer_play':
      return `${op.play === 'off' ? 'silence' : 'paint'} ${track(op.trackId)}${inScene(op.variantId)}`;
    case 'set_layer_fade':
      return `a fade on ${track(op.trackId)}${inScene(op.variantId)}`;
    case 'set_layer_splits':
      return `clips on ${track(op.trackId)}${inScene(op.variantId)}`;
    case 'set_layer_sub_bar':
      // S-373: what plays inside a bar (a trim, cut or paste by the beat).
      return `beats of ${track(op.trackId)}${inScene(op.variantId)}`;
    case 'set_clip_fade':
      // S-381: one clip's own fades / level.
      return `a clip's fade on ${track(op.trackId)}${inScene(op.variantId)}`;
    case 'set_clip_gain':
      return `a clip's level on ${track(op.trackId)}${inScene(op.variantId)}`;
    case 'set_layer_phase':
      return `the phase of ${track(op.trackId)}${inScene(op.variantId)}`;
    case 'set_layer_gain':
    case 'set_layer_gain_envelope':
      return `the level of ${track(op.trackId)}${inScene(op.variantId)}`;
    case 'set_treatment':
    case 'clear_treatment':
      return `a treatment on ${track(op.trackId)}${inScene(op.variantId)}`;
    case 'clear_layer':
    case 'put_layer':
      return `${track(op.trackId)}${inScene(op.variantId)}`;
    case 'insert_instance':
    case 'duplicate_instance':
      return 'a new section';
    case 'delete_instance':
      return `deleting ${section(op.instanceId)}`;
    case 'move_instance':
      return `moving ${section(op.instanceId)}`;
    case 'set_instance_label':
      return `renaming ${section(op.instanceId)}`;
    case 'set_instance_color':
      return `the colour of ${section(op.instanceId)}`;
    case 'make_unique':
    case 'set_instance_variant':
      return `the content of ${section(op.instanceId)}`;
    case 'set_variant_length':
      return `resizing${inScene(op.variantId)}`;
    case 'set_scene_gain':
      return `the level of ${catalog.scenes.find((s) => s.id === op.sceneId)?.name ?? 'a scene'}`;
    case 'set_scene_order':
      return 'the order of the scene groups';
    case 'set_pickup_bars':
      return 'the pickup bars';
    case 'set_instance_alt_pick':
      return `the take of ${section(op.instanceId)}`;
    case 'set_track_order':
      return `the order of ${catalog.scenes.find((s) => s.id === op.sceneId)?.name ?? 'a scene'}'s tracks`;
    default:
      return op.op.replace(/_/g, ' ');
  }
}

function sectionLabels(doc: ArrangementDoc | null, catalog: SceneCatalog): { byInstance: Map<string, string>; byVariant: Map<string, string[]> } {
  const byInstance = new Map<string, string>();
  const byVariant = new Map<string, string[]>();
  if (!doc) return { byInstance, byVariant };
  const counts = sceneCounts(doc);
  const seen = new Map<string, number>();
  for (const inst of orderedInstances(doc)) {
    const sceneId = doc.variants[inst.variantId]?.sceneId;
    const name = catalog.scenes.find((s) => s.id === sceneId)?.name ?? 'Section';
    const ordinal = (seen.get(sceneId ?? '') ?? 0) + 1;
    seen.set(sceneId ?? '', ordinal);
    const label = inst.label ?? defaultInstanceLabel(name, ordinal, counts.get(sceneId ?? '') ?? 1);
    byInstance.set(inst.id, label);
    byVariant.set(inst.variantId, [...(byVariant.get(inst.variantId) ?? []), label]);
  }
  return { byInstance, byVariant };
}
