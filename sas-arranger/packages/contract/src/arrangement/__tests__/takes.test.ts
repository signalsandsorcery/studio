/**
 * Alternatives groups in the arrangement (S-319, contract 0.11.0; Steve's
 * D-124 "Phase 1 + 2", D-126 "every group"): one unit of a group plays per
 * instance of its scene — the explicit pick, else the unit at the instance's
 * position (its handle number) — the rest rest. Linked copies rotate too, a
 * guest is unaffected, a resting member's treatments are deferred, and a
 * catalog without groups lowers exactly as before.
 */
import { describe, expect, it } from 'vitest';

import { applyOps, validateDoc } from '../apply';
import { canonicalJson } from '../canonical';
import { copySections, pasteSectionOps } from '../clipboard';
import { fieldKeysOverlap, opFieldKeys } from '../fieldKeys';
import { lowerLiteral } from '../lower';
import { keyBetween } from '../order';
import { replaceDocOps } from '../replace';
import { seedDoc } from '../seed';
import { altChoice, altGroupUnits, chosenUnit, effectiveLayerPlay, instanceOrdinals } from '../takes';
import { asArrangementId, type ArrangementDoc, type CatalogTrack, type InstanceId, type Op, type SceneCatalog, type SceneId, type TrackId, type VariantId } from '../types';
import { SCENARIOS } from './scenarios';

const S = (s: string) => s as SceneId;
const T = (s: string) => s as TrackId;
const I = (s: string) => s as InstanceId;
const V = (s: string) => s as VariantId;

/** A verse with a kick, three takes (take 1 = a lead and a harmony), two fills; a chorus with a pad. */
const track = (id: string, scene: string, extra: Partial<CatalogTrack> = {}): CatalogTrack => ({ id: T(id), homeSceneId: S(scene), name: id, ...extra });
const CATALOG: SceneCatalog = {
  scenes: [
    { id: S('sc_v'), name: 'verse', loopBars: 4, meter: '4/4' },
    { id: S('sc_c'), name: 'chorus', loopBars: 4, meter: '4/4' },
  ],
  tracks: [
    track('t_kick', 'sc_v'),
    track('t_take1', 'sc_v', { altGroupId: 'g_vox', altOrder: 0 }),
    track('t_take1_harm', 'sc_v', { altGroupId: 'g_vox', altOrder: 0 }),
    track('t_take2', 'sc_v', { altGroupId: 'g_vox', altOrder: 1 }),
    track('t_take3', 'sc_v', { altGroupId: 'g_vox', altOrder: 2 }),
    track('t_fill_a', 'sc_v', { altGroupId: 'g_fill', altOrder: 0 }),
    track('t_fill_b', 'sc_v', { altGroupId: 'g_fill', altOrder: 1 }),
    track('t_pad', 'sc_c'),
  ],
};
const ctx = { catalog: CATALOG };
const seeded = (order: string[]): ArrangementDoc => seedDoc(CATALOG, order.map(S), { arrangementId: asArrangementId('arr'), projectId: 'p' });
const apply = (doc: ArrangementDoc, ops: Op[]): ArrangementDoc => {
  const r = applyOps(doc, ops, ctx);
  expect(r.dropped).toEqual([]);
  return r.doc!;
};
/** Which tracks sound in each section (timeline order), from the real lowering. */
function playing(doc: ArrangementDoc, catalog: SceneCatalog = CATALOG): string[][] {
  const lowered = lowerLiteral(doc, catalog);
  return lowered.blocks.map((b) => [...new Set(b.lanes.map((l) => lowered.stems[l.stem_ref].trackId))].sort());
}
const vox = (rows: string[][]) => rows.map((r) => r.filter((t) => t.startsWith('t_take')));

