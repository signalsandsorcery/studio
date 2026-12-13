/**
 * Every gesture → its exact op batch (plan §1.3 "Gestures → ops"), and every
 * batch applies cleanly through the contract's applyOps.
 */
import { describe, expect, it } from 'vitest';

import { orderedInstances, type ArrangementDoc } from '@signalsandsorcery/arranger-contract';

import {
  clearLayerOps,
  counterIds,
  deleteInstancesOps,
  duplicateInstancesOps,
  fadeOps,
  gainOps,
  insertSceneOps,
  insertVariantOps,
  labelOps,
  makeUniqueOps,
  moveInstancesOps,
  newLayerOffInCarvedOps,
  paintOps,
  phaseOps,
  resizeOps,
  saveToLibraryOps,
  toggleLayerOps,
  unlinkResizeOps,
} from '../editor/gestures';
import { applyAll, CATALOG, I, S, scenarioDoc, seeded, T, V } from './fixtures';

const order = (doc: ArrangementDoc): string[] => orderedInstances(doc).map((i) => i.id);

describe('instances', () => {
  it('a palette drop inserts a fresh all-on variant of the scene loop, where it lands', () => {
    const doc = seeded();
    expect(insertSceneOps(doc, CATALOG, S('sc_b'), 0, counterIds('n'))).toEqual([
      { op: 'insert_instance', instanceId: 'n:i1', orderKey: 'Zz', newVariant: { variantId: 'n:v1', sceneId: 'sc_b', lengthBars: 8, newLayers: 'on' } },
    ]);
    expect(insertSceneOps(doc, CATALOG, S('sc_c'), 1, counterIds())[0]).toMatchObject({ orderKey: 'a0V' });
    expect(insertSceneOps(doc, CATALOG, S('sc_a'), 3, counterIds())[0]).toMatchObject({ orderKey: 'a3' });
    expect(insertSceneOps(doc, CATALOG, S('sc_nope'), 0, counterIds())).toEqual([]);
    const after = applyAll(doc, insertSceneOps(doc, CATALOG, S('sc_c'), 1, counterIds('n')));
    expect(order(after)).toEqual(['arr:i1', 'n:i1', 'arr:i2', 'arr:i3']);
  });

  it('a library drop inserts a copy of the variant, or a linked instance (Alt)', () => {
    const doc = applyAll(seeded(), [
      { op: 'set_layer_play', variantId: V('arr:v2'), trackId: T('t_b_lead'), play: 'off' },
      ...saveToLibraryOps(seeded(), I('arr:i2'), 'chorus · no lead'),
    ]);
    expect(insertVariantOps(doc, V('arr:v2'), 3, { linked: false }, counterIds('n'))).toEqual([
      {
        op: 'insert_instance',
        instanceId: 'n:i1',
        orderKey: 'a3',
        newVariant: {
          variantId: 'n:v1',
          sceneId: 'sc_b',
          lengthBars: 8,
          newLayers: 'on',
          name: 'chorus · no lead',
          layers: { t_b_lead: { play: 'off' } },
        },
      },
    ]);
    expect(insertVariantOps(doc, V('arr:v2'), 0, { linked: true }, counterIds('n'))).toEqual([
      { op: 'insert_instance', instanceId: 'n:i1', orderKey: 'Zz', variantId: 'arr:v2' },
    ]);
    applyAll(doc, insertVariantOps(doc, V('arr:v2'), 3, { linked: false }, counterIds('n')));
  });

  it('dragging moves one instance, or a multi-selection as one block keeping its order', () => {
    const doc = seeded();
    expect(moveInstancesOps(doc, [I('arr:i3')], 0)).toEqual([{ op: 'move_instance', instanceId: 'arr:i3', orderKey: 'Zz' }]);
    expect(moveInstancesOps(doc, [I('arr:i1')], 3)).toEqual([{ op: 'move_instance', instanceId: 'arr:i1', orderKey: 'a3' }]);
    const block = moveInstancesOps(doc, [I('arr:i3'), I('arr:i1')], 3);
    expect(block).toEqual([
      { op: 'move_instance', instanceId: 'arr:i1', orderKey: 'a2' },
      { op: 'move_instance', instanceId: 'arr:i3', orderKey: 'a3' },
    ]);
    expect(order(applyAll(doc, block))).toEqual(['arr:i2', 'arr:i1', 'arr:i3']);
    // Dropping where it already is does nothing.
    expect(moveInstancesOps(doc, [I('arr:i2')], 1)).toEqual([]);
    expect(moveInstancesOps(doc, [I('arr:i2')], 2)).toEqual([]);
  });

  it('a move into a gap between colliding keys respaces the group first', () => {
    // Desktop and phone both inserted after a0 and minted a1.
    const doc = applyAll(seeded(), [{ op: 'insert_instance', instanceId: I('x'), orderKey: 'a1', variantId: V('arr:v2') }]);
    expect(order(doc)).toEqual(['arr:i1', 'arr:i2', 'x', 'arr:i3']);
    const ops = moveInstancesOps(doc, [I('arr:i3')], 2);
    expect(ops.map((op) => op.op === 'move_instance' && op.instanceId)).toEqual(['arr:i2', 'x', 'arr:i3']);
    expect(order(applyAll(doc, ops))).toEqual(['arr:i1', 'arr:i2', 'arr:i3', 'x']);
  });

  it('copy (Cmd/Ctrl-drag, paste) and linked copy (Alt-drag)', () => {
    const doc = seeded();
    expect(duplicateInstancesOps(doc, [I('arr:i2')], 1, { linked: false }, counterIds('n'))).toEqual([
      { op: 'duplicate_instance', sourceInstanceId: 'arr:i2', newInstanceId: 'n:i1', orderKey: 'a0V', linked: false, newVariantId: 'n:v1' },
    ]);
    expect(duplicateInstancesOps(doc, [I('arr:i2')], 1, { linked: true }, counterIds('n'))).toEqual([
      { op: 'duplicate_instance', sourceInstanceId: 'arr:i2', newInstanceId: 'n:i1', orderKey: 'a0V', linked: true },
    ]);
    const pasted = duplicateInstancesOps(doc, [I('arr:i2'), I('arr:i1')], 3, { linked: false }, counterIds('n'));
    expect(pasted.map((op) => op.op === 'duplicate_instance' && [op.sourceInstanceId, op.orderKey])).toEqual([
      ['arr:i1', 'a3'],
      ['arr:i2', 'a4'],
    ]);
    const linked = applyAll(doc, duplicateInstancesOps(doc, [I('arr:i2')], 3, { linked: true }, counterIds('n')));
    expect(linked.instances[I('n:i1')].variantId).toBe('arr:v2');
    const copied = applyAll(doc, duplicateInstancesOps(doc, [I('arr:i2')], 3, { linked: false }, counterIds('n')));
    expect(copied.instances[I('n:i1')].variantId).toBe('n:v1');
  });

  it('delete, resize, make unique, rename', () => {
    const doc = seeded();
    expect(deleteInstancesOps(doc, [I('arr:i3'), I('arr:i1'), I('gone')])).toEqual([
      { op: 'delete_instance', instanceId: 'arr:i1' },
      { op: 'delete_instance', instanceId: 'arr:i3' },
    ]);
    expect(resizeOps(doc, I('arr:i2'), 12)).toEqual([{ op: 'set_variant_length', variantId: 'arr:v2', lengthBars: 12 }]);
    expect(resizeOps(doc, I('arr:i2'), 8)).toEqual([]);
    expect(resizeOps(doc, I('arr:i2'), 0)).toEqual([{ op: 'set_variant_length', variantId: 'arr:v2', lengthBars: 1 }]);
    expect(resizeOps(doc, I('arr:i2'), 12.6)[0]).toMatchObject({ lengthBars: 13 });
    expect(makeUniqueOps(doc, I('arr:i2'), counterIds('n'))).toEqual([{ op: 'make_unique', instanceId: 'arr:i2', newVariantId: 'n:v1' }]);
    expect(labelOps(doc, I('arr:i2'), 'Chorus')).toEqual([{ op: 'set_instance_label', instanceId: 'arr:i2', label: 'Chorus' }]);
    expect(labelOps(doc, I('arr:i2'), '')).toEqual([]);
    applyAll(doc, [...resizeOps(doc, I('arr:i2'), 12), ...deleteInstancesOps(doc, [I('arr:i3')])]);
  });
});

