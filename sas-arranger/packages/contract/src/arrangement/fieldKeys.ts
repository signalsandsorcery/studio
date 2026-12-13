/**
 * Field keys (S-196, S-195 P0): the fields an op WRITES, as path-like keys
 * ("var:v1:layer:kick:fade", "track:kick:mute"), so two devices editing one
 * arrangement can tell when their edits collide — D-081's "newest edit wins,
 * per field": a pending local op and a remote op collide when a key of one is
 * a key of the other or a prefix of it at a ':' boundary (deleting "inst:i1"
 * collides with "inst:i1:label", not with "inst:i10"). "*" is the whole
 * document. ONE definition for every client (the desktop's own copy missed
 * four op types and diverged silently — B1); `opFieldKeys` is exhaustive over
 * the Op union, and `OP_NAMES` must list every op type, so a new op cannot
 * ship without keys.
 */
import type { Op, OpName } from './types';

/** Every op type, checked against the Op union at compile time (a missing or extra name fails the build). */
const OP_NAME_TABLE = {
  insert_instance: true,
  move_instance: true,
  delete_instance: true,
  duplicate_instance: true,
  make_unique: true,
  set_instance_variant: true,
  set_instance_label: true,
  set_instance_color: true,
  set_variant_length: true,
  set_variant_new_layers: true,
  save_variant_to_library: true,
  remove_variant_from_library: true,
  rename_variant: true,
  put_variant: true,
  delete_variant: true,
  set_layer_play: true,
  set_layer_fade: true,
  set_clip_fade: true,
  set_clip_gain: true,
  set_layer_gain: true,
  set_layer_gain_envelope: true,
  set_layer_splits: true,
  set_layer_sub_bar: true,
  set_layer_phase: true,
  clear_layer: true,
  put_layer: true,
  set_treatment: true,
  clear_treatment: true,
  create_arrangement: true,
  set_track_mute: true,
  set_track_solo: true,
  set_scene_gain: true,
  set_pickup_bars: true,
  set_scene_order: true,
  set_track_order: true,
  set_instance_alt_pick: true,
  rename_arrangement: true,
  delete_arrangement: true,
} as const satisfies Record<OpName, true>;

/** Every op type this contract knows. */
export const OP_NAMES: readonly OpName[] = Object.keys(OP_NAME_TABLE) as OpName[];

/** The whole document (create / delete arrangement): collides with every key. */
const WHOLE_DOC = '*';

/**
 * The field keys `op` writes. An op type this contract doesn't know (a newer
 * peer's) has none — applyOps drops it with a reason anyway.
 */
export function opFieldKeys(op: Op): string[] {
  const lane = (o: { variantId: string; trackId: string }): string => `var:${o.variantId}:layer:${o.trackId}`;
  switch (op.op) {
    case 'insert_instance':
      return op.newVariant ? [`inst:${op.instanceId}`, `var:${op.newVariant.variantId}`] : [`inst:${op.instanceId}`];
    case 'move_instance':
      return [`inst:${op.instanceId}:order`];
    case 'delete_instance':
      return [`inst:${op.instanceId}`];
    case 'duplicate_instance':
      return op.newVariantId ? [`inst:${op.newInstanceId}`, `var:${op.newVariantId}`] : [`inst:${op.newInstanceId}`];
    case 'make_unique':
      return [`inst:${op.instanceId}:variant`, `var:${op.newVariantId}`];
    case 'set_instance_variant':
      return [`inst:${op.instanceId}:variant`];
    case 'set_instance_label':
      return [`inst:${op.instanceId}:label`];
    case 'set_instance_color':
      return [`inst:${op.instanceId}:color`];
    case 'set_variant_length':
      return [`var:${op.variantId}:length`];
    case 'set_variant_new_layers':
      return [`var:${op.variantId}:newLayers`];
    case 'save_variant_to_library':
      return op.name !== undefined ? [`var:${op.variantId}:library`, `var:${op.variantId}:name`] : [`var:${op.variantId}:library`];
    case 'remove_variant_from_library':
      return [`var:${op.variantId}:library`];
    case 'rename_variant':
      return [`var:${op.variantId}:name`];
    case 'put_variant':
      return [`var:${op.variant.id}`];
    case 'delete_variant':
      return [`var:${op.variantId}`];
    case 'set_layer_play':
      return [`${lane(op)}:play`];
    case 'set_layer_fade':
      return [`${lane(op)}:fade`];
    case 'set_clip_fade':
      // One clip's fades (S-381): never the lane default's key, so a clip edit and a lane-fade edit merge.
      return [`${lane(op)}:clip:${op.bar}:${op.atBeats}:fade`];
    case 'set_clip_gain':
      return [`${lane(op)}:clip:${op.bar}:${op.atBeats}:gain`];
    case 'set_layer_gain':
      return [`${lane(op)}:gain`];
    case 'set_layer_gain_envelope':
      return [`${lane(op)}:envelope`];
    case 'set_layer_splits':
      return [`${lane(op)}:splits`];
    case 'set_layer_sub_bar':
      // It refines the play mask: it collides with a set_layer_play of the lane (prefix) and with itself.
      return [`${lane(op)}:play:sub`];
    case 'set_layer_phase':
      return [`${lane(op)}:phase`];
    case 'clear_layer':
    case 'put_layer':
      return [lane(op)];
    case 'set_treatment':
      return [`${lane(op)}:treat:${op.treatment.id}`];
    case 'clear_treatment':
      return [`${lane(op)}:treat:${op.treatmentId}`];
    case 'set_track_mute':
      return [`track:${op.trackId}:mute`];
    case 'set_track_solo':
      return [`track:${op.trackId}:solo`];
    case 'set_scene_gain':
      return [`scene:${op.sceneId}:gain`];
    case 'set_pickup_bars':
      return ['arr:pickup'];
    case 'set_scene_order':
      return ['layout:scenes'];
    case 'set_track_order':
      return [`layout:tracks:${op.sceneId}`];
    case 'set_instance_alt_pick':
      return [`inst:${op.instanceId}:alt:${op.groupId}`];
    case 'rename_arrangement':
      return ['arr:name'];
    case 'create_arrangement':
    case 'delete_arrangement':
      return [WHOLE_DOC];
    default: {
      const unknown: never = op;
      void unknown;
      return [];
    }
  }
}

const keysOverlap = (a: string, b: string): boolean =>
  a === WHOLE_DOC || b === WHOLE_DOC || a === b || a.startsWith(`${b}:`) || b.startsWith(`${a}:`);

/** Do two sets of field keys collide (equal, or one a ':'-prefix of the other; "*" collides with all)? */
export function fieldKeysOverlap(a: readonly string[], b: readonly string[]): boolean {
  return a.some((x) => b.some((y) => keysOverlap(x, y)));
}
