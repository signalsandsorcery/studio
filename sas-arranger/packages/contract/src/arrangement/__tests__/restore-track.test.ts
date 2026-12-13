/**
 * Restore a track (S-181, D-076): every lane of one row back to what a fresh
 * seed gives it — the existing clear_layer / put_layer ops, so ONE batch with
 * an exact inverse, no new op and no schema change. M / S and other rows are
 * untouched; a row already at its default restores to nothing.
 */
import { describe, expect, it } from 'vitest';

import { applyOps, resolveLayerPlay, validateDoc } from '../apply';
import { canonicalJson } from '../canonical';
import { layerBars } from '../clipboard';
import { restoreTrackOps } from '../restore';
import { seedDoc } from '../seed';
import { asArrangementId, type ArrangementDoc, type InstanceId, type Op, type TrackId, type VariantId } from '../types';
import { CATALOG, SCENARIOS } from './scenarios';

const V = (s: string) => s as VariantId;
const T = (s: string) => s as TrackId;
const I = (s: string) => s as InstanceId;
const ctx = { catalog: CATALOG };
const seeded = (): ArrangementDoc => seedDoc(CATALOG, null, { arrangementId: asArrangementId('arr'), projectId: 'p' });
const apply = (d: ArrangementDoc, ops: Op[]): ArrangementDoc => {
  const r = applyOps(d, ops, ctx);
  expect(r.dropped).toEqual([]);
  return r.doc!;
};
/** Restore, check the batch applies cleanly and undoes exactly; the restored doc. */
const restore = (d: ArrangementDoc, trackId: string): ArrangementDoc => {
  const ops = restoreTrackOps(d, CATALOG, T(trackId));
  const r = applyOps(d, ops, ctx);
  expect(r.dropped).toEqual([]);
  expect(canonicalJson(applyOps(r.doc, r.inverse, ctx).doc)).toBe(canonicalJson(d));
  return r.doc!;
};

