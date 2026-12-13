/**
 * Field keys (S-196, S-195 P0): which fields an op writes, so two devices
 * editing one arrangement can tell when their edits collide ("newest edit
 * wins, per field", D-081). One function for every client — the desktop's own
 * copy missed four op types and diverged silently (B1). The table below must
 * name every op type: a new op without keys fails here.
 */
import { describe, expect, it } from 'vitest';

import { fieldKeysOverlap, OP_NAMES, opFieldKeys } from '../fieldKeys';
import type { InstanceId, Op, OpName, TrackId, VariantId } from '../types';

const I = (s: string) => s as InstanceId;
const V = (s: string) => s as VariantId;
const T = (s: string) => s as TrackId;

/** One op of every type, and the field keys it writes. */
const TABLE: { [K in OpName]: { op: Extract<Op, { op: K }>; keys: string[] } } = {
  insert_instance: {
    op: { op: 'insert_instance', instanceId: I('i9'), orderKey: 'a9', newVariant: { variantId: V('v9'), sceneId: 'sc_a' as never, lengthBars: 4 } },
    keys: ['inst:i9', 'var:v9'],
  },
  move_instance: { op: { op: 'move_instance', instanceId: I('i1'), orderKey: 'a5' }, keys: ['inst:i1:order'] },
  delete_instance: { op: { op: 'delete_instance', instanceId: I('i1') }, keys: ['inst:i1'] },
  duplicate_instance: {
    op: { op: 'duplicate_instance', sourceInstanceId: I('i1'), newInstanceId: I('i2'), orderKey: 'a2', linked: false, newVariantId: V('v2') },
    keys: ['inst:i2', 'var:v2'],
  },
  make_unique: { op: { op: 'make_unique', instanceId: I('i1'), newVariantId: V('v7') }, keys: ['inst:i1:variant', 'var:v7'] },
  set_instance_variant: { op: { op: 'set_instance_variant', instanceId: I('i1'), variantId: V('v2') }, keys: ['inst:i1:variant'] },
  set_instance_label: { op: { op: 'set_instance_label', instanceId: I('i1'), label: 'Drop' }, keys: ['inst:i1:label'] },
  set_instance_color: { op: { op: 'set_instance_color', instanceId: I('i1'), color: '#fff' }, keys: ['inst:i1:color'] },
  set_variant_length: { op: { op: 'set_variant_length', variantId: V('v1'), lengthBars: 8 }, keys: ['var:v1:length'] },
  set_variant_new_layers: { op: { op: 'set_variant_new_layers', variantId: V('v1'), newLayers: 'off' }, keys: ['var:v1:newLayers'] },
  save_variant_to_library: { op: { op: 'save_variant_to_library', variantId: V('v1'), name: 'a · full' }, keys: ['var:v1:library', 'var:v1:name'] },
  remove_variant_from_library: { op: { op: 'remove_variant_from_library', variantId: V('v1') }, keys: ['var:v1:library'] },
  rename_variant: { op: { op: 'rename_variant', variantId: V('v1'), name: 'b' }, keys: ['var:v1:name'] },
  put_variant: {
    op: { op: 'put_variant', variant: { id: V('v3'), sceneId: 'sc_a' as never, lengthBars: 4, newLayers: 'on', layers: {} } },
    keys: ['var:v3'],
  },
  delete_variant: { op: { op: 'delete_variant', variantId: V('v3') }, keys: ['var:v3'] },
  set_layer_play: { op: { op: 'set_layer_play', variantId: V('v1'), trackId: T('kick'), play: 'off' }, keys: ['var:v1:layer:kick:play'] },
  set_layer_fade: { op: { op: 'set_layer_fade', variantId: V('v1'), trackId: T('kick'), fadeInBeats: 2 }, keys: ['var:v1:layer:kick:fade'] },
  set_clip_fade: { op: { op: 'set_clip_fade', variantId: V('v1'), trackId: T('kick'), bar: 5, atBeats: 2, fadeOutBeats: 1 }, keys: ['var:v1:layer:kick:clip:5:2:fade'] },
  set_clip_gain: { op: { op: 'set_clip_gain', variantId: V('v1'), trackId: T('kick'), bar: 5, atBeats: 2, gainDb: -3 }, keys: ['var:v1:layer:kick:clip:5:2:gain'] },
  set_layer_gain: { op: { op: 'set_layer_gain', variantId: V('v1'), trackId: T('kick'), gainDb: -3 }, keys: ['var:v1:layer:kick:gain'] },
  set_layer_gain_envelope: {
    op: { op: 'set_layer_gain_envelope', variantId: V('v1'), trackId: T('kick'), points: [{ beat: 0, db: -3 }] },
    keys: ['var:v1:layer:kick:envelope'],
  },
  set_layer_splits: { op: { op: 'set_layer_splits', variantId: V('v1'), trackId: T('kick'), splits: [3] }, keys: ['var:v1:layer:kick:splits'] },
  set_layer_sub_bar: { op: { op: 'set_layer_sub_bar', variantId: V('v1'), trackId: T('kick'), subBar: { play: { '2': '0011' } } }, keys: ['var:v1:layer:kick:play:sub'] },
  set_layer_phase: { op: { op: 'set_layer_phase', variantId: V('v1'), trackId: T('kick'), phase: 'run' }, keys: ['var:v1:layer:kick:phase'] },
  clear_layer: { op: { op: 'clear_layer', variantId: V('v1'), trackId: T('kick') }, keys: ['var:v1:layer:kick'] },
  put_layer: { op: { op: 'put_layer', variantId: V('v1'), trackId: T('kick'), lane: { play: 'on' } }, keys: ['var:v1:layer:kick'] },
  set_treatment: {
    op: { op: 'set_treatment', variantId: V('v1'), trackId: T('kick'), treatment: { id: 'f', type: 'fill_roll8', bar: 4 } },
    keys: ['var:v1:layer:kick:treat:f'],
  },
  clear_treatment: { op: { op: 'clear_treatment', variantId: V('v1'), trackId: T('kick'), treatmentId: 'f' }, keys: ['var:v1:layer:kick:treat:f'] },
  create_arrangement: { op: { op: 'create_arrangement', arrangementId: 'arr' as never, projectId: 'p', name: 'A' }, keys: ['*'] },
  set_track_mute: { op: { op: 'set_track_mute', trackId: T('kick'), muted: true }, keys: ['track:kick:mute'] },
  set_track_solo: { op: { op: 'set_track_solo', trackId: T('kick'), soloed: true }, keys: ['track:kick:solo'] },
  set_scene_gain: { op: { op: 'set_scene_gain', sceneId: 'verse' as never, gain: { gainDb: 2, source: 'kick-match' } }, keys: ['scene:verse:gain'] },
  set_pickup_bars: { op: { op: 'set_pickup_bars', pickupBars: 2 }, keys: ['arr:pickup'] },
  set_scene_order: { op: { op: 'set_scene_order', order: ['chorus' as never, 'verse' as never] }, keys: ['layout:scenes'] },
  set_track_order: { op: { op: 'set_track_order', sceneId: 'verse' as never, order: ['kick' as never] }, keys: ['layout:tracks:verse'] },
  set_instance_alt_pick: { op: { op: 'set_instance_alt_pick', instanceId: 'i1' as never, groupId: 'g1', order: 1 }, keys: ['inst:i1:alt:g1'] },
  rename_arrangement: { op: { op: 'rename_arrangement', arrangementId: 'arr' as never, name: 'B' }, keys: ['arr:name'] },
  delete_arrangement: { op: { op: 'delete_arrangement', arrangementId: 'arr' as never }, keys: ['*'] },
};

