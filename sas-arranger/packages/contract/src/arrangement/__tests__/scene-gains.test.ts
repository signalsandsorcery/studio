/**
 * Scene gains (S-270, contract 0.9.0): a per-scene level offset on every stem
 * of the scene, wherever it plays, on top of the lane gains — the op that sets
 * it (normalized, exact inverse, dropped for a scene the catalog doesn't know,
 * a newer peer's fields carried), the document (validated, restored with an
 * undone delete), its field key, and LOWERING: folded into each lane's and
 * treatment's gain_db (guests by their home scene), absent = bit-identical.
 */
import { describe, expect, it } from 'vitest';

import { applyOps, validateDoc } from '../apply';
import { canonicalJson } from '../canonical';
import { fieldKeysOverlap, opFieldKeys } from '../fieldKeys';
import { lowerLiteral } from '../lower';
import { replaceDocOps } from '../replace';
import type { ArrangementDoc, Op, SceneGain, SceneId, TrackId, VariantId } from '../types';
import { CATALOG, SCENARIOS } from './scenarios';

const S = (s: string) => s as SceneId;
const T = (s: string) => s as TrackId;
const V = (s: string) => s as VariantId;
const ctx = { catalog: CATALOG };
const paint = (): ArrangementDoc => SCENARIOS[0]().doc;
const gain = (gainDb: number, source = 'kick-match', extra: Partial<SceneGain> = {}): SceneGain => ({ gainDb, source, ...extra });
const apply = (doc: ArrangementDoc, ops: Op[]) => applyOps(doc, ops, ctx);

describe('set_scene_gain', () => {
  it('sets, normalizes (0.1 dB, ±24 dB) and undoes exactly; the same value again is a no-op', () => {
    const doc = paint();
    const r = apply(doc, [{ op: 'set_scene_gain', sceneId: S('sc_a'), gain: gain(2.04) }]);
    expect(r.dropped).toEqual([]);
    expect(r.doc!.sceneGains).toEqual({ sc_a: { gainDb: 2, source: 'kick-match' } });
    expect(canonicalJson(applyOps(r.doc, r.inverse, ctx).doc)).toBe(canonicalJson(doc));
    expect(apply(doc, [{ op: 'set_scene_gain', sceneId: S('sc_b'), gain: gain(-99) }]).doc!.sceneGains![S('sc_b')].gainDb).toBe(-24);
    const again = apply(r.doc!, [{ op: 'set_scene_gain', sceneId: S('sc_a'), gain: gain(2) }]);
    expect([again.inverse, again.doc === r.doc]).toEqual([[], true]);
  });

  it('null clears it (an empty map goes); the inverse puts the evidence back as it was', () => {
    const evidence = gain(-3.5, 'kick-match', { match: { basis: 'kick', measuredLufs: -8.5, targetLufs: -12, confidence: 0.9, headroomDb: 0.5, inputs: 'h', analysis: 'kp-1', at: 't' } });
    const set = apply(paint(), [{ op: 'set_scene_gain', sceneId: S('sc_b'), gain: evidence }]).doc!;
    const cleared = apply(set, [{ op: 'set_scene_gain', sceneId: S('sc_b'), gain: null }]);
    expect(cleared.doc!.sceneGains).toBeUndefined();
    expect(cleared.inverse).toEqual([{ op: 'set_scene_gain', sceneId: 'sc_b', gain: evidence }]);
  });

  it('a scene the catalog doesn’t know: adding is dropped (clearing is fine); malformed payloads are invalid', () => {
    const doc = paint();
    expect(apply(doc, [{ op: 'set_scene_gain', sceneId: S('sc_gone'), gain: gain(1) }]).dropped.map((d) => d.reason)).toEqual(['unknown_scene']);
    expect(apply(doc, [{ op: 'set_scene_gain', sceneId: S('sc_gone'), gain: null }]).dropped).toEqual([]);
    const bad = [{ gainDb: Number.NaN, source: 'manual' }, { gainDb: 1 }, { gainDb: 1, source: 'manual', match: 'x' }, 'loud'];
    for (const g of bad) {
      expect(apply(doc, [{ op: 'set_scene_gain', sceneId: S('sc_a'), gain: g as never }]).dropped.map((d) => d.reason)).toEqual(['invalid']);
    }
  });

  it('a newer peer’s fields are carried; validateDoc reads the map and refuses a malformed one', () => {
    const doc = apply(paint(), [{ op: 'set_scene_gain', sceneId: S('sc_a'), gain: { gainDb: 1, source: 'kick-match', lockedBy: 'future' } as never }]).doc!;
    expect((doc.sceneGains![S('sc_a')] as unknown as Record<string, unknown>).lockedBy).toBe('future');
    expect(validateDoc(doc)).toEqual([]);
    expect(validateDoc({ ...doc, sceneGains: { sc_a: { gainDb: 'loud', source: 'manual' } } })[0]).toMatch(/^sceneGains: gainDb/);
  });

  it('an undone delete of the arrangement brings its scene gains back', () => {
    const doc = apply(paint(), [{ op: 'set_scene_gain', sceneId: S('sc_c'), gain: gain(1.2, 'manual') }]).doc!;
    const deleted = applyOps(doc, [{ op: 'delete_arrangement', arrangementId: doc.id }], ctx);
    expect(canonicalJson(applyOps(null, deleted.inverse, ctx).doc)).toBe(canonicalJson(doc));
  });

  it('its field key is the scene’s gain: it collides with the same scene, never with another or with a lane', () => {
    const a: Op = { op: 'set_scene_gain', sceneId: S('sc_a'), gain: gain(1) };
    expect(opFieldKeys(a)).toEqual(['scene:sc_a:gain']);
    expect(fieldKeysOverlap(opFieldKeys(a), opFieldKeys({ op: 'set_scene_gain', sceneId: S('sc_a'), gain: null }))).toBe(true);
    expect(fieldKeysOverlap(opFieldKeys(a), opFieldKeys({ op: 'set_scene_gain', sceneId: S('sc_b'), gain: null }))).toBe(false);
    expect(fieldKeysOverlap(opFieldKeys(a), opFieldKeys({ op: 'set_layer_gain', variantId: V('v'), trackId: T('t_a_kick'), gainDb: 1 }))).toBe(false);
  });
});

