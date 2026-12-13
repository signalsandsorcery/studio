/**
 * @jest-environment node
 *
 * High-level arrangement edits → contract op batches (S-061): every builder's
 * ops are applied with the real contract `applyOps` and the result is checked
 * (nothing dropped, the intended doc change, linked-copy reporting), plus the
 * arrangement_get summary.
 */
import {
  applyOps,
  asArrangementId,
  asSceneId,
  asTrackId,
  orderedInstances,
  seedDoc,
  type ArrangementDoc,
  type Op,
  type SceneCatalog,
} from '@signalsandsorcery/arranger-contract';

import {
  deleteInstance,
  duplicateInstance,
  insertInstance,
  instanceLabels,
  moveInstance,
  resizeInstance,
  setLayer,
  summarizeArrangement,
  type EditOutcome,
  type EditPlan,
} from '../arrangement-editing';

const catalog: SceneCatalog = {
  scenes: [
    { id: asSceneId('verse'), name: 'Verse', loopBars: 4, meter: '4/4' },
    { id: asSceneId('hook'), name: 'Hook', loopBars: 2, meter: '6/8' },
  ],
  tracks: [
    { id: asTrackId('kick'), homeSceneId: asSceneId('verse'), panelId: 'drum', role: 'kicks', name: 'Kick' },
    { id: asTrackId('pad'), homeSceneId: asSceneId('verse'), panelId: 'pad', role: 'pads', name: 'Pad' },
    { id: asTrackId('lead'), homeSceneId: asSceneId('hook'), panelId: 'synth', role: 'leads', name: 'Lead' },
  ],
};

let n = 0;
const newId = (): string => `id${++n}`;

function seeded(): ArrangementDoc {
  return seedDoc(catalog, null, { arrangementId: asArrangementId('arr'), projectId: 'p', name: 'Song', newId: () => `s${++n}` });
}

function apply(doc: ArrangementDoc, outcome: EditOutcome): ArrangementDoc {
  if (!outcome.ok) throw new Error(`${outcome.code}: ${outcome.message}`);
  const result = applyOps(doc, outcome.ops, { catalog });
  expect(result.dropped).toEqual([]);
  if (!result.doc) throw new Error('no doc');
  return result.doc;
}

const scenesInOrder = (doc: ArrangementDoc): string[] => orderedInstances(doc).map((i) => String(doc.variants[i.variantId].sceneId));

beforeEach(() => {
  n = 0;
});

describe('insertInstance', () => {
  it('inserts a scene at an index with a fresh variant of the scene loop length', () => {
    const doc = seeded();
    const plan = insertInstance(doc, catalog, { sceneId: 'hook', index: 0 }, newId) as EditPlan;
    expect(plan.label).toBe('Insert Hook');
    const next = apply(doc, plan);
    expect(scenesInOrder(next)).toEqual(['hook', 'verse', 'hook']);
    const inst = next.instances[plan.created?.instanceId as never];
    expect(next.variants[inst.variantId]).toMatchObject({ sceneId: 'hook', lengthBars: 2 });
  });

  it('appends by default, links an existing variant, and names valid scenes on a miss', () => {
    const doc = seeded();
    const variantId = String(orderedInstances(doc)[0].variantId);
    const linked = apply(doc, insertInstance(doc, catalog, { variantId }, newId));
    const order = orderedInstances(linked);
    expect(String(order[order.length - 1].variantId)).toBe(variantId);

    const miss = insertInstance(doc, catalog, { sceneId: 'bridge' }, newId);
    expect(miss).toMatchObject({ ok: false, code: 'unknown_scene' });
    expect(miss.ok ? [] : miss.options?.map((o) => o.name)).toEqual(['Verse', 'Hook']);
  });
});

describe('move / duplicate / delete', () => {
  it('moves by index', () => {
    const doc = seeded();
    const next = apply(doc, moveInstance(doc, catalog, { index: 1 }, 0));
    expect(scenesInOrder(next)).toEqual(['hook', 'verse']);
  });

  it('duplicates independent (own variant) or linked (shared variant) right after the source', () => {
    const doc = seeded();
    const copy = duplicateInstance(doc, catalog, { index: 0 }, { linked: false }, newId) as EditPlan;
    const a = apply(doc, copy);
    expect(scenesInOrder(a)).toEqual(['verse', 'verse', 'hook']);
    expect(copy.created?.variantId).toBeDefined();

    const link = duplicateInstance(doc, catalog, { index: 0 }, { linked: true }, newId) as EditPlan;
    const b = apply(doc, link);
    const [first, second] = orderedInstances(b);
    expect(second.variantId).toBe(first.variantId);
    expect(link.label).toBe('Linked copy of Verse'); // S-108: a scene that appears once reads bare
  });

  it('deletes, and an out-of-range index lists the instances', () => {
    const doc = seeded();
    expect(scenesInOrder(apply(doc, deleteInstance(doc, catalog, { index: 0 })))).toEqual(['hook']);
    const miss = deleteInstance(doc, catalog, { index: 7 });
    expect(miss).toMatchObject({ ok: false, code: 'unknown_instance' });
    expect(miss.ok ? [] : miss.options?.map((o) => o.name)).toEqual(['#0 Verse', '#1 Hook']);
  });
});