describe('opFieldKeys', () => {
  it('names every op type (OP_NAMES is the whole Op union), each with at least one key', () => {
    expect([...OP_NAMES].sort()).toEqual(Object.keys(TABLE).sort());
    expect(new Set(OP_NAMES).size).toBe(OP_NAMES.length);
    for (const name of OP_NAMES) expect(opFieldKeys(TABLE[name].op).length, name).toBeGreaterThan(0);
  });

  it('the key table, op by op', () => {
    for (const name of Object.keys(TABLE) as OpName[]) expect([name, opFieldKeys(TABLE[name].op)]).toEqual([name, TABLE[name].keys]);
  });

  it("a newer peer's op type this contract doesn't know: no keys (applyOps drops it with a note anyway)", () => {
    expect(opFieldKeys({ op: 'set_layer_wobble', variantId: 'v1', trackId: 'kick' } as unknown as Op)).toEqual([]);
  });
});

describe('collisions: per field, prefix-aware', () => {
  const keys = (...ops: Op[]) => ops.flatMap(opFieldKeys);
  const collide = (a: Op, b: Op) => fieldKeysOverlap(opFieldKeys(a), opFieldKeys(b));

  it('row mute / solo (B1): the same flag on the same row collides; mute vs solo, or another row, does not', () => {
    const mute = TABLE.set_track_mute.op;
    expect(collide(mute, { op: 'set_track_mute', trackId: T('kick'), muted: false })).toBe(true);
    expect(collide(mute, { op: 'set_track_mute', trackId: T('bass'), muted: true })).toBe(false);
    expect(collide(mute, TABLE.set_track_solo.op)).toBe(false);
    expect(collide(TABLE.set_track_solo.op, { op: 'set_track_solo', trackId: T('kick'), soloed: false })).toBe(true);
    // A row's state is not a lane's: lane edits never collide with it.
    expect(collide(mute, TABLE.clear_layer.op)).toBe(false);
  });

  it('gain envelope (B1): collides with itself and with whole-lane / whole-variant ops, not with gain or play', () => {
    const env = TABLE.set_layer_gain_envelope.op;
    expect(collide(env, { op: 'set_layer_gain_envelope', variantId: V('v1'), trackId: T('kick'), points: null })).toBe(true);
    expect(collide(env, TABLE.put_layer.op)).toBe(true);
    expect(collide(env, TABLE.clear_layer.op)).toBe(true);
    expect(collide(env, { op: 'delete_variant', variantId: V('v1') })).toBe(true);
    expect(collide(env, TABLE.set_layer_gain.op)).toBe(false);
    expect(collide(env, TABLE.set_layer_play.op)).toBe(false);
    expect(collide(env, { op: 'set_layer_gain_envelope', variantId: V('v1'), trackId: T('bass'), points: null })).toBe(false);
  });

  it('clip splits (B1): collide with themselves and whole-lane ops, not with play or fades on the lane', () => {
    const splits = TABLE.set_layer_splits.op;
    expect(collide(splits, { op: 'set_layer_splits', variantId: V('v1'), trackId: T('kick'), splits: null })).toBe(true);
    expect(collide(splits, TABLE.put_layer.op)).toBe(true);
    expect(collide(splits, TABLE.set_layer_play.op)).toBe(false);
    expect(collide(splits, TABLE.set_layer_fade.op)).toBe(false);
    expect(collide(splits, { op: 'set_layer_splits', variantId: V('v2'), trackId: T('kick'), splits: [2] })).toBe(false);
  });

  it('prefixes: a deleted instance collides with its label; a whole-doc op with everything', () => {
    expect(collide(TABLE.delete_instance.op, TABLE.set_instance_label.op)).toBe(true);
    expect(collide(TABLE.delete_instance.op, { op: 'set_instance_label', instanceId: I('i10'), label: 'x' })).toBe(false); // i1 is not a prefix of i10
    expect(collide(TABLE.delete_arrangement.op, TABLE.set_track_mute.op)).toBe(true);
    expect(fieldKeysOverlap(keys(TABLE.set_layer_play.op, TABLE.set_track_mute.op), keys(TABLE.set_track_solo.op))).toBe(false);
    expect(fieldKeysOverlap([], keys(TABLE.delete_arrangement.op))).toBe(false);
  });
});
