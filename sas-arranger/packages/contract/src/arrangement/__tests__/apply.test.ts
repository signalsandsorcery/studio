/**
 * The ops engine (plan §1.3, D12): semantics of every op, drops with reasons,
 * variant GC, immutability, and — property-tested — exact inverses: undo is
 * "apply the inverse", redo is "apply the inverse's inverse", and replaying
 * `applied` from the same start reaches the same document.
 */
import { describe, expect, it } from 'vitest';

import { applyOps, barsOn, emptyDoc, resolveLayerPlay, validateDoc, variantUsage } from '../apply';
import { keyBetween, orderedInstances } from '../order';
import { seedDoc, seedOps } from '../seed';
import {
  asArrangementId,
  type ArrangementDoc,
  type InstanceId,
  type LayerPlay,
  type Op,
  type SceneId,
  type TrackId,
  type VariantId,
} from '../types';
import { applyOk, deepFreeze, rng } from './helpers';
import { CATALOG } from './scenarios';

const I = (s: string) => s as InstanceId;
const V = (s: string) => s as VariantId;
const T = (s: string) => s as TrackId;
const S = (s: string) => s as SceneId;
const ctx = { catalog: CATALOG };

/** a, b, c seeded: instances arr:i1..i3 → variants arr:v1..v3. */
const seeded = (): ArrangementDoc => seedDoc(CATALOG, null, { arrangementId: asArrangementId('arr'), projectId: 'p' });

function roundTrip(doc: ArrangementDoc | null, ops: Op[], context = ctx) {
  deepFreeze(doc);
  deepFreeze(ops);
  const before = JSON.stringify(doc);
  const forward = applyOps(doc, ops, context);
  expect(JSON.stringify(doc), 'the input document was mutated').toBe(before);
  const undo = applyOps(forward.doc, forward.inverse, context);
  expect(undo.dropped).toEqual([]);
  expect(undo.doc).toStrictEqual(doc);
  expect(JSON.stringify(undo.doc)).toBe(before);
  const redo = applyOps(undo.doc, undo.inverse, context);
  expect(redo.dropped).toEqual([]);
  expect(redo.doc).toStrictEqual(forward.doc);
  const replay = applyOps(doc, forward.applied, context);
  expect(replay.dropped).toEqual([]);
  expect(replay.doc).toStrictEqual(forward.doc);
  return forward;
}

describe('arrangement lifecycle ops', () => {
  it('create → rename → delete, each with an exact inverse', () => {
    const id = asArrangementId('arr-x');
    const created = roundTrip(null, [{ op: 'create_arrangement', arrangementId: id, projectId: 'p', name: 'Album mix' }]);
    expect(created.doc).toEqual(emptyDoc({ arrangementId: id, projectId: 'p', name: 'Album mix' }));
    const doc = seeded();
    const renamed = roundTrip(doc, [{ op: 'rename_arrangement', arrangementId: doc.id, name: 'Radio edit' }]);
    expect(renamed.doc!.name).toBe('Radio edit');
    const deleted = roundTrip(doc, [{ op: 'delete_arrangement', arrangementId: doc.id }]);
    expect(deleted.doc).toBeNull();
    expect(deleted.inverse[0]).toMatchObject({ op: 'create_arrangement', arrangementId: 'arr', projectId: 'p' });
  });

  it('drops lifecycle ops that do not fit the slot', () => {
    const doc = seeded();
    const result = applyOps(doc, [
      { op: 'create_arrangement', arrangementId: asArrangementId('other'), projectId: 'p', name: 'x' },
      { op: 'rename_arrangement', arrangementId: asArrangementId('other'), name: 'x' },
      { op: 'delete_arrangement', arrangementId: doc.id },
      { op: 'move_instance', instanceId: I('arr:i1'), orderKey: 'a5' },
    ]);
    expect(result.dropped.map((d) => [d.index, d.reason])).toEqual([
      [0, 'arrangement_exists'],
      [1, 'wrong_arrangement'],
      [3, 'no_arrangement'],
    ]);
    expect(result.doc).toBeNull();
  });
});