describe('resizeInstance', () => {
  it('resizes the variant; linked copies are reported, or unlinked first', () => {
    let doc = seeded();
    doc = apply(doc, duplicateInstance(doc, catalog, { index: 0 }, { linked: true }, newId));
    const [first, second] = orderedInstances(doc);

    const shared = resizeInstance(doc, catalog, { index: 0 }, { lengthBars: 8 }, newId) as EditPlan;
    expect(shared.alsoAffects).toEqual([String(second.id)]);
    const both = apply(doc, shared);
    expect(both.variants[first.variantId].lengthBars).toBe(8);

    const own = resizeInstance(doc, catalog, { index: 0 }, { lengthBars: 6, unlink: true }, newId) as EditPlan;
    const split = apply(doc, own);
    const [a, b] = orderedInstances(split);
    expect(a.variantId).not.toBe(b.variantId);
    expect(split.variants[a.variantId].lengthBars).toBe(6);
    expect(split.variants[b.variantId].lengthBars).toBe(4);

    expect(resizeInstance(doc, catalog, { index: 0 }, { lengthBars: 0 }, newId)).toMatchObject({ ok: false, code: 'invalid' });
  });
});

describe('setLayer', () => {
  it('bar ranges become masks; play/default/fades/gain map to their ops', () => {
    const doc = seeded();
    const plan = setLayer(doc, catalog, { instance: { index: 0 } }, { trackId: 'pad', fromBar: 3, toBar: 4, fadeInBeats: 2, gainDb: -3 }) as EditPlan;
    expect(plan.ops.map((o: Op) => o.op)).toEqual(['set_layer_play', 'set_layer_fade', 'set_layer_gain']);
    const next = apply(doc, plan);
    const variant = next.variants[orderedInstances(next)[0].variantId];
    expect(variant.layers['pad' as never]).toEqual({ play: { mask: '0011' }, fadeInBeats: 2, gainDb: -3 });

    const guest = apply(next, setLayer(next, catalog, { instance: { index: 0 } }, { trackId: 'lead', play: 'on' }));
    expect(guest.variants[orderedInstances(guest)[0].variantId].layers['lead' as never]).toEqual({ play: 'on' });

    const reset = apply(guest, setLayer(guest, catalog, { instance: { index: 0 } }, { trackId: 'pad', play: 'default' }));
    expect(reset.variants[orderedInstances(reset)[0].variantId].layers['pad' as never]?.play).toBeUndefined();
  });

  it('rejects a bad range, a wrong-length mask, an unknown track, and nothing to change', () => {
    const doc = seeded();
    const at = { instance: { index: 0 } };
    expect(setLayer(doc, catalog, at, { trackId: 'pad', fromBar: 3, toBar: 9 })).toMatchObject({ ok: false, code: 'invalid' });
    expect(setLayer(doc, catalog, at, { trackId: 'pad', play: { mask: '01' } })).toMatchObject({ ok: false, code: 'invalid' });
    const unknown = setLayer(doc, catalog, at, { trackId: 'bass', play: 'on' });
    expect(unknown).toMatchObject({ ok: false, code: 'unknown_track' });
    expect(unknown.ok ? [] : unknown.options?.map((o) => o.name)).toEqual(['Kick (Verse)', 'Pad (Verse)', 'Lead (Hook)']);
    expect(setLayer(doc, catalog, at, { trackId: 'pad' })).toMatchObject({ ok: false, code: 'invalid' });
  });
});

describe('summarizeArrangement', () => {
  it('lists instances in order with labels, bars, meters and links; variants with effective layer states', () => {
    let doc = seeded();
    doc = apply(doc, duplicateInstance(doc, catalog, { index: 0 }, { linked: true }, newId));
    doc = apply(doc, setLayer(doc, catalog, { instance: { index: 0 } }, { trackId: 'pad', fromBar: 3, toBar: 4 }));
    const s = summarizeArrangement(doc, catalog);

    expect(s.instances.map((i) => [i.label, i.startBar, i.startQn, i.lengthBars, i.meter, i.linkedWith.length])).toEqual([
      ['Verse (1)', 1, 0, 4, '4/4', 1],
      ['Verse (2)', 5, 16, 4, '4/4', 1],
      ['Hook', 9, 32, 2, '6/8', 0],
    ]);
    expect(s.totalBars).toBe(10);
    expect(s.totalQn).toBe(38); // 32 + 2 bars × 3 qn
    const verse = s.variants.find((v) => v.sceneId === 'verse');
    expect(verse?.usedBy).toHaveLength(2);
    expect(verse?.layers.map((l) => [l.name, l.play, l.home, l.explicit])).toEqual([
      ['Kick', 'on', true, false],
      ['Pad', '0011', true, true],
    ]);
    expect(instanceLabels(doc, catalog).size).toBe(3);
  });
});