describe('lowering', () => {
  const lanes = (doc: ArrangementDoc) => lowerLiteral(doc, CATALOG).blocks.flatMap((b) => b.lanes.map((l) => ({ block: b.block_id, ref: l.stem_ref, gain: l.gain_db })));

  it('without scene gains: exactly as before (bit-identical lowering)', () => {
    // Every scenario without scene gains (S-381's clip-gains has them too).
    for (const make of SCENARIOS.filter((m) => !m().doc.sceneGains)) {
      const s = make();
      const withEmpty = { ...s.doc, sceneGains: undefined };
      expect(canonicalJson(lowerLiteral(withEmpty, s.lowerCatalog))).toBe(canonicalJson(lowerLiteral(s.doc, s.lowerCatalog)));
    }
  });

  it('every lane of the home scene — a guest too — adds the scene gain to its lane gain; a lane gain cancelled exactly drops out', () => {
    const s = SCENARIOS.find((m) => m().name === 'scene-gains')!();
    const lowered = lanes(s.doc);
    const of = (ref: string) => lowered.filter((l) => l.ref === ref).map((l) => l.gain);
    expect(of('t_a_kick')).toEqual([2, 2]); // its home section and as a guest in b
    expect(of('t_a_bass')).toEqual([3.5]); // lane +1.5, scene +2
    expect(of('t_b_chords')).toEqual([-6.5]); // lane −3, scene −3.5
    expect(of('t_c_bell')).toEqual([1.2]);
    // A lane gain the scene gain cancels: no gain_db at all, as with neither.
    const cancelled = applyOps(s.doc, [{ op: 'set_layer_gain', variantId: V('arr-scene-gains:v1'), trackId: T('t_a_bass'), gainDb: -2 }], ctx).doc!;
    expect(lanes(cancelled).find((l) => l.ref === 't_a_bass')!.gain).toBeUndefined();
  });

  it('a treatment on a scene’s lane carries the scene gain', () => {
    const s = SCENARIOS.find((m) => m().name === 'scene-gains')!();
    const lowered = lowerLiteral(s.doc, CATALOG);
    const fill = lowered.blocks.flatMap((b) => b.treatments ?? []).find((t) => t.stem_ref === 't_a_kick');
    expect(fill?.gain_db).toBe(2);
  });
});

describe('replaceDocOps with scene gains', () => {
  it('a version restore brings them back on request; a proposal (default) keeps the current ones', () => {
    const now = apply(paint(), [
      { op: 'set_scene_gain', sceneId: S('sc_a'), gain: gain(2) },
      { op: 'set_scene_gain', sceneId: S('sc_b'), gain: gain(-1) },
    ]).doc!;
    const then = apply(paint(), [{ op: 'set_scene_gain', sceneId: S('sc_b'), gain: gain(-3.5) }]).doc!;
    const restored = apply(now, replaceDocOps(now, then, { sceneGains: true })).doc!;
    expect(restored.sceneGains).toEqual(then.sceneGains);
    expect(replaceDocOps(now, then)).toEqual([]);
  });
});