describe('one unit per instance of the scene', () => {
  it('by position: 3 takes × 4 verses → take 1, 2, 3, 1; a unit\'s tracks sing together; other layers untouched', () => {
    const rows = playing(seeded(['sc_v', 'sc_v', 'sc_c', 'sc_v', 'sc_v']));
    expect(vox(rows)).toEqual([['t_take1', 't_take1_harm'], ['t_take2'], [], ['t_take3'], ['t_take1', 't_take1_harm']]);
    expect(rows.every((r, i) => (i === 2 ? r.includes('t_pad') : r.includes('t_kick')))).toBe(true);
  });

  it('drum fills (a group too) rotate one per section', () => {
    const rows = playing(seeded(['sc_v', 'sc_v', 'sc_v', 'sc_v']));
    expect(rows.map((r) => r.filter((t) => t.startsWith('t_fill')))).toEqual([['t_fill_a'], ['t_fill_b'], ['t_fill_a'], ['t_fill_b']]);
  });

  it('the position is the handle number: other scenes\' sections don\'t count; a reorder moves the rotation', () => {
    const doc = seeded(['sc_c', 'sc_v', 'sc_c', 'sc_v']);
    expect([...instanceOrdinals(doc).values()]).toEqual([1, 1, 2, 2]);
    expect(vox(playing(doc))).toEqual([[], ['t_take1', 't_take1_harm'], [], ['t_take2']]);
    const first = doc.instances[I('arr:i1')].orderKey;
    const flipped = apply(doc, [{ op: 'move_instance', instanceId: I('arr:i4'), orderKey: keyBetween(null, first) }]);
    expect(vox(playing(flipped))).toEqual([['t_take1', 't_take1_harm'], [], ['t_take2'], []]);
  });

  it('an explicit pick wins; null clears it; a pick of a unit that no longer exists falls back to the position', () => {
    const doc = seeded(['sc_v', 'sc_v']);
    const picked = apply(doc, [{ op: 'set_instance_alt_pick', instanceId: I('arr:i1'), groupId: 'g_vox', order: 2 }]);
    expect(vox(playing(picked))).toEqual([['t_take3'], ['t_take2']]);
    expect(vox(playing(apply(picked, [{ op: 'set_instance_alt_pick', instanceId: I('arr:i1'), groupId: 'g_vox', order: null }])))).toEqual([['t_take1', 't_take1_harm'], ['t_take2']]);
    const gone = apply(doc, [{ op: 'set_instance_alt_pick', instanceId: I('arr:i1'), groupId: 'g_vox', order: 7 }]);
    expect(vox(playing(gone))).toEqual([['t_take1', 't_take1_harm'], ['t_take2']]);
  });

  it('linked copies (one variant) sing different takes: by position, or picked — no make_unique', () => {
    const doc = apply(seeded(['sc_v']), [{ op: 'duplicate_instance', sourceInstanceId: I('arr:i1'), newInstanceId: I('arr:copy'), orderKey: 'a5', linked: true }]);
    expect(doc.instances[I('arr:copy')].variantId).toBe(doc.instances[I('arr:i1')].variantId);
    expect(vox(playing(doc))).toEqual([['t_take1', 't_take1_harm'], ['t_take2']]);
    const picked = apply(doc, [{ op: 'set_instance_alt_pick', instanceId: I('arr:copy'), groupId: 'g_vox', order: 0 }]);
    expect(vox(playing(picked))).toEqual([['t_take1', 't_take1_harm'], ['t_take1', 't_take1_harm']]);
  });

  it('a guest is unaffected: a take playing in the chorus plays there whatever the verses do', () => {
    const doc = apply(seeded(['sc_v', 'sc_c']), [{ op: 'set_layer_play', variantId: V('arr:v2'), trackId: T('t_take2'), play: 'on' }]);
    expect(vox(playing(doc))).toEqual([['t_take1', 't_take1_harm'], ['t_take2']]);
  });

  it("a resting member's treatments are deferred ('alt_resting'); the playing member's sound", () => {
    const doc = apply(seeded(['sc_v', 'sc_v']), [
      { op: 'set_treatment', variantId: V('arr:v1'), trackId: T('t_take2'), treatment: { id: 'r1', type: 'reverse_bar', bar: 2 } },
      { op: 'set_treatment', variantId: V('arr:v2'), trackId: T('t_take2'), treatment: { id: 'r2', type: 'reverse_bar', bar: 2 } },
    ]);
    const lowered = lowerLiteral(doc, CATALOG);
    expect(lowered.deferred).toEqual([{ instanceId: 'arr:i1', trackId: 't_take2', treatmentId: 'r1', type: 'reverse_bar', reason: 'alt_resting' }]);
    expect(lowered.blocks[1].treatments?.map((t) => t.type)).toEqual(['reverse_bar']);
  });
});