// The kick (verse, arr:v1 · 4 bars) after everything a user can do to a row.
const EDITS: Op[] = [
  { op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_a_kick'), play: { mask: '0111' } }, // bar 1 deleted
  { op: 'set_layer_splits', variantId: V('arr:v1'), trackId: T('t_a_kick'), splits: [3] },
  { op: 'set_layer_gain', variantId: V('arr:v1'), trackId: T('t_a_kick'), gainDb: -6 },
  { op: 'set_layer_fade', variantId: V('arr:v1'), trackId: T('t_a_kick'), fadeInBeats: 2, fadeOutBeats: 1, fadeInCurve: 'linear' },
  { op: 'set_layer_gain_envelope', variantId: V('arr:v1'), trackId: T('t_a_kick'), points: [{ beat: 0, db: -3 }, { beat: 8, db: 0 }] },
  { op: 'set_treatment', variantId: V('arr:v1'), trackId: T('t_a_kick'), treatment: { id: 'f', type: 'fill_roll8', bar: 4 } },
  { op: 'set_layer_phase', variantId: V('arr:v1'), trackId: T('t_a_kick'), phase: 'run' },
  { op: 'set_layer_play', variantId: V('arr:v2'), trackId: T('t_a_kick'), play: 'on' }, // a guest in the chorus
];

describe('restoreTrackOps', () => {
  it('after a delete, a split, gain / fades / curve / envelope, a treatment, a phase and a guest: the row is the seed’s again', () => {
    const base = seeded();
    const edited = apply(base, [
      ...EDITS,
      { op: 'set_layer_gain', variantId: V('arr:v1'), trackId: T('t_a_bass'), gainDb: -3 }, // another row
      { op: 'set_track_mute', trackId: T('t_a_kick'), muted: true },
    ]);
    expect(restoreTrackOps(edited, CATALOG, T('t_a_kick'))).toEqual([
      { op: 'clear_layer', variantId: 'arr:v1', trackId: 't_a_kick' },
      { op: 'clear_layer', variantId: 'arr:v2', trackId: 't_a_kick' },
    ]);
    const restored = restore(edited, 't_a_kick');
    expect(layerBars(restored, CATALOG, T('t_a_kick'))).toEqual(layerBars(base, CATALOG, T('t_a_kick')));
    expect(Object.values(restored.variants).some((v) => 't_a_kick' in v.layers)).toBe(false);
    // Other rows and M / S untouched.
    expect(restored.variants[V('arr:v1')].layers[T('t_a_bass')]).toEqual({ gainDb: -3 });
    expect(restored.trackStates).toEqual({ t_a_kick: { muted: true } });
  });

  it('idempotent: a row already at its default restores to nothing; an unknown track too', () => {
    expect(restoreTrackOps(seeded(), CATALOG, T('t_a_kick'))).toEqual([]);
    expect(restoreTrackOps(restore(apply(seeded(), EDITS), 't_a_kick'), CATALOG, T('t_a_kick'))).toEqual([]);
    expect(restoreTrackOps(apply(seeded(), EDITS), CATALOG, T('nope'))).toEqual([]);
  });

  it('a home variant whose new layers are off: the track is put back ON there (as a fresh seed plays it)', () => {
    const off = apply(seeded(), [{ op: 'set_variant_new_layers', variantId: V('arr:v1'), newLayers: 'off' }]);
    expect(resolveLayerPlay(off.variants[V('arr:v1')], { id: T('t_a_kick'), homeSceneId: 'sc_a' as never }).play).toBe('off');
    expect(restoreTrackOps(off, CATALOG, T('t_a_kick'))).toEqual([{ op: 'put_layer', variantId: 'arr:v1', trackId: 't_a_kick', lane: { play: 'on' } }]);
    const back = restore(off, 't_a_kick');
    expect(layerBars(back, CATALOG, T('t_a_kick'))).toEqual(layerBars(seeded(), CATALOG, T('t_a_kick')));
    expect(restoreTrackOps(back, CATALOG, T('t_a_kick'))).toEqual([]); // plain 'on' there is its default
    const gained = apply(back, [{ op: 'set_layer_gain', variantId: V('arr:v1'), trackId: T('t_a_kick'), gainDb: -4 }]);
    expect(restoreTrackOps(gained, CATALOG, T('t_a_kick'))).toEqual([{ op: 'put_layer', variantId: 'arr:v1', trackId: 't_a_kick', lane: { play: 'on' } }]);
  });

  it('every variant: unique copies and library variants off the timeline too', () => {
    const d = apply(seeded(), [
      { op: 'duplicate_instance', sourceInstanceId: I('arr:i1'), newInstanceId: I('copy'), orderKey: 'a9', linked: false, newVariantId: V('copyv') },
      { op: 'set_layer_gain', variantId: V('copyv'), trackId: T('t_a_kick'), gainDb: -9 },
      { op: 'set_layer_gain', variantId: V('arr:v1'), trackId: T('t_a_kick'), gainDb: -2 },
      { op: 'save_variant_to_library', variantId: V('arr:v1'), name: 'a · quiet kick' },
      { op: 'delete_instance', instanceId: I('arr:i1') },
    ]);
    expect(d.variants[V('arr:v1')].inLibrary).toBe(true);
    expect(restoreTrackOps(d, CATALOG, T('t_a_kick')).map((op) => (op as { variantId: string }).variantId)).toEqual(['arr:v1', 'copyv']);
    restore(d, 't_a_kick');
  });

  it("forward compatible: a newer peer's lane keys go with the reset and come back on undo", () => {
    const raw = JSON.parse(JSON.stringify(seeded()));
    raw.variants['arr:v1'].layers.t_a_kick = { gainDb: -2, wobble: { rate: 3 } };
    expect(validateDoc(raw)).toEqual([]);
    const restored = restore(raw, 't_a_kick'); // the undo check covers the extras coming back
    expect('t_a_kick' in restored.variants[V('arr:v1')].layers).toBe(false);
  });

  it.each(SCENARIOS.map((make) => make()))('$name: every row restores cleanly, undoes exactly, and then has nothing left to restore', (s) => {
    for (const track of s.lowerCatalog.tracks) {
      const ops = restoreTrackOps(s.doc, s.lowerCatalog, track.id);
      const r = applyOps(s.doc, ops, { catalog: s.lowerCatalog });
      expect(r.dropped).toEqual([]);
      expect(canonicalJson(applyOps(r.doc, r.inverse, { catalog: s.lowerCatalog }).doc)).toBe(canonicalJson(s.doc));
      expect(restoreTrackOps(r.doc!, s.lowerCatalog, track.id)).toEqual([]);
      // At its default in every variant: no lane — or plain 'on' where its home scene's new layers are off.
      for (const variant of Object.values(r.doc!.variants)) {
        const lane = variant.layers[track.id];
        const homeOff = variant.sceneId === track.homeSceneId && variant.newLayers === 'off';
        expect(lane === undefined ? 'none' : canonicalJson(lane), `${s.name} ${track.id} in ${variant.id}`).toBe(homeOff ? '{"play":"on"}' : 'none');
      }
      for (const other of s.lowerCatalog.tracks.filter((t) => t.id !== track.id)) {
        expect(layerBars(r.doc!, s.lowerCatalog, other.id)).toEqual(layerBars(s.doc, s.lowerCatalog, other.id));
      }
    }
  });
});