describe('layer cells', () => {
  it('a click toggles the layer for the whole instance, back to the default when that is what it becomes', () => {
    let doc = seeded();
    const off = toggleLayerOps(doc, CATALOG, I('arr:i1'), T('t_a_kick'));
    expect(off).toEqual([{ op: 'set_layer_play', variantId: 'arr:v1', trackId: 't_a_kick', play: 'off' }]);
    doc = applyAll(doc, off);
    expect(toggleLayerOps(doc, CATALOG, I('arr:i1'), T('t_a_kick'))).toEqual([
      { op: 'set_layer_play', variantId: 'arr:v1', trackId: 't_a_kick', play: null },
    ]);
    // A guest: off by default, so a click paints it on (explicitly); again → back to default.
    const guestOn = toggleLayerOps(doc, CATALOG, I('arr:i1'), T('t_b_lead'));
    expect(guestOn).toEqual([{ op: 'set_layer_play', variantId: 'arr:v1', trackId: 't_b_lead', play: 'on' }]);
    doc = applyAll(doc, guestOn);
    expect(toggleLayerOps(doc, CATALOG, I('arr:i1'), T('t_b_lead'))[0]).toMatchObject({ play: null });
    // A partly painted layer toggles off.
    doc = applyAll(doc, paintOps(doc, CATALOG, T('t_a_bass'), { instanceIndex: 0, bar: 1 }, { instanceIndex: 0, bar: 2 }, false));
    expect(toggleLayerOps(doc, CATALOG, I('arr:i1'), T('t_a_bass'))[0]).toMatchObject({ play: 'off' });
  });

  it('painting bars inside one instance makes a mask (either drag direction)', () => {
    const doc = seeded();
    const expected = [{ op: 'set_layer_play', variantId: 'arr:v1', trackId: 't_a_kick', play: { mask: '1001' } }];
    expect(paintOps(doc, CATALOG, T('t_a_kick'), { instanceIndex: 0, bar: 2 }, { instanceIndex: 0, bar: 3 }, false)).toEqual(expected);
    expect(paintOps(doc, CATALOG, T('t_a_kick'), { instanceIndex: 0, bar: 3 }, { instanceIndex: 0, bar: 2 }, false)).toEqual(expected);
    expect(paintOps(doc, CATALOG, T('t_a_kick'), { instanceIndex: 0, bar: 1 }, { instanceIndex: 0, bar: 4 }, true)).toEqual([]);
    expect(paintOps(doc, CATALOG, T('t_nope'), { instanceIndex: 0, bar: 1 }, { instanceIndex: 0, bar: 4 }, true)).toEqual([]);
  });

  it("painting ACROSS instances (a's kick into b and c) is one set_layer_play per variant, one batch", () => {
    const doc = seeded();
    const ops = paintOps(doc, CATALOG, T('t_a_kick'), { instanceIndex: 0, bar: 3 }, { instanceIndex: 2, bar: 2 }, true);
    expect(ops).toEqual([
      // a: bars 3-4 already play — nothing to say.
      { op: 'set_layer_play', variantId: 'arr:v2', trackId: 't_a_kick', play: 'on' },
      { op: 'set_layer_play', variantId: 'arr:v3', trackId: 't_a_kick', play: { mask: '1100' } },
    ]);
    const after = applyAll(doc, ops);
    expect(after.variants[V('arr:v3')].layers[T('t_a_kick')]).toEqual({ play: { mask: '1100' } });
  });

  it('linked instances crossed by one paint merge into their shared variant', () => {
    const doc = applyAll(seeded(), [
      { op: 'duplicate_instance', sourceInstanceId: I('arr:i2'), newInstanceId: I('l'), orderKey: 'a3', linked: true },
    ]);
    const ops = paintOps(doc, CATALOG, T('t_a_kick'), { instanceIndex: 1, bar: 7 }, { instanceIndex: 3, bar: 2 }, true);
    expect(ops).toEqual([
      { op: 'set_layer_play', variantId: 'arr:v2', trackId: 't_a_kick', play: { mask: '11000011' } },
      { op: 'set_layer_play', variantId: 'arr:v3', trackId: 't_a_kick', play: 'on' },
    ]);
  });

  it("skips a missing scene's instance and paints home layers back to their default", () => {
    const withoutB = { scenes: CATALOG.scenes.filter((s) => s.id !== 'sc_b'), tracks: CATALOG.tracks.filter((t) => t.homeSceneId !== 'sc_b') };
    const doc = scenarioDoc('missing-scene');
    const ops = paintOps(doc, withoutB, T('t_a_pad'), { instanceIndex: 0, bar: 1 }, { instanceIndex: 2, bar: 4 }, true);
    expect(ops.map((op) => op.op === 'set_layer_play' && op.variantId)).toEqual(['arr-missing-scene:v3']);
    const offThenOn = applyAll(seeded(), [{ op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_a_pad'), play: 'off' }]);
    expect(paintOps(offThenOn, CATALOG, T('t_a_pad'), { instanceIndex: 0, bar: 1 }, { instanceIndex: 0, bar: 4 }, true)).toEqual([
      { op: 'set_layer_play', variantId: 'arr:v1', trackId: 't_a_pad', play: null },
    ]);
  });

  it('fades snap to quarter beats; gains clamp to ±24 dB in 0.1 steps; unchanged values emit nothing', () => {
    const doc = seeded();
    expect(fadeOps(doc, I('arr:i1'), T('t_a_kick'), { fadeInBeats: 2.13 })).toEqual([
      { op: 'set_layer_fade', variantId: 'arr:v1', trackId: 't_a_kick', fadeInBeats: 2.25 },
    ]);
    expect(fadeOps(doc, I('arr:i1'), T('t_a_kick'), { fadeInBeats: 0 })).toEqual([]);
    const faded = applyAll(doc, fadeOps(doc, I('arr:i1'), T('t_a_kick'), { fadeInBeats: 2, fadeOutBeats: 4 }));
    expect(fadeOps(faded, I('arr:i1'), T('t_a_kick'), { fadeOutBeats: null })).toEqual([
      { op: 'set_layer_fade', variantId: 'arr:v1', trackId: 't_a_kick', fadeOutBeats: null },
    ]);
    expect(gainOps(doc, I('arr:i1'), T('t_a_kick'), 30)).toEqual([{ op: 'set_layer_gain', variantId: 'arr:v1', trackId: 't_a_kick', gainDb: 24 }]);
    expect(gainOps(doc, I('arr:i1'), T('t_a_kick'), -3.04)[0]).toMatchObject({ gainDb: -3 });
    expect(gainOps(doc, I('arr:i1'), T('t_a_kick'), 0)).toEqual([]);
    expect(phaseOps(doc, I('arr:i2'), T('t_a_kick'), 'run')).toEqual([{ op: 'set_layer_phase', variantId: 'arr:v2', trackId: 't_a_kick', phase: 'run' }]);
    expect(clearLayerOps(faded, I('arr:i1'), T('t_a_kick'))).toEqual([{ op: 'clear_layer', variantId: 'arr:v1', trackId: 't_a_kick' }]);
    expect(clearLayerOps(doc, I('arr:i1'), T('t_a_kick'))).toEqual([]);
  });

  it('a new track goes off, in one batch, only in the variants already carved (J4)', () => {
    const doc = applyAll(seeded(['sc_a', 'sc_a', 'sc_a']), [
      { op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_a_kick'), play: { mask: '0011' } }, // carved
      { op: 'set_layer_play', variantId: V('arr:v2'), trackId: T('t_a_pad'), play: 'on' }, // carved, pad explicit
      // arr:v3 is untouched: a fresh drop keeps the new layer.
    ]);
    expect(newLayerOffInCarvedOps(doc, CATALOG, T('t_a_pad'))).toEqual([
      { op: 'set_layer_play', variantId: 'arr:v1', trackId: 't_a_pad', play: 'off' },
    ]);
    applyAll(doc, newLayerOffInCarvedOps(doc, CATALOG, T('t_a_pad')));
  });
});

describe('unlinkResizeOps (Alt-resize)', () => {
  it('a linked instance: make_unique then resize the new copy — one batch; its linked copy keeps its length', () => {
    const doc = applyAll(seeded(), [{ op: 'duplicate_instance', sourceInstanceId: I('arr:i2'), newInstanceId: I('l'), orderKey: 'a3', linked: true }]);
    const ops = unlinkResizeOps(doc, I('arr:i2'), 12, counterIds('n'));
    expect(ops).toEqual([
      { op: 'make_unique', instanceId: 'arr:i2', newVariantId: 'n:v1' },
      { op: 'set_variant_length', variantId: 'n:v1', lengthBars: 12 },
    ]);
    const after = applyAll(doc, ops);
    expect([after.instances[I('arr:i2')].variantId, after.variants[V('n:v1')].lengthBars, after.variants[V('arr:v2')].lengthBars]).toEqual(['n:v1', 12, 8]);
  });

  it('an unlinked instance just resizes; the same length is nothing to do', () => {
    const doc = seeded();
    expect(unlinkResizeOps(doc, I('arr:i1'), 8, counterIds())).toEqual([{ op: 'set_variant_length', variantId: 'arr:v1', lengthBars: 8 }]);
    expect(unlinkResizeOps(doc, I('arr:i1'), 4, counterIds())).toEqual([]);
    expect(unlinkResizeOps(doc, I('nope'), 4, counterIds())).toEqual([]);
  });
});