describe('without groups, nothing changes', () => {
  it('every literal scenario lowers byte-identically, picks or not (picks are inert without groups)', () => {
    let checked = 0;
    for (const make of SCENARIOS) {
      const { doc, lowerCatalog } = make();
      const picked = JSON.parse(JSON.stringify(doc)) as ArrangementDoc;
      for (const inst of Object.values(picked.instances)) inst.altPicks = { g_none: 1 };
      expect(canonicalJson(lowerLiteral(picked, lowerCatalog))).toBe(canonicalJson(lowerLiteral(doc, lowerCatalog)));
      checked++;
    }
    expect(checked).toBeGreaterThan(5);
  });

  it('a one-unit group always plays', () => {
    const single: SceneCatalog = { ...CATALOG, tracks: CATALOG.tracks.filter((t) => !['t_take2', 't_take3'].includes(t.id)) };
    expect(vox(playing(seeded(['sc_v', 'sc_v', 'sc_v']), single))).toEqual([['t_take1', 't_take1_harm'], ['t_take1', 't_take1_harm'], ['t_take1', 't_take1_harm']]);
  });
});

describe('the helpers', () => {
  it('altGroupUnits, chosenUnit, altChoice, effectiveLayerPlay', () => {
    expect([...altGroupUnits(CATALOG)]).toEqual([['g_vox', [0, 1, 2]], ['g_fill', [0, 1]]]);
    expect([1, 2, 3, 4].map((k) => chosenUnit([0, 1, 2], undefined, k))).toEqual([0, 1, 2, 0]);
    expect([chosenUnit([0, 2], 2, 1), chosenUnit([0, 2], 1, 2)]).toEqual([2, 2]);
    const take2 = CATALOG.tracks.find((t) => t.id === 't_take2')!;
    expect([altChoice(CATALOG, take2, {}, 1, S('sc_v')), altChoice(CATALOG, take2, {}, 2, S('sc_v')), altChoice(CATALOG, take2, {}, 1, S('sc_c'))]).toEqual(['resting', 'chosen', null]);
    expect(altChoice(CATALOG, CATALOG.tracks[0], {}, 1, S('sc_v'))).toBeNull();
    const doc = seeded(['sc_v']);
    expect(effectiveLayerPlay(doc.variants[V('arr:v1')], take2, {}, 1, CATALOG)).toBe('off');
    expect(effectiveLayerPlay(doc.variants[V('arr:v1')], take2, { altPicks: { g_vox: 1 } }, 1, CATALOG)).toBe('on');
  });
});

