/**
 * replaceDocOps (S-199): one batch that makes a document's arrangement
 * another's — the web's "Restore this version" and the desktop's "use this
 * proposal". It must give the same document the desktop's replaceWithOps did
 * (pinned against a verbatim copy below), restore a version exactly (with
 * mute / solo on request), write only what differs, keep the user's library,
 * and undo in one step.
 */
import { describe, expect, it } from 'vitest';

import { applyOps, validateDoc } from '../apply';
import { canonicalJson } from '../canonical';
import { keyBetween, orderedInstances } from '../order';
import { replaceDocOps } from '../replace';
import type { ArrangementDoc, InstanceId, Op, TrackId, Variant, VariantId } from '../types';
import { CATALOG, SCENARIOS } from './scenarios';

const I = (s: string) => s as InstanceId;
const V = (s: string) => s as VariantId;
const T = (s: string) => s as TrackId;
const ctx = { catalog: CATALOG };
const docs = SCENARIOS.map((make) => make()).filter((s) => s.catalog === CATALOG && s.lowerCatalog === CATALOG);

/** sas-app's replaceWithOps (arrangement-sync-service.ts, before S-199), verbatim: the behaviour to keep. */
function replaceWithOps(current: ArrangementDoc, next: ArrangementDoc): Op[] {
  const ops: Op[] = [];
  for (const inst of orderedInstances(current)) ops.push({ op: 'delete_instance', instanceId: inst.id });
  for (const variant of Object.values(current.variants)) {
    if (!variant.inLibrary && !next.variants[variant.id]) ops.push({ op: 'delete_variant', variantId: variant.id });
  }
  for (const variant of Object.values(next.variants)) {
    const mine = current.variants[variant.id];
    const kept: Variant = mine?.inLibrary ? { ...variant, inLibrary: true as const, ...(mine.name !== undefined ? { name: mine.name } : {}) } : variant;
    ops.push({ op: 'put_variant', variant: kept });
  }
  for (const inst of orderedInstances(next)) {
    ops.push({
      op: 'insert_instance',
      instanceId: inst.id,
      orderKey: inst.orderKey,
      variantId: inst.variantId,
      ...(inst.label !== undefined ? { label: inst.label } : {}),
      ...(inst.color !== undefined ? { color: inst.color } : {}),
    });
  }
  return ops;
}

/** Apply cleanly, validate, undo exactly; the result. */
function replaced(current: ArrangementDoc, target: ArrangementDoc, opts?: { trackStates?: boolean }): { doc: ArrangementDoc; ops: Op[] } {
  const ops = replaceDocOps(current, target, opts);
  const result = applyOps(current, ops, ctx);
  expect(result.dropped).toEqual([]);
  expect(validateDoc(result.doc)).toEqual([]);
  expect(canonicalJson(applyOps(result.doc, result.inverse, ctx).doc)).toBe(canonicalJson(current));
  return { doc: result.doc!, ops };
}
/** An order key after every section. */
const atEnd = (d: ArrangementDoc): string => keyBetween(orderedInstances(d).at(-1)!.orderKey, null);
const arrangement = (d: ArrangementDoc) => canonicalJson({ instances: d.instances, variants: d.variants });
const apply = (d: ArrangementDoc, ops: Op[]): ArrangementDoc => {
  const r = applyOps(d, ops, ctx);
  expect(r.dropped).toEqual([]);
  return r.doc!;
};