describe('instance ops', () => {
  it('insert with a new variant: loop length and newLayers default from the catalog', () => {
    const doc = seeded();
    const result = roundTrip(doc, [
      { op: 'insert_instance', instanceId: I('n'), orderKey: 'a5', newVariant: { variantId: V('nv'), sceneId: S('sc_b') } },
    ]);
    expect(result.applied[0]).toEqual({
      op: 'insert_instance',
      instanceId: 'n',
      orderKey: 'a5',
      newVariant: { variantId: 'nv', sceneId: 'sc_b', lengthBars: 8, newLayers: 'on' },
    });
    expect(result.doc!.variants[V('nv')]).toEqual({ id: 'nv', sceneId: 'sc_b', lengthBars: 8, newLayers: 'on', layers: {} });
  });

  it('insert drops: duplicate ids, unknown variant, no length, bad key, both or neither source', () => {
    const doc = seeded();
    const result = applyOps(doc, [
      { op: 'insert_instance', instanceId: I('arr:i1'), orderKey: 'a5', variantId: V('arr:v1') },
      { op: 'insert_instance', instanceId: I('n1'), orderKey: 'a5', variantId: V('nope') },
      { op: 'insert_instance', instanceId: I('n2'), orderKey: 'a5', newVariant: { variantId: V('arr:v1'), sceneId: S('sc_a') } },
      { op: 'insert_instance', instanceId: I('n3'), orderKey: 'a5', newVariant: { variantId: V('nv'), sceneId: S('sc_zz') } },
      { op: 'insert_instance', instanceId: I('n4'), orderKey: 'a10', variantId: V('arr:v1') },
      { op: 'insert_instance', instanceId: I('n5'), orderKey: 'a5' } as Op,
      { op: 'insert_instance', instanceId: I('n6'), orderKey: 'a5', variantId: V('arr:v1'), newVariant: { variantId: V('x'), sceneId: S('sc_a') } },
      { op: 'insert_instance', instanceId: I('n7'), orderKey: 'a5', newVariant: { variantId: V('nv7'), sceneId: S('sc_a'), lengthBars: 0 } },
    ]);
    expect(result.dropped.map((d) => [d.index, d.reason])).toEqual([
      [0, 'instance_exists'],
      [1, 'unknown_variant'],
      [2, 'variant_exists'],
      [3, 'unknown_scene'],
      [4, 'invalid'],
      [5, 'invalid'],
      [6, 'invalid'],
      [7, 'invalid'],
    ]);
    expect(result.doc).toBe(doc);
    // Without a catalog a new variant must say its length.
    expect(applyOps(doc, [{ op: 'insert_instance', instanceId: I('n'), orderKey: 'a5', newVariant: { variantId: V('nv'), sceneId: S('sc_a') } }]).dropped[0].reason).toBe('unknown_scene');
  });

  it('delete collects an unsaved, unreferenced variant — and the inverse brings it back whole', () => {
    const doc = applyOk(seeded(), [
      { op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_a_bass'), play: { mask: '0011' } },
    ], ctx).doc!;
    const result = roundTrip(doc, [{ op: 'delete_instance', instanceId: I('arr:i1') }]);
    expect(result.doc!.variants[V('arr:v1')]).toBeUndefined();
    expect(result.inverse[0]).toMatchObject({
      op: 'insert_instance',
      instanceId: 'arr:i1',
      newVariant: { variantId: 'arr:v1', layers: { t_a_bass: { play: { mask: '0011' } } } },
    });
  });

  it('delete keeps a variant that is linked elsewhere or saved in the library', () => {
    const linked = applyOk(seeded(), [
      { op: 'duplicate_instance', sourceInstanceId: I('arr:i1'), newInstanceId: I('copy'), orderKey: 'a5', linked: true },
    ]).doc!;
    expect(roundTrip(linked, [{ op: 'delete_instance', instanceId: I('arr:i1') }]).doc!.variants[V('arr:v1')]).toBeDefined();
    const saved = applyOk(seeded(), [{ op: 'save_variant_to_library', variantId: V('arr:v1'), name: 'a · full' }]).doc!;
    const result = roundTrip(saved, [{ op: 'delete_instance', instanceId: I('arr:i1') }]);
    expect(result.doc!.variants[V('arr:v1')]).toMatchObject({ name: 'a · full', inLibrary: true });
  });

  it('duplicate: a linked copy shares the variant; an independent copy clones it (not into the library)', () => {
    const doc = applyOk(seeded(), [
      { op: 'set_instance_label', instanceId: I('arr:i2'), label: 'Chorus' },
      { op: 'save_variant_to_library', variantId: V('arr:v2'), name: 'b · full' },
    ]).doc!;
    const result = roundTrip(doc, [
      { op: 'duplicate_instance', sourceInstanceId: I('arr:i2'), newInstanceId: I('l'), orderKey: 'a5', linked: true, newVariantId: V('ignored') },
      { op: 'duplicate_instance', sourceInstanceId: I('arr:i2'), newInstanceId: I('c'), orderKey: 'a6', linked: false, newVariantId: V('cv') },
    ]);
    const after = result.doc!;
    expect(after.instances[I('l')]).toEqual({ id: 'l', orderKey: 'a5', variantId: 'arr:v2', label: 'Chorus' });
    expect(after.variants[V('cv')]).toEqual({ ...after.variants[V('arr:v2')], id: 'cv', inLibrary: undefined });
    expect('inLibrary' in after.variants[V('cv')]).toBe(false);
    expect(result.applied[0]).not.toHaveProperty('newVariantId');
    expect(variantUsage(after).get(V('arr:v2'))).toEqual(['arr:i2', 'l']);
    expect(applyOps(doc, [{ op: 'duplicate_instance', sourceInstanceId: I('arr:i2'), newInstanceId: I('x'), orderKey: 'a5', linked: false }]).dropped[0].reason).toBe('invalid');
  });

  it('make_unique clones the variant; undo relinks exactly and collects the clone', () => {
    const doc = applyOk(seeded(), [
      { op: 'duplicate_instance', sourceInstanceId: I('arr:i1'), newInstanceId: I('l'), orderKey: 'a5', linked: true },
    ]).doc!;
    const result = roundTrip(doc, [
      { op: 'make_unique', instanceId: I('l'), newVariantId: V('u') },
      { op: 'set_layer_play', variantId: V('u'), trackId: T('t_a_kick'), play: 'off' },
    ]);
    expect(result.doc!.instances[I('l')].variantId).toBe('u');
    expect(result.doc!.variants[V('arr:v1')].layers).toEqual({});
    // make_unique on the ONLY user of a variant collects the original; undo restores it.
    const solo = roundTrip(seeded(), [{ op: 'make_unique', instanceId: I('arr:i3'), newVariantId: V('u3') }]);
    expect(solo.doc!.variants[V('arr:v3')]).toBeUndefined();
    expect(solo.inverse.map((op) => op.op)).toEqual(['put_variant', 'set_instance_variant']);
  });

  it('move / label / colour / set_instance_variant, with exact inverses', () => {
    const doc = applyOk(seeded(), [{ op: 'save_variant_to_library', variantId: V('arr:v2'), name: 'b' }]).doc!;
    const result = roundTrip(doc, [
      { op: 'move_instance', instanceId: I('arr:i3'), orderKey: keyBetween(null, 'a0') },
      { op: 'set_instance_label', instanceId: I('arr:i1'), label: 'Intro' },
      { op: 'set_instance_color', instanceId: I('arr:i1'), color: '#fff' },
      { op: 'set_instance_label', instanceId: I('arr:i1'), label: '' },
      { op: 'set_instance_variant', instanceId: I('arr:i1'), variantId: V('arr:v2') },
    ]);
    expect(orderedInstances(result.doc!).map((i) => i.id)).toEqual(['arr:i3', 'arr:i1', 'arr:i2']);
    expect(result.doc!.instances[I('arr:i1')]).toEqual({ id: 'arr:i1', orderKey: 'a0', variantId: 'arr:v2', color: '#fff' });
    expect(result.doc!.variants[V('arr:v1')]).toBeUndefined(); // collected
    expect(result.applied[3]).toEqual({ op: 'set_instance_label', instanceId: 'arr:i1', label: null });
  });
});

describe('variant ops', () => {
  it('resize fits masks (truncate / pad with the last state) and undo restores them exactly', () => {
    const doc = applyOk(seeded(), [
      { op: 'set_layer_play', variantId: V('arr:v2'), trackId: T('t_b_lead'), play: { mask: '11110001' } },
      { op: 'set_layer_play', variantId: V('arr:v2'), trackId: T('t_b_chords'), play: { mask: '00001110' } },
    ]).doc!;
    const shrink = roundTrip(doc, [{ op: 'set_variant_length', variantId: V('arr:v2'), lengthBars: 4 }]);
    // lead '1111' becomes 'on'; chords '0000' becomes 'off'.
    expect(shrink.doc!.variants[V('arr:v2')].layers).toEqual({ t_b_chords: { play: 'off' }, t_b_lead: { play: 'on' } });
    expect(shrink.inverse).toEqual([
      { op: 'set_variant_length', variantId: 'arr:v2', lengthBars: 8 },
      { op: 'set_layer_play', variantId: 'arr:v2', trackId: 't_b_chords', play: { mask: '00001110' } },
      { op: 'set_layer_play', variantId: 'arr:v2', trackId: 't_b_lead', play: { mask: '11110001' } },
    ]);
    const grow = roundTrip(doc, [{ op: 'set_variant_length', variantId: V('arr:v2'), lengthBars: 10 }]);
    expect(grow.doc!.variants[V('arr:v2')].layers).toEqual({
      t_b_chords: { play: { mask: '0000111000' } },
      t_b_lead: { play: { mask: '1111000111' } },
    });
    expect(applyOps(doc, [{ op: 'set_variant_length', variantId: V('arr:v2'), lengthBars: 2.5 }]).dropped[0].reason).toBe('invalid');
  });

  it('library: save names it; removing an unreferenced one collects it; undo restores both', () => {
    const doc = seeded();
    const saved = roundTrip(doc, [{ op: 'save_variant_to_library', variantId: V('arr:v1'), name: 'a · full' }]);
    expect(saved.doc!.variants[V('arr:v1')]).toMatchObject({ name: 'a · full', inLibrary: true });
    const orphaned = applyOk(saved.doc, [{ op: 'delete_instance', instanceId: I('arr:i1') }]).doc!;
    const removed = roundTrip(orphaned, [{ op: 'remove_variant_from_library', variantId: V('arr:v1') }]);
    expect(removed.doc!.variants[V('arr:v1')]).toBeUndefined();
    // Not in the library: a no-op.
    expect(applyOps(doc, [{ op: 'remove_variant_from_library', variantId: V('arr:v1') }]).inverse).toEqual([]);
  });

  it('put_variant creates or replaces; delete_variant refuses a variant in use and is idempotent', () => {
    const doc = seeded();
    const variant = { id: V('lib'), sceneId: S('sc_b'), name: 'b · breakdown', lengthBars: 4, newLayers: 'off' as const, layers: { [T('t_b_lead')]: { play: 'on' as const } }, inLibrary: true as const };
    const put = roundTrip(doc, [{ op: 'put_variant', variant }]);
    expect(put.doc!.variants[V('lib')]).toEqual(variant);
    expect(put.inverse).toEqual([{ op: 'delete_variant', variantId: 'lib' }]);
    const result = applyOps(doc, [
      { op: 'delete_variant', variantId: V('arr:v1') },
      { op: 'delete_variant', variantId: V('nothing') },
    ]);
    expect(result.dropped.map((d) => d.reason)).toEqual(['variant_in_use']);
    expect(result.applied).toEqual([{ op: 'delete_variant', variantId: 'nothing' }]);
  });

  it('newLayers and rename, with inverses', () => {
    const result = roundTrip(seeded(), [
      { op: 'set_variant_new_layers', variantId: V('arr:v1'), newLayers: 'off' },
      { op: 'rename_variant', variantId: V('arr:v1'), name: 'a · sparse' },
      { op: 'rename_variant', variantId: V('arr:v1'), name: null },
    ]);
    expect(result.doc!.variants[V('arr:v1')]).toEqual({ id: 'arr:v1', sceneId: 'sc_a', lengthBars: 4, newLayers: 'off', layers: {} });
  });
});

describe('layer ops', () => {
  it('play: canonical masks, fitted lengths, null falls back to the default', () => {
    const result = roundTrip(seeded(), [
      { op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_a_kick'), play: { mask: '1111' } },
      { op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_a_bass'), play: { mask: '01' } },
      { op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_b_lead'), play: { mask: '0110' } },
      { op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_a_pad'), play: 'off' },
      { op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_a_pad'), play: null },
    ]);
    expect(result.applied.map((op) => (op as { play: LayerPlay | null }).play)).toEqual([
      'on',
      { mask: '0111' },
      { mask: '0110' },
      'off',
      null,
    ]);
    expect(result.doc!.variants[V('arr:v1')].layers).toEqual({
      t_a_bass: { play: { mask: '0111' } },
      t_a_kick: { play: 'on' },
      t_b_lead: { play: { mask: '0110' } },
    });
    expect(applyOps(seeded(), [{ op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_a_kick'), play: { mask: '10x1' } }]).dropped[0].reason).toBe('invalid');
  });

  it('fades, gains and phase normalize (0/null clear, gains clamp to ±24) without pinning play', () => {
    const result = roundTrip(seeded(), [
      { op: 'set_layer_fade', variantId: V('arr:v1'), trackId: T('t_a_kick'), fadeInBeats: 4 },
      { op: 'set_layer_fade', variantId: V('arr:v1'), trackId: T('t_a_kick'), fadeOutBeats: 2 },
      { op: 'set_layer_gain', variantId: V('arr:v1'), trackId: T('t_a_kick'), gainDb: 40 },
      { op: 'set_layer_phase', variantId: V('arr:v1'), trackId: T('t_a_kick'), phase: 'run' },
      { op: 'set_layer_fade', variantId: V('arr:v1'), trackId: T('t_a_bass'), fadeInBeats: 0 },
      { op: 'set_layer_gain', variantId: V('arr:v1'), trackId: T('t_a_bass'), gainDb: 0 },
    ]);
    expect(result.doc!.variants[V('arr:v1')].layers).toEqual({
      t_a_kick: { fadeInBeats: 4, fadeOutBeats: 2, gainDb: 24, phase: 'run' },
    });
    expect(result.applied[2]).toMatchObject({ gainDb: 24 });
    const bad = applyOps(seeded(), [
      { op: 'set_layer_fade', variantId: V('arr:v1'), trackId: T('t_a_kick'), fadeInBeats: -1 },
      { op: 'set_layer_fade', variantId: V('arr:v1'), trackId: T('t_a_kick') },
      { op: 'set_layer_gain', variantId: V('arr:v1'), trackId: T('t_a_kick'), gainDb: Number.NaN },
      { op: 'set_layer_phase', variantId: V('arr:v1'), trackId: T('t_a_kick'), phase: 'late' as never },
    ]);
    expect(bad.dropped.map((d) => d.reason)).toEqual(['invalid', 'invalid', 'invalid', 'invalid']);
  });

  it('clear_layer / put_layer round-trip a whole entry', () => {
    const doc = applyOk(seeded(), [
      { op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_a_kick'), play: { mask: '1001' } },
      { op: 'set_layer_gain', variantId: V('arr:v1'), trackId: T('t_a_kick'), gainDb: -6 },
      { op: 'set_treatment', variantId: V('arr:v1'), trackId: T('t_a_kick'), treatment: { id: 'f', type: 'fill_roll8', bar: 4 } },
    ]).doc!;
    const cleared = roundTrip(doc, [{ op: 'clear_layer', variantId: V('arr:v1'), trackId: T('t_a_kick') }]);
    expect(cleared.doc!.variants[V('arr:v1')].layers).toEqual({});
    expect(cleared.inverse[0]).toMatchObject({ op: 'put_layer', lane: { play: { mask: '1001' }, gainDb: -6 } });
    expect(applyOps(seeded(), [{ op: 'clear_layer', variantId: V('arr:v1'), trackId: T('t_a_kick') }]).inverse).toEqual([]);
  });

  it('treatments (Phase 6 stub): upsert by id, kept sorted by bar, cleared with an exact inverse', () => {
    const result = roundTrip(seeded(), [
      { op: 'set_treatment', variantId: V('arr:v1'), trackId: T('t_a_kick'), treatment: { id: 'b', type: 'stutter', bar: 3, params: { repeats: 4 } } },
      { op: 'set_treatment', variantId: V('arr:v1'), trackId: T('t_a_kick'), treatment: { id: 'a', type: 'fill_roll8', bar: 4 } },
      { op: 'set_treatment', variantId: V('arr:v1'), trackId: T('t_a_kick'), treatment: { id: 'b', type: 'stutter', bar: 1 } },
      { op: 'clear_treatment', variantId: V('arr:v1'), trackId: T('t_a_kick'), treatmentId: 'a' },
    ]);
    expect(result.doc!.variants[V('arr:v1')].layers[T('t_a_kick')]).toEqual({
      treatments: [{ id: 'b', type: 'stutter', bar: 1 }],
    });
  });

  it("with a catalog, ops that ADD data for an unknown track drop (§5.2 rule 6); clearing one doesn't", () => {
    const doc = applyOk(seeded(), [{ op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_ghost'), play: 'on' }]).doc!;
    const result = applyOps(doc, [
      { op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_gone'), play: 'on' },
      { op: 'set_layer_fade', variantId: V('arr:v1'), trackId: T('t_gone'), fadeInBeats: 2 },
      { op: 'set_layer_gain', variantId: V('arr:v1'), trackId: T('t_gone'), gainDb: 2 },
      { op: 'set_treatment', variantId: V('arr:v1'), trackId: T('t_gone'), treatment: { id: 'x', type: 'gap', bar: 1 } },
      { op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_ghost'), play: null },
      { op: 'clear_layer', variantId: V('arr:v1'), trackId: T('t_ghost') },
    ], ctx);
    expect(result.dropped.map((d) => [d.index, d.reason])).toEqual([
      [0, 'unknown_track'],
      [1, 'unknown_track'],
      [2, 'unknown_track'],
      [3, 'unknown_track'],
    ]);
    expect(result.applied).toHaveLength(2);
  });
});

describe('robustness', () => {
  it('malformed and unknown ops drop as invalid; the rest of the batch still applies', () => {
    const result = applyOps(seeded(), [
      null as unknown as Op,
      { op: 'teleport_instance' } as unknown as Op,
      { op: 'move_instance', instanceId: 7 } as unknown as Op,
      { op: 'set_instance_label', instanceId: I('arr:i1'), label: 'ok' },
    ]);
    expect(result.dropped.map((d) => [d.index, d.reason])).toEqual([
      [0, 'invalid'],
      [1, 'invalid'],
      [2, 'invalid'],
    ]);
    expect(result.doc!.instances[I('arr:i1')].label).toBe('ok');
  });

  it('validateDoc accepts a real document and names every structural problem', () => {
    expect(validateDoc(seeded())).toEqual([]);
    const broken = JSON.parse(JSON.stringify(seeded()));
    broken.schema = 'nope';
    broken.instances['arr:i1'].variantId = 'missing';
    broken.variants['arr:v2'].layers = { t: { play: { mask: '01' } } };
    broken.variants['arr:v9'] = { id: 'arr:v9', sceneId: 'sc_a', lengthBars: 4, newLayers: 'on', layers: {} };
    const problems = validateDoc(broken);
    expect(problems).toEqual(
      expect.arrayContaining([
        "schema must be 'sas-arrangement/1'",
        'instance arr:i1: unknown variant missing',
        'variant arr:v2: layer t mask is 2 bars, the variant 8',
        'variant arr:v1: unreferenced and not in the library (should have been collected)',
        'variant arr:v9: unreferenced and not in the library (should have been collected)',
      ])
    );
    expect(validateDoc('x')).toEqual(['not an object']);
  });

  it('resolveLayerPlay / barsOn: home layers follow newLayers, guests are off until painted', () => {
    const variant = seeded().variants[V('arr:v1')];
    expect(resolveLayerPlay(variant, { id: T('t_a_kick'), homeSceneId: S('sc_a') })).toEqual({ play: 'on', home: true, explicit: false });
    expect(resolveLayerPlay(variant, { id: T('t_b_kick'), homeSceneId: S('sc_b') })).toEqual({ play: 'off', home: false, explicit: false });
    expect(barsOn({ mask: '0110' }, 6)).toEqual([false, true, true, false, false, false]);
    expect(barsOn('on', 3)).toEqual([true, true, true]);
  });
});

describe('seed ("Start arrangement")', () => {
  it('one fresh all-on instance per scene, in scene-list order, deterministic ids', () => {
    const doc = seeded();
    expect(orderedInstances(doc).map((i) => [i.id, i.orderKey, i.variantId])).toEqual([
      ['arr:i1', 'a0', 'arr:v1'],
      ['arr:i2', 'a1', 'arr:v2'],
      ['arr:i3', 'a2', 'arr:v3'],
    ]);
    expect(Object.values(doc.variants).map((v) => [v.sceneId, v.lengthBars, v.newLayers, v.layers])).toEqual([
      ['sc_a', 4, 'on', {}],
      ['sc_b', 8, 'on', {}],
      ['sc_c', 4, 'on', {}],
    ]);
    expect(doc.name).toBe('Arrangement');
    expect(seedDoc(CATALOG, null, { arrangementId: asArrangementId('arr'), projectId: 'p' })).toEqual(doc);
  });

  it('follows a given order (repeats allowed, unknown scenes skipped) and an id factory', () => {
    const ops = seedOps(CATALOG, [S('sc_b'), S('sc_gone'), S('sc_b'), S('sc_a')], {
      arrangementId: asArrangementId('arr'),
      projectId: 'p',
      name: 'Album mix',
      newId: (kind, n) => `${kind}-${n}`,
    });
    expect(ops[0]).toEqual({ op: 'create_arrangement', arrangementId: 'arr', projectId: 'p', name: 'Album mix' });
    expect(ops.slice(1).map((op) => op.op === 'insert_instance' && [op.instanceId, op.newVariant?.sceneId])).toEqual([
      ['instance-1', 'sc_b'],
      ['instance-2', 'sc_b'],
      ['instance-3', 'sc_a'],
    ]);
  });
});

/** A random op against the current document: mostly valid, sometimes not. */
function randomOp(random: () => number, doc: ArrangementDoc, fresh: () => string): Op {
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)];
  const instances = Object.keys(doc.instances) as InstanceId[];
  const variants = Object.keys(doc.variants) as VariantId[];
  const inst = (): InstanceId => (instances.length > 0 && random() < 0.9 ? pick(instances) : I('i-bogus'));
  const vari = (): VariantId => (variants.length > 0 && random() < 0.9 ? pick(variants) : V('v-bogus'));
  const track = (): TrackId => (random() < 0.93 ? pick(CATALOG.tracks).id : T('t_ghost'));
  const scene = (): SceneId => (random() < 0.95 ? pick(CATALOG.scenes).id : S('sc_gone'));
  const keys = orderedInstances(doc).map((i) => i.orderKey);
  const key = (): string => {
    if (random() < 0.03) return 'bad key';
    const at = Math.floor(random() * (keys.length + 1));
    const a = at > 0 ? keys[at - 1] : null;
    const b = at < keys.length ? keys[at] : null;
    return a !== null && b !== null && a >= b ? keyBetween(a, null) : keyBetween(a, b);
  };
  const mask = (): string => [...Array(1 + Math.floor(random() * 12))].map(() => (random() < 0.5 ? '1' : '0')).join('');
  const play = (): LayerPlay | null => pick<LayerPlay | null>(['on', 'off', null, { mask: mask() }, { mask: mask() }]);
  const num = (): number | null => pick([null, 0, 1, 2.5, 4, 8, 16, -3]);
  switch (Math.floor(random() * 22)) {
    case 0:
      return { op: 'insert_instance', instanceId: I(fresh()), orderKey: key(), newVariant: { variantId: V(fresh()), sceneId: scene(), ...(random() < 0.5 ? { lengthBars: 1 + Math.floor(random() * 12) } : {}) } };
    case 1:
      return { op: 'insert_instance', instanceId: I(fresh()), orderKey: key(), variantId: vari() };
    case 2:
      return { op: 'move_instance', instanceId: inst(), orderKey: key() };
    case 3:
      return { op: 'delete_instance', instanceId: inst() };
    case 4: {
      const linked = random() < 0.5;
      return { op: 'duplicate_instance', sourceInstanceId: inst(), newInstanceId: I(fresh()), orderKey: key(), linked, ...(random() < 0.9 ? { newVariantId: V(fresh()) } : {}) };
    }
    case 5:
      return { op: 'make_unique', instanceId: inst(), newVariantId: V(fresh()) };
    case 6:
      return { op: 'set_instance_variant', instanceId: inst(), variantId: vari() };
    case 7:
      return random() < 0.5
        ? { op: 'set_instance_label', instanceId: inst(), label: pick([null, '', 'Verse', 'Drop']) }
        : { op: 'set_instance_color', instanceId: inst(), color: pick([null, '#f00', '#0f0']) };
    case 8:
      return { op: 'set_variant_length', variantId: vari(), lengthBars: pick([0, 1, 2, 3, 4, 6, 8, 12, 16]) };
    case 9:
      return { op: 'set_variant_new_layers', variantId: vari(), newLayers: pick(['on', 'off'] as const) };
    case 10:
      return random() < 0.6
        ? { op: 'save_variant_to_library', variantId: vari(), ...(random() < 0.7 ? { name: pick(['lib a', 'lib b']) } : {}) }
        : { op: 'remove_variant_from_library', variantId: vari() };
    case 11:
      return { op: 'rename_variant', variantId: vari(), name: pick([null, 'x', 'y']) };
    case 12: {
      const source = doc.variants[vari()];
      if (!source) return { op: 'delete_variant', variantId: vari() };
      return { op: 'put_variant', variant: { ...source, lengthBars: source.lengthBars + (random() < 0.5 ? 0 : 1), newLayers: pick(['on', 'off'] as const) } };
    }
    case 13:
      return { op: 'delete_variant', variantId: vari() };
    case 14:
    case 15:
    case 16:
      return { op: 'set_layer_play', variantId: vari(), trackId: track(), play: play() };
    case 17:
      return random() < 0.5
        ? { op: 'set_layer_fade', variantId: vari(), trackId: track(), fadeInBeats: num() }
        : { op: 'set_layer_fade', variantId: vari(), trackId: track(), fadeOutBeats: num(), ...(random() < 0.3 ? { fadeInBeats: num() } : {}) };
    case 18:
      return { op: 'set_layer_gain', variantId: vari(), trackId: track(), gainDb: pick([null, 0, -6, 3, 30, -30]) };
    case 19:
      return random() < 0.5
        ? { op: 'set_layer_phase', variantId: vari(), trackId: track(), phase: pick([null, 'host', 'run'] as const) }
        : { op: 'clear_layer', variantId: vari(), trackId: track() };
    case 20:
      return random() < 0.6
        ? { op: 'set_treatment', variantId: vari(), trackId: track(), treatment: { id: pick(['t1', 't2', 't3']), type: pick(['fill_roll8', 'gap']), bar: 1 + Math.floor(random() * 8), ...(random() < 0.5 ? { params: { beats: 2 } } : {}) } }
        : { op: 'clear_treatment', variantId: vari(), trackId: track(), treatmentId: pick(['t1', 't2', 't3']) };
    default:
      return random() < 0.97
        ? { op: 'put_layer', variantId: vari(), trackId: track(), lane: random() < 0.3 ? null : { play: play() ?? undefined, gainDb: num() ?? undefined } }
        : { op: 'delete_arrangement', arrangementId: doc.id };
  }
}

describe('property: undo / redo / replay are exact', () => {
  it('holds over 400 random batches (≈ 2600 ops) from a seeded document', () => {
    const random = rng(20260929);
    let n = 0;
    const fresh = () => `x${++n}`;
    let doc: ArrangementDoc = seeded();
    let applied = 0;
    let dropped = 0;
    for (let batch = 0; batch < 400; batch++) {
      const ops = [...Array(1 + Math.floor(random() * 12))].map(() => randomOp(random, doc, fresh));
      const forward = roundTrip(doc, ops);
      expect(forward.applied.length + forward.dropped.length).toBe(ops.length);
      applied += forward.applied.length;
      dropped += forward.dropped.length;
      if (forward.doc) {
        expect(validateDoc(forward.doc)).toEqual([]);
        doc = forward.doc;
      } else {
        doc = applyOk(null, forward.inverse).doc!; // deleted: bring it back and carry on
      }
    }
    // The generator really exercised the engine (and its drops).
    expect(applied).toBeGreaterThan(1500);
    expect(dropped).toBeGreaterThan(100);
    expect(Object.keys(doc.instances).length).toBeGreaterThan(0);
  });
});
