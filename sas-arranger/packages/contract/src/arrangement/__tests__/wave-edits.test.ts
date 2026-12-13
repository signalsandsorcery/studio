/**
 * Wave edits (S-102, contract 0.6.0): fade shapes and gain envelopes as ops
 * with exact inverses, what lowering emits, the fade shapes' values, and the
 * run envelope under the desktop's J15 frames (the compiler parity itself is
 * literal/wave-edits in geometry/treatments tests).
 */
import { describe, expect, it } from 'vitest';

import { applyOps, validateDoc } from '../apply';
import { canonicalJson } from '../canonical';
import { fadeCurve, fadeShapeGain, planGeometry } from '../geometry';
import { gainEnvelopeDb, lowerLiteral } from '../lower';
import { seedDoc } from '../seed';
import { asArrangementId, type ArrangementDoc, type Op, type TrackId, type VariantId } from '../types';
import { CATALOG, waveEdits } from './scenarios';

const V = (s: string) => s as VariantId;
const T = (s: string) => s as TrackId;
const ctx = { catalog: CATALOG };
const seeded = (): ArrangementDoc => seedDoc(CATALOG, null, { arrangementId: asArrangementId('arr'), projectId: 'p' });

function roundTrip(doc: ArrangementDoc, ops: Op[]) {
  const fwd = applyOps(doc, ops, ctx);
  expect(fwd.dropped).toEqual([]);
  const undo = applyOps(fwd.doc, fwd.inverse, ctx);
  expect(canonicalJson(undo.doc)).toBe(canonicalJson(doc));
  const redo = applyOps(undo.doc, undo.inverse, ctx);
  expect(canonicalJson(redo.doc)).toBe(canonicalJson(fwd.doc));
  return fwd;
}

describe('fade shapes (set_layer_fade curves)', () => {
  it('set, change and clear a shape — alone or with a length; the default is stored as absent', () => {
    const r = roundTrip(seeded(), [
      { op: 'set_layer_fade', variantId: V('arr:v1'), trackId: T('t_a_kick'), fadeInBeats: 4, fadeInCurve: 'linear' },
      { op: 'set_layer_fade', variantId: V('arr:v1'), trackId: T('t_a_kick'), fadeOutCurve: 'sCurve' },
    ]);
    expect(r.doc!.variants[V('arr:v1')].layers[T('t_a_kick')]).toEqual({ fadeInBeats: 4, fadeInCurve: 'linear', fadeOutCurve: 'sCurve' });
    expect(r.inverse).toEqual([
      { op: 'set_layer_fade', variantId: 'arr:v1', trackId: 't_a_kick', fadeOutCurve: null },
      { op: 'set_layer_fade', variantId: 'arr:v1', trackId: 't_a_kick', fadeInBeats: null, fadeInCurve: null },
    ]);
    const back = roundTrip(r.doc!, [{ op: 'set_layer_fade', variantId: V('arr:v1'), trackId: T('t_a_kick'), fadeInCurve: 'equalPower', fadeOutCurve: null }]);
    expect(back.doc!.variants[V('arr:v1')].layers[T('t_a_kick')]).toEqual({ fadeInBeats: 4 });
  });

  it('an unknown shape in an op is invalid; on a stored lane (a newer peer’s) it is kept', () => {
    const bad = applyOps(seeded(), [{ op: 'set_layer_fade', variantId: V('arr:v1'), trackId: T('t_a_kick'), fadeInCurve: 'bezier' as never }], ctx);
    expect(bad.dropped.map((d) => d.reason)).toEqual(['invalid']);
    const raw = JSON.parse(JSON.stringify(seeded()));
    raw.variants['arr:v1'].layers.t_a_kick = { fadeInBeats: 2, fadeInCurve: 'bezier' };
    expect(validateDoc(raw)).toEqual([]);
    const kept = applyOps(raw, [{ op: 'set_layer_gain', variantId: V('arr:v1'), trackId: T('t_a_kick'), gainDb: -3 }], ctx).doc!;
    expect(kept.variants[V('arr:v1')].layers[T('t_a_kick')]!.fadeInCurve).toBe('bezier');
    // …and lowers as equal-power: no shape on the wire (S-381: the cloud refuses an unknown one, so it never leaves the doc).
    expect(lowerLiteral(kept, CATALOG).blocks[0].lanes.find((l) => l.stem_ref === 't_a_kick')!.fade_in_curve).toBeUndefined();
    // Changing its shape undoes exactly (the undo puts the lane back: no op may name 'bezier').
    const changed = applyOps(kept, [{ op: 'set_layer_fade', variantId: V('arr:v1'), trackId: T('t_a_kick'), fadeInCurve: 'linear' }], ctx);
    expect(changed.dropped).toEqual([]);
    expect(applyOps(changed.doc, changed.inverse, ctx).doc!.variants[V('arr:v1')].layers[T('t_a_kick')]!.fadeInCurve).toBe('bezier');
  });

  it('shapes: 0 → 1 (in) and 1 → 0 (out), each its own curve; an unknown name is equal-power', () => {
    const at = (kind: string) => [0, 0.25, 0.5, 1].map((t) => Number(fadeShapeGain(t, 'in', kind).toFixed(4)));
    expect(at('linear')).toEqual([0, 0.25, 0.5, 1]);
    expect(at('exponential')).toEqual([0, 0.0156, 0.125, 1]);
    expect(at('sCurve')).toEqual([0, 0.1464, 0.5, 1]);
    expect(at('equalPower')).toEqual([0, 0.3827, 0.7071, 1]);
    expect(at('bezier')).toEqual(at('equalPower'));
    expect(fadeShapeGain(0.25, 'out', 'exponential')).toBeCloseTo(0.75 ** 3, 12);
    expect(fadeCurve('linear', 8, 16, 'out').map((p) => [p.beat, p.gain]).filter((_, k) => k % 8 === 0)).toEqual([
      [8, 1],
      [12, 0.5],
      [16, 0],
    ]);
  });
});

