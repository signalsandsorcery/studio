/**
 * Forward compatibility (S-098): a field this contract doesn't know — written
 * by a NEWER peer — survives every op that rebuilds its lane, variant,
 * instance or treatment, and every inverse (undo / redo). Sync skew is still
 * refused at the gateway (contract_version); this is belt and braces.
 */
import { describe, expect, it } from 'vitest';

import { applyOps, copyVariantInit, validateDoc } from '../apply';
import { canonicalJson } from '../canonical';
import { copySections, pasteSectionOps } from '../clipboard';
import { seedDoc } from '../seed';
import { asArrangementId, type ArrangementDoc, type InstanceId, type Op, type TrackId, type VariantId } from '../types';
import { CATALOG } from './scenarios';

const I = (s: string) => s as InstanceId;
const V = (s: string) => s as VariantId;
const T = (s: string) => s as TrackId;
const ctx = { catalog: CATALOG };
const FUTURE = { nested: [1, { deep: 'x' }] };

/** The seeded doc (a, b, c), as a newer peer would store it: unknown fields at every level. */
function futureDoc(): ArrangementDoc {
  const d = seedDoc(CATALOG, null, { arrangementId: asArrangementId('arr'), projectId: 'p' });
  const withTreatment = applyOps(d, [{ op: 'set_treatment', variantId: V('arr:v1'), trackId: T('t_a_kick'), treatment: { id: 'tr1', type: 'stutter', bar: 1 } }], ctx).doc!;
  const raw = JSON.parse(JSON.stringify(withTreatment)) as Record<string, any>;
  const lane = raw.variants['arr:v1'].layers.t_a_kick;
  lane.futureField = FUTURE;
  lane.treatments[0].futureTreatment = 7;
  raw.variants['arr:v1'].futureVariant = 'v';
  raw.instances['arr:i1'].futureInstance = true;
  // A lane that holds ONLY an unknown field is not empty.
  raw.variants['arr:v1'].layers.t_a_bass = { futureField: FUTURE };
  expect(validateDoc(raw)).toEqual([]);
  return raw as ArrangementDoc;
}
const laneOf = (d: ArrangementDoc | null, v = 'arr:v1', t = 't_a_kick') => d!.variants[V(v)].layers[T(t)] as Record<string, unknown> | undefined;

