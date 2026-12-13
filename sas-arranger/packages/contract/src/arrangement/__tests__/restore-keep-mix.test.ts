/**
 * Restore track, keeping the mix (S-197, D-081 point 4: the web never touches
 * mix fields): `restoreTrackOps(…, { keepMix: true })` resets a row's
 * ARRANGEMENT (deletions, clips, fades, treatments, phase) and keeps its lane
 * gain and gain envelope exactly. Still one batch with an exact inverse.
 */
import { describe, expect, it } from 'vitest';

import { applyOps } from '../apply';
import { canonicalJson } from '../canonical';
import { layerBars } from '../clipboard';
import { restoreTrackOps } from '../restore';
import { seedDoc } from '../seed';
import { asArrangementId, type ArrangementDoc, type Op, type TrackId, type VariantId } from '../types';
import { CATALOG } from './scenarios';

const V = (s: string) => s as VariantId;
const T = (s: string) => s as TrackId;
const ctx = { catalog: CATALOG };
const seeded = (): ArrangementDoc => seedDoc(CATALOG, null, { arrangementId: asArrangementId('arr'), projectId: 'p' });
const apply = (d: ArrangementDoc, ops: Op[]): ArrangementDoc => {
  const r = applyOps(d, ops, ctx);
  expect(r.dropped).toEqual([]);
  return r.doc!;
};

const ENVELOPE = [{ beat: 0, db: -3 }, { beat: 8, db: 0 }];
const EDITED = (): ArrangementDoc =>
  apply(seeded(), [
    { op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_a_kick'), play: { mask: '0111' } },
    { op: 'set_layer_splits', variantId: V('arr:v1'), trackId: T('t_a_kick'), splits: [3] },
    { op: 'set_layer_fade', variantId: V('arr:v1'), trackId: T('t_a_kick'), fadeInBeats: 2 },
    { op: 'set_treatment', variantId: V('arr:v1'), trackId: T('t_a_kick'), treatment: { id: 'f', type: 'fill_roll8', bar: 4 } },
    { op: 'set_layer_gain', variantId: V('arr:v1'), trackId: T('t_a_kick'), gainDb: -6 },
    { op: 'set_layer_gain_envelope', variantId: V('arr:v1'), trackId: T('t_a_kick'), points: ENVELOPE },
    { op: 'set_layer_play', variantId: V('arr:v2'), trackId: T('t_a_kick'), play: 'on' }, // a guest, no mix
  ]);

describe('restoreTrackOps with keepMix', () => {
  it('resets the arrangement, keeps gain and the envelope exactly; one batch, exact undo', () => {
    const edited = EDITED();
    const ops = restoreTrackOps(edited, CATALOG, T('t_a_kick'), { keepMix: true });
    expect(ops).toEqual([
      { op: 'put_layer', variantId: 'arr:v1', trackId: 't_a_kick', lane: { gainDb: -6, gainEnvelope: ENVELOPE } },
      { op: 'clear_layer', variantId: 'arr:v2', trackId: 't_a_kick' },
    ]);
    const r = applyOps(edited, ops, ctx);
    expect(r.dropped).toEqual([]);
    expect(r.doc!.variants[V('arr:v1')].layers[T('t_a_kick')]).toEqual({ gainDb: -6, gainEnvelope: ENVELOPE });
    expect(layerBars(r.doc!, CATALOG, T('t_a_kick')).map((b) => b.on)).toEqual(layerBars(seeded(), CATALOG, T('t_a_kick')).map((b) => b.on));
    expect(canonicalJson(applyOps(r.doc, r.inverse, ctx).doc)).toBe(canonicalJson(edited));
  });

  it('nothing but mix left: nothing to restore; without keepMix the mix goes too (unchanged default)', () => {
    const mixOnly = apply(seeded(), [{ op: 'set_layer_gain', variantId: V('arr:v1'), trackId: T('t_a_kick'), gainDb: -6 }]);
    expect(restoreTrackOps(mixOnly, CATALOG, T('t_a_kick'), { keepMix: true })).toEqual([]);
    expect(restoreTrackOps(mixOnly, CATALOG, T('t_a_kick'))).toEqual([{ op: 'clear_layer', variantId: 'arr:v1', trackId: 't_a_kick' }]);
    const once = applyOps(EDITED(), restoreTrackOps(EDITED(), CATALOG, T('t_a_kick'), { keepMix: true }), ctx).doc!;
    expect(restoreTrackOps(once, CATALOG, T('t_a_kick'), { keepMix: true })).toEqual([]); // idempotent
  });

  it("a home variant with new layers off: put back 'on' with its mix kept", () => {
    const off = apply(seeded(), [
      { op: 'set_variant_new_layers', variantId: V('arr:v1'), newLayers: 'off' },
      { op: 'set_layer_gain', variantId: V('arr:v1'), trackId: T('t_a_kick'), gainDb: -4 },
    ]);
    expect(restoreTrackOps(off, CATALOG, T('t_a_kick'), { keepMix: true })).toEqual([
      { op: 'put_layer', variantId: 'arr:v1', trackId: 't_a_kick', lane: { play: 'on', gainDb: -4 } },
    ]);
  });
});