describe('gain envelopes (set_layer_gain_envelope)', () => {
  it('sorted, clamped to ±24 dB, exact inverses; null clears', () => {
    const r = roundTrip(seeded(), [
      {
        op: 'set_layer_gain_envelope',
        variantId: V('arr:v1'),
        trackId: T('t_a_bass'),
        points: [
          { beat: 8, db: -40 },
          { beat: 0, db: 3 },
        ],
      },
    ]);
    expect(r.doc!.variants[V('arr:v1')].layers[T('t_a_bass')]!.gainEnvelope).toEqual([
      { beat: 0, db: 3 },
      { beat: 8, db: -24 },
    ]);
    expect(r.inverse).toEqual([{ op: 'set_layer_gain_envelope', variantId: 'arr:v1', trackId: 't_a_bass', points: null }]);
    const cleared = roundTrip(r.doc!, [{ op: 'set_layer_gain_envelope', variantId: V('arr:v1'), trackId: T('t_a_bass'), points: [] }]);
    expect(cleared.doc!.variants[V('arr:v1')].layers[T('t_a_bass')]).toBeUndefined();
  });

  it('refuses two points on one beat, a negative beat, too many points, and an unknown track', () => {
    const drop = (points: unknown, trackId = 't_a_bass') =>
      applyOps(seeded(), [{ op: 'set_layer_gain_envelope', variantId: V('arr:v1'), trackId: T(trackId), points } as Op], ctx).dropped[0]?.reason;
    expect(drop([{ beat: 2, db: 0 }, { beat: 2, db: -3 }])).toBe('invalid');
    expect(drop([{ beat: -1, db: 0 }])).toBe('invalid');
    expect(drop([...Array(257).keys()].map((b) => ({ beat: b, db: 0 })))).toBe('invalid');
    expect(drop([{ beat: 0, db: 0 }], 't_nope')).toBe('unknown_track');
  });

  it('dB between points is linear, held beyond the ends', () => {
    const pts = [
      { beat: 4, db: 0 },
      { beat: 12, db: -12 },
    ];
    expect([0, 4, 8, 12, 20].map((b) => gainEnvelopeDb(pts, b))).toEqual([0, 0, -6, -12, -12]);
  });
});

describe('lowering', () => {
  it('emits shapes only with their fade, and gain points clipped to each lane (block beats)', () => {
    const s = waveEdits();
    const [verse, chorus] = lowerLiteral(s.doc, s.lowerCatalog).blocks;
    const lane = (block: typeof verse, ref: string) => block.lanes.find((l) => l.stem_ref === ref)!;
    expect(lane(verse, 't_a_kick').fade_in_curve).toBe('linear');
    expect(lane(verse, 't_a_bass').gain_points).toEqual([
      { beat: 0, db: 0 },
      { beat: 12, db: 0 },
      { beat: 20, db: -12 },
      { beat: 26, db: -3 },
      { beat: 32, db: -3 },
    ]);
    // The guest kick plays chorus bars 1–4 (beats 0–16): its envelope, −6 dB at the downbeat to 0 dB at beat 16, covers them exactly.
    expect(lane(chorus, 't_a_kick')).toMatchObject({ exit_bar: 5, fade_out_curve: 'exponential', gain_points: [{ beat: 0, db: -6 }, { beat: 16, db: 0 }] });
    // A shape without its fade isn't lowered.
    const inert = applyOps(seedDoc(CATALOG, null, { arrangementId: asArrangementId('arr'), projectId: 'p' }), [{ op: 'set_layer_fade', variantId: V('arr:v1'), trackId: T('t_a_kick'), fadeOutCurve: 'linear' }], ctx).doc!;
    expect(lowerLiteral(inert, CATALOG).blocks[0].lanes.find((l) => l.stem_ref === 't_a_kick')).not.toHaveProperty('fade_out_curve');
  });
});

describe('the run envelope on the desktop (J15 frames)', () => {
  it('fade × dB envelope, dB-linear along the ramp (k/16), on the run’s reads', () => {
    const s = waveEdits();
    const geometry = planGeometry(lowerLiteral(s.doc, s.lowerCatalog), s.lowerCatalog, { bpm: 120, sampleRate: 48000 });
    const bass = geometry.layers.find((l) => l.stemRef === 't_a_bass')!.runs.filter((r) => r.kind === 'lane');
    const points = bass.flatMap((r) => r.envelope ?? []);
    const at = (beat: number) => points.find((p) => Math.abs(p.beat - beat) < 1e-9)!;
    expect(at(12).gain).toBe(1); // the ramp's start: 0 dB
    expect(at(16).gain).toBe(Number((10 ** (-6 / 20)).toFixed(6))); // halfway down the ramp: −6 dB (k/16 keeps it dB-linear)
    expect(at(32).gain).toBe(0); // the S-curve fade out's end
    for (const p of points) expect(p.frame).toBe(Math.round(p.beat * 24000)); // J15: frames from beats
  });
});