describe('set_instance_alt_pick and the instance field', () => {
  it('applies with an exact inverse; the same pick again changes nothing; bad values are dropped', () => {
    const doc = seeded(['sc_v']);
    const r = applyOps(doc, [{ op: 'set_instance_alt_pick', instanceId: I('arr:i1'), groupId: 'g_vox', order: 1 }], ctx);
    expect(r.doc!.instances[I('arr:i1')].altPicks).toEqual({ g_vox: 1 });
    expect(canonicalJson(applyOps(r.doc, r.inverse, ctx).doc)).toBe(canonicalJson(doc));
    expect(applyOps(r.doc, [{ op: 'set_instance_alt_pick', instanceId: I('arr:i1'), groupId: 'g_vox', order: 1 }], ctx).inverse).toEqual([]);
    const reasons = (op: unknown) => applyOps(doc, [op as Op], ctx).dropped.map((d) => d.reason);
    expect(reasons({ op: 'set_instance_alt_pick', instanceId: 'arr:i1', groupId: 'g_vox', order: -1 })).toEqual(['invalid']);
    expect(reasons({ op: 'set_instance_alt_pick', instanceId: 'arr:i1', groupId: 'g_vox', order: 1.5 })).toEqual(['invalid']);
    expect(reasons({ op: 'set_instance_alt_pick', instanceId: 'arr:i1', groupId: '', order: 1 })).toEqual(['invalid']);
    expect(reasons({ op: 'set_instance_alt_pick', instanceId: 'arr:nope', groupId: 'g_vox', order: 1 })).toEqual(['unknown_instance']);
  });

  it('picks of different groups or instances don\'t collide; deleting the instance does', () => {
    const a = opFieldKeys({ op: 'set_instance_alt_pick', instanceId: I('i1'), groupId: 'g1', order: 0 });
    expect(a).toEqual(['inst:i1:alt:g1']);
    expect(fieldKeysOverlap(a, opFieldKeys({ op: 'set_instance_alt_pick', instanceId: I('i1'), groupId: 'g2', order: 0 }))).toBe(false);
    expect(fieldKeysOverlap(a, opFieldKeys({ op: 'set_instance_alt_pick', instanceId: I('i2'), groupId: 'g1', order: 0 }))).toBe(false);
    expect(fieldKeysOverlap(a, opFieldKeys({ op: 'delete_instance', instanceId: I('i1') }))).toBe(true);
  });

  it('an undone delete brings the picks back; a duplicate keeps them; a section paste keeps them', () => {
    const doc = apply(seeded(['sc_v', 'sc_v']), [{ op: 'set_instance_alt_pick', instanceId: I('arr:i1'), groupId: 'g_vox', order: 2 }]);
    const gone = applyOps(doc, [{ op: 'delete_instance', instanceId: I('arr:i1') }], ctx);
    expect(canonicalJson(applyOps(gone.doc, gone.inverse, ctx).doc)).toBe(canonicalJson(doc));
    const dup = apply(doc, [{ op: 'duplicate_instance', sourceInstanceId: I('arr:i1'), newInstanceId: I('arr:d'), orderKey: 'a9', linked: false, newVariantId: V('arr:vd') }]);
    expect(dup.instances[I('arr:d')].altPicks).toEqual({ g_vox: 2 });
    const clip = copySections(doc, CATALOG, [I('arr:i1')])!;
    let n = 0;
    const paste = pasteSectionOps(doc, clip, 2, {}, { instance: () => I(`arr:p${++n}`), variant: () => V(`arr:pv${n}`) });
    const pasted = apply(doc, paste.ops);
    expect(pasted.instances[paste.instanceIds[0]].altPicks).toEqual({ g_vox: 2 });
  });

  it('validateDoc reads altPicks; a malformed one is named', () => {
    const doc = apply(seeded(['sc_v']), [{ op: 'set_instance_alt_pick', instanceId: I('arr:i1'), groupId: 'g_vox', order: 1 }]);
    expect(validateDoc(doc)).toEqual([]);
    const bad = JSON.parse(JSON.stringify(doc));
    bad.instances['arr:i1'].altPicks = { g_vox: 'two' };
    expect(validateDoc(bad).some((p: string) => p.includes('altPicks g_vox must be a whole number'))).toBe(true);
  });

  it('a version restore brings the picks back with altPicks: true; a proposal keeps the user\'s', () => {
    const older = apply(seeded(['sc_v', 'sc_v']), [{ op: 'set_instance_alt_pick', instanceId: I('arr:i2'), groupId: 'g_vox', order: 0 }]);
    const now = apply(seeded(['sc_v', 'sc_v']), [{ op: 'set_instance_alt_pick', instanceId: I('arr:i1'), groupId: 'g_vox', order: 2 }]);
    const restore = replaceDocOps(now, older, { altPicks: true });
    expect(restore).toEqual([
      { op: 'set_instance_alt_pick', instanceId: 'arr:i1', groupId: 'g_vox', order: null },
      { op: 'set_instance_alt_pick', instanceId: 'arr:i2', groupId: 'g_vox', order: 0 },
    ]);
    expect(canonicalJson(apply(now, restore))).toBe(canonicalJson(older));
    expect(replaceDocOps(now, older)).toEqual([]);
  });
});