describe('unknown fields survive every rebuild (S-098 forward compatibility)', () => {
  const lane = (ops: Op[]): Op[] => ops;
  const cases: Array<[string, Op[]]> = [
    ['set_layer_play', lane([{ op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_a_kick'), play: { mask: '0110' } }])],
    ['set_layer_fade', lane([{ op: 'set_layer_fade', variantId: V('arr:v1'), trackId: T('t_a_kick'), fadeInBeats: 2, fadeOutBeats: 4 }])],
    ['set_layer_gain', lane([{ op: 'set_layer_gain', variantId: V('arr:v1'), trackId: T('t_a_kick'), gainDb: -3 }])],
    [
      'set_layer_phase (+ offset, segments)',
      lane([{ op: 'set_layer_phase', variantId: V('arr:v1'), trackId: T('t_a_kick'), phase: 'run', offsetBeats: 4, segments: [{ fromBar: 3, offsetBeats: 0 }] }]),
    ],
    ['set_treatment', lane([{ op: 'set_treatment', variantId: V('arr:v1'), trackId: T('t_a_kick'), treatment: { id: 'tr2', type: 'reverse_bar', bar: 3 } }])],
    ['clear_treatment', lane([{ op: 'clear_treatment', variantId: V('arr:v1'), trackId: T('t_a_kick'), treatmentId: 'tr1' }])],
    ['set_variant_length', lane([{ op: 'set_variant_length', variantId: V('arr:v1'), lengthBars: 8 }])],
    ['rename_variant', lane([{ op: 'rename_variant', variantId: V('arr:v1'), name: 'Verse' }])],
    ['set_instance_label', lane([{ op: 'set_instance_label', instanceId: I('arr:i1'), label: 'Intro' }])],
    ['set_instance_color', lane([{ op: 'set_instance_color', instanceId: I('arr:i1'), color: '#aabbcc' }])],
    ['clear_layer (undo restores it)', lane([{ op: 'clear_layer', variantId: V('arr:v1'), trackId: T('t_a_kick') }])],
    ['delete_instance (undo restores the variant)', lane([{ op: 'delete_instance', instanceId: I('arr:i1') }])],
    ['make_unique', lane([{ op: 'make_unique', instanceId: I('arr:i1'), newVariantId: V('arr:v9') }])],
  ];

  it.each(cases)('%s: apply, undo, redo', (_name, ops) => {
    const start = futureDoc();
    const fwd = applyOps(start, ops, ctx);
    expect(fwd.dropped).toEqual([]);
    const after = fwd.doc!;
    for (const d of [after]) {
      const v = d.variants[V('arr:v1')] ?? d.variants[V('arr:v9')];
      const kick = v?.layers[T('t_a_kick')] as Record<string, unknown> | undefined;
      if (kick) expect(kick.futureField).toEqual(FUTURE);
      if (v) expect((v as unknown as Record<string, unknown>).futureVariant).toBe('v');
      if (d.instances[I('arr:i1')]) expect((d.instances[I('arr:i1')] as unknown as Record<string, unknown>).futureInstance).toBe(true);
    }
    const undo = applyOps(after, fwd.inverse, ctx);
    expect(undo.dropped).toEqual([]);
    expect(canonicalJson(undo.doc)).toBe(canonicalJson(start));
    const redo = applyOps(undo.doc, undo.inverse, ctx);
    expect(canonicalJson(redo.doc)).toBe(canonicalJson(after));
  });

  it('the treatment keeps its unknown field through a lane edit', () => {
    const after = applyOps(futureDoc(), [{ op: 'set_layer_gain', variantId: V('arr:v1'), trackId: T('t_a_kick'), gainDb: -6 }], ctx).doc;
    expect((laneOf(after)!.treatments as Array<Record<string, unknown>>)[0].futureTreatment).toBe(7);
  });

  it('a lane holding only an unknown field survives an edit of it, and put_variant / create round-trip it', () => {
    const start = futureDoc();
    const after = applyOps(start, [{ op: 'set_layer_gain', variantId: V('arr:v1'), trackId: T('t_a_bass'), gainDb: -2 }], ctx).doc;
    expect(laneOf(after, 'arr:v1', 't_a_bass')).toEqual({ futureField: FUTURE, gainDb: -2 });
    const put = applyOps(start, [{ op: 'put_variant', variant: start.variants[V('arr:v1')] }], ctx).doc;
    expect(canonicalJson(put)).toBe(canonicalJson(start));
    const recreated = applyOps(null, applyOps(start, [{ op: 'delete_arrangement', arrangementId: start.id }], ctx).inverse, ctx).doc;
    expect(canonicalJson(recreated!.variants)).toBe(canonicalJson(start.variants));
    expect(canonicalJson(recreated!.instances)).toBe(canonicalJson(start.instances));
  });

  it('independent copies (duplicate, section paste, a library drop) keep them', () => {
    const start = futureDoc();
    const dup = applyOps(start, [{ op: 'duplicate_instance', sourceInstanceId: I('arr:i1'), newInstanceId: I('dup'), orderKey: 'a9', linked: false, newVariantId: V('dupv') }], ctx).doc!;
    expect(laneOf(dup, 'dupv')!.futureField).toEqual(FUTURE);
    expect((dup.variants[V('dupv')] as unknown as Record<string, unknown>).futureVariant).toBe('v');
    expect(copyVariantInit(start.variants[V('arr:v1')])).toMatchObject({ futureVariant: 'v' });
    const clip = copySections(start, CATALOG, [I('arr:i1')])!;
    let n = 0;
    const paste = pasteSectionOps(start, clip, 3, {}, { instance: () => I(`p${++n}`), variant: () => V(`pv${n}`) });
    const pasted = applyOps(start, paste.ops, ctx).doc!;
    expect(laneOf(pasted, 'pv1')!.futureField).toEqual(FUTURE);
    expect((pasted.variants[V('pv1')] as unknown as Record<string, unknown>).futureVariant).toBe('v');
  });

  it('a doc with nothing unknown is byte-identical to before (no new keys appear)', () => {
    const plain = seedDoc(CATALOG, null, { arrangementId: asArrangementId('arr'), projectId: 'p' });
    const edited = applyOps(plain, [{ op: 'set_layer_gain', variantId: V('arr:v1'), trackId: T('t_a_kick'), gainDb: -3 }], ctx).doc!;
    expect(Object.keys(laneOf(edited)!)).toEqual(['gainDb']);
  });
});