describe('replaceDocOps', () => {
  it('every pair of literal scenarios: the same document the desktop’s replaceWithOps gave, in one undoable batch', () => {
    expect(docs.length).toBeGreaterThan(8);
    for (const a of docs) {
      for (const b of docs) {
        const mine = replaced(a.doc, b.doc).doc;
        const theirs = applyOps(a.doc, replaceWithOps(a.doc, b.doc), ctx).doc!;
        // Pickup bars (S-385, after replaceWithOps): the timeline's, so they come with it.
        if (b.doc.pickupBars) theirs.pickupBars = b.doc.pickupBars;
        else delete theirs.pickupBars;
        expect([a.name, b.name, canonicalJson(mine)]).toEqual([a.name, b.name, canonicalJson(theirs)]);
        expect(mine.pickupBars).toBe(b.doc.pickupBars);
        expect(arrangement(mine)).toBe(arrangement(b.doc));
        // The document stays this one: its id, name and mute / solo.
        expect([mine.id, mine.name, canonicalJson(mine.trackStates ?? {})]).toEqual([a.doc.id, a.doc.name, canonicalJson(a.doc.trackStates ?? {})]);
      }
    }
  });

  it('a later version restored: exactly the earlier document again, mute / solo included on request', () => {
    const v1 = docs.find((s) => s.name === 'paint')!.doc;
    const [first, second, third] = orderedInstances(v1);
    const v2 = apply(v1, [
      { op: 'move_instance', instanceId: first.id, orderKey: atEnd(v1) },
      { op: 'set_instance_label', instanceId: second.id, label: 'Drop' },
      { op: 'set_instance_color', instanceId: second.id, color: '#ff8800' },
      { op: 'make_unique', instanceId: third.id, newVariantId: V('u1') },
      { op: 'set_layer_play', variantId: V('u1'), trackId: T('t_a_kick'), play: 'off' },
      { op: 'insert_instance', instanceId: I('new1'), orderKey: keyBetween(atEnd(v1), null), variantId: first.variantId },
      { op: 'set_track_mute', trackId: T('t_a_bass'), muted: true },
      { op: 'set_track_solo', trackId: T('t_a_kick'), soloed: true },
    ]);
    expect(canonicalJson(replaced(v2, v1, { trackStates: true }).doc)).toBe(canonicalJson(v1));
    // Without trackStates, the rows' M / S stay as they are now.
    const kept = replaced(v2, v1).doc;
    expect([arrangement(kept), kept.trackStates]).toEqual([arrangement(v1), v2.trackStates]);
    // And forward again.
    expect(canonicalJson(replaced(v1, v2, { trackStates: true }).doc)).toBe(canonicalJson(v2));
  });

  it('writes only what differs, with the most specific op', () => {
    const doc = docs.find((s) => s.name === 'paint')!.doc;
    expect(replaceDocOps(doc, doc, { trackStates: true })).toEqual([]);
    const [first, second] = orderedInstances(doc);
    const moved = apply(doc, [{ op: 'move_instance', instanceId: first.id, orderKey: atEnd(doc) }]);
    expect(replaceDocOps(doc, moved)).toEqual([{ op: 'move_instance', instanceId: first.id, orderKey: atEnd(doc) }]);
    const relabelled = apply(doc, [{ op: 'set_instance_label', instanceId: second.id, label: 'Drop' }]);
    expect(replaceDocOps(relabelled, doc)).toEqual([{ op: 'set_instance_label', instanceId: second.id, label: null }]);
    const painted = apply(doc, [{ op: 'set_layer_play', variantId: first.variantId, trackId: T('t_a_kick'), play: 'off' }]);
    expect(replaceDocOps(painted, doc)).toEqual([{ op: 'put_variant', variant: doc.variants[first.variantId] }]);
  });

  it('a section whose scene content another section takes over: never collected on the way', () => {
    // current: only i1 uses v1. target: i1 gone, i2 (new) uses v1. Deleting i1 first would collect v1.
    const doc = docs.find((s) => s.name === 'paint')!.doc;
    const [first] = orderedInstances(doc);
    const shared = Object.values(doc.instances).filter((i) => i.variantId === first.variantId);
    const target = apply(doc, [
      { op: 'insert_instance', instanceId: I('took-over'), orderKey: atEnd(doc), variantId: first.variantId },
      ...shared.map((i): Op => ({ op: 'delete_instance', instanceId: i.id })),
    ]);
    expect(target.variants[first.variantId]).toBeDefined();
    expect(arrangement(replaced(doc, target).doc)).toBe(arrangement(target));
  });

  it('the user’s library stays: a saved variant the version lacks is kept, and keeps its library name', () => {
    const doc = docs.find((s) => s.name === 'paint')!.doc;
    const [first] = orderedInstances(doc);
    const saved = apply(doc, [{ op: 'save_variant_to_library', variantId: first.variantId, name: 'My verse' }]);
    // The version has the same variant, unsaved and differently named: ours stays saved, with our name.
    const result = replaced(saved, doc).doc;
    expect([result.variants[first.variantId].inLibrary, result.variants[first.variantId].name]).toEqual([true, 'My verse']);
    // A version without that scene content at all: the library copy stays.
    const other = docs.find((s) => s.name === 'resize')!.doc;
    expect(replaced(saved, other).doc.variants[first.variantId]?.inLibrary).toBe(true);
  });
});
