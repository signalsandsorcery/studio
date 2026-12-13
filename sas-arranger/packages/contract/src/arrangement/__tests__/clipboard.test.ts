/**
 * Selection + clipboard (S-096, D-048). The contract's rule: a paste plays
 * exactly what was copied — the same bars on/off, the same LOOP PHASE at every
 * bar, the run-edge fades, the gain, the treatments — read back through the
 * literal lowering (the audio geometry) at the new position. One batch per
 * gesture, whatever it crosses.
 */
import { describe, expect, it } from 'vitest';

import { applyOps } from '../apply';
import {
  copyRegion,
  copySections,
  deleteRegionOps,
  layerBars,
  pasteRegionOps,
  pasteSectionOps,
  runRegion,
  type LayerBar,
  type RegionClipboardV1,
} from '../clipboard';
import { planGeometry } from '../geometry';
import { lowerLiteral } from '../lower';
import { orderedInstances } from '../order';
import { seedDoc } from '../seed';
import { asArrangementId, type ArrangementDoc, type InstanceId, type Op, type TrackId, type VariantId } from '../types';
import { CATALOG } from './scenarios';

const T = (s: string) => s as TrackId;
const V = (s: string) => s as VariantId;
const I = (s: string) => s as InstanceId;

/** Seeded instances arr:i1… / arr:v1… in `order`, then `ops` (every op must apply). */
function doc(order: string[], ops: Op[] = []): ArrangementDoc {
  const seeded = seedDoc(CATALOG, order as never, { arrangementId: asArrangementId('arr'), projectId: 'p' });
  return apply(seeded, ops);
}

function apply(d: ArrangementDoc, ops: Op[]): ArrangementDoc {
  const result = applyOps(d, ops, { catalog: CATALOG });
  expect(result.dropped, JSON.stringify(result.dropped)).toEqual([]);
  return result.doc!;
}

const counter = (): (() => string) => {
  let n = 0;
  return () => `t${++n}`;
};

/** What a lane plays over [from, to] (absolute bars). */
const played = (d: ArrangementDoc, trackId: string, from: number, to: number): LayerBar[] =>
  layerBars(d, CATALOG, T(trackId)).slice(from - 1, to);

describe('LayerLane.phaseOffsetBeats (the loop phase a paste needs)', () => {
  it('shifts the anchor: host → from the instance downbeat, run → at each run start; set_layer_phase round-trips it', () => {
    const d = doc(['sc_a', 'sc_b']);
    const host = apply(d, [{ op: 'set_layer_phase', variantId: V('arr:v1'), trackId: T('t_a_kick'), phase: null, offsetBeats: 8 }]);
    expect(host.variants[V('arr:v1')].layers[T('t_a_kick')]).toEqual({ phaseOffsetBeats: 8 });
    expect(played(host, 't_a_kick', 1, 4).map((b) => b.phaseBeats)).toEqual([8, 12, 0, 4]);
    // A guest (run-anchored) starting at the chorus's bar 3, shifted by 4.
    const guest = apply(d, [
      { op: 'set_layer_play', variantId: V('arr:v2'), trackId: T('t_a_kick'), play: { mask: '00111111' } },
      { op: 'set_layer_phase', variantId: V('arr:v2'), trackId: T('t_a_kick'), phase: null, offsetBeats: 4 },
    ]);
    expect(played(guest, 't_a_kick', 7, 10).map((b) => b.phaseBeats)).toEqual([4, 8, 12, 0]);
    // The op without offsetBeats leaves it alone; the inverse restores it exactly.
    const r = applyOps(host, [{ op: 'set_layer_phase', variantId: V('arr:v1'), trackId: T('t_a_kick'), phase: 'run' }]);
    expect(r.doc!.variants[V('arr:v1')].layers[T('t_a_kick')]).toEqual({ phase: 'run', phaseOffsetBeats: 8 });
    const cleared = applyOps(host, [{ op: 'set_layer_phase', variantId: V('arr:v1'), trackId: T('t_a_kick'), phase: null, offsetBeats: null }]);
    expect(cleared.doc!.variants[V('arr:v1')].layers[T('t_a_kick')]).toBeUndefined();
    expect(applyOps(cleared.doc, cleared.inverse).doc).toEqual(host);
    expect(applyOps(d, [{ op: 'set_layer_phase', variantId: V('arr:v1'), trackId: T('t_a_kick'), phase: null, offsetBeats: -1 }]).dropped[0]?.reason).toBe('invalid');
  });
});

describe('regions: copy what plays, paste it exactly', () => {
  // verse (16 bars of a 4-bar loop), chorus (8), verse′ (8) with its kick off.
  const base = (): ArrangementDoc =>
    doc(['sc_a', 'sc_b', 'sc_a'], [
      { op: 'set_variant_length', variantId: V('arr:v1'), lengthBars: 16 },
      { op: 'set_variant_length', variantId: V('arr:v3'), lengthBars: 8 },
      { op: 'set_layer_play', variantId: V('arr:v3'), trackId: T('t_a_kick'), play: 'off' },
    ]);

  it('click the 16-bar kick → its whole run; copy it', () => {
    const d = base();
    expect(runRegion(d, CATALOG, T('t_a_kick'), 7)).toEqual({ trackId: 't_a_kick', fromBar: 1, toBar: 16 });
    expect(runRegion(d, CATALOG, T('t_a_kick'), 30)).toBeNull(); // verse′: off
    const clip = copyRegion(d, CATALOG, { spans: [{ trackId: T('t_a_kick'), fromBar: 1, toBar: 16 }] }) as RegionClipboardV1;
    expect(clip).toMatchObject({ kind: 'region', lengthBars: 16, label: 'kick1 (16 bars)' });
    expect(clip.lanes[0].bars.map((b) => b?.phaseBeats)).toEqual([0, 4, 8, 12, 0, 4, 8, 12, 0, 4, 8, 12, 0, 4, 8, 12]);
  });

  it('a mid-loop copy pastes on the SAME loop bars (the phase offset), and reads back identical', () => {
    const d = base();
    const clip = copyRegion(d, CATALOG, { spans: [{ trackId: T('t_a_kick'), fromBar: 3, toBar: 6 }] })!;
    const paste = pasteRegionOps(d, CATALOG, clip, 25, { newId: counter() }); // verse′ bar 1
    expect(paste.ops).toEqual([
      { op: 'set_layer_play', variantId: 'arr:v3', trackId: 't_a_kick', play: { mask: '11110000' } },
      { op: 'set_layer_phase', variantId: 'arr:v3', trackId: 't_a_kick', phase: null, offsetBeats: 8 },
    ]);
    expect(paste.label).toBe('Paste kick1 (4 bars)');
    const after = apply(d, paste.ops);
    expect(played(after, 't_a_kick', 25, 28)).toEqual(played(d, 't_a_kick', 3, 6));
    expect(paste.selection).toEqual({ spans: [{ trackId: 't_a_kick', fromBar: 25, toBar: 28 }] });
  });

  it("into another scene's instance: a GUEST, across an instance boundary: ONE batch, the audio identical", () => {
    const d = base();
    const clip = copyRegion(d, CATALOG, { spans: [{ trackId: T('t_a_kick'), fromBar: 1, toBar: 12 }] })!;
    // From the chorus's bar 3 (song bar 19) into verse′: 6 bars in the chorus, 6 in verse′.
    const paste = pasteRegionOps(d, CATALOG, clip, 19, { newId: counter() });
    const variants = new Set(paste.ops.map((op) => (op as { variantId: string }).variantId));
    expect(variants).toEqual(new Set(['arr:v2', 'arr:v3']));
    const after = apply(d, paste.ops);
    expect(played(after, 't_a_kick', 19, 30)).toEqual(played(d, 't_a_kick', 1, 12));
    // The chorus plays a's kick as a guest: its stem, its home scene (and so its home bus, D18).
    const lowered = lowerLiteral(after, CATALOG);
    expect(lowered.stems.t_a_kick.sceneId).toBe('sc_a');
    expect(lowered.blocks[1].lanes.find((l) => l.stem_ref === 't_a_kick')).toMatchObject({ enter_bar: 3 });
    // And the undo is exact.
    const r = applyOps(d, paste.ops, { catalog: CATALOG });
    expect(applyOps(r.doc, r.inverse).doc).toEqual(d);
  });

  it('the pasted run reads the same passes as the copied one (planGeometry at the new position)', () => {
    const d = base();
    const clip = copyRegion(d, CATALOG, { spans: [{ trackId: T('t_a_kick'), fromBar: 3, toBar: 8 }] })!;
    const after = apply(d, pasteRegionOps(d, CATALOG, clip, 25, { newId: counter() }).ops);
    const geometry = planGeometry(lowerLiteral(after, CATALOG), CATALOG, { bpm: 120 });
    const runs = geometry.layers.find((l) => l.stemRef === 't_a_kick')!.runs;
    const source = geometry.layers.find((l) => l.stemRef === 't_a_kick')!.runs[0];
    const pasted = runs.find((r) => r.startBeat === 96)!; // song bar 25
    // Bars 3–8 of the copy played loop beat 8 → 16, then a full pass from 0: so does the paste.
    expect(pasted.passes.map((p) => [p.startBeat, p.lengthBeats, p.sourceOffsetBeats])).toEqual([
      [96, 8, 8],
      [104, 16, 0],
    ]);
    expect(pasted.sourceOffsetBeats).toBe(8); // song bar 3 of the copy played loop beat 8
    expect(pasted.lengthBeats).toBe(24);
    expect(source.sourceOffsetBeats).toBe(0);
  });

  it('fades at run edges, the gain and the treatments inside travel with it', () => {
    const d = apply(base(), [
      { op: 'set_variant_length', variantId: V('arr:v1'), lengthBars: 8 },
      { op: 'set_layer_gain', variantId: V('arr:v1'), trackId: T('t_a_kick'), gainDb: -3 },
      { op: 'set_layer_fade', variantId: V('arr:v1'), trackId: T('t_a_kick'), fadeInBeats: 4, fadeOutBeats: 2 },
      { op: 'set_treatment', variantId: V('arr:v1'), trackId: T('t_a_kick'), treatment: { id: 'f', type: 'fill_roll8', bar: 4 } },
    ]);
    const clip = copyRegion(d, CATALOG, { spans: [{ trackId: T('t_a_kick'), fromBar: 1, toBar: 8 }] })!;
    expect(clip.lanes[0].treatments).toEqual([{ bar: 3, type: 'fill_roll8' }]);
    const paste = pasteRegionOps(d, CATALOG, clip, 17, { newId: counter() }); // verse′ (song bars 17–24)
    const after = apply(d, paste.ops);
    // All on is this home layer's default (no play override: the paste cleared the old 'off').
    expect(after.variants[V('arr:v3')].layers[T('t_a_kick')]).toEqual({
      fadeInBeats: 4,
      fadeOutBeats: 2,
      gainDb: -3,
      treatments: [{ id: 't1', type: 'fill_roll8', bar: 4 }],
    });
    expect(played(after, 't_a_kick', 17, 24)).toEqual(played(d, 't_a_kick', 1, 8));
    // A host that can't edit treatments pastes the rest.
    const light = pasteRegionOps(d, CATALOG, clip, 17, { newId: counter(), treatments: false });
    expect(light.ops.some((op) => op.op === 'set_treatment')).toBe(false);
    expect(light.notes).toContain('treatments are not pasted here');
  });

  it("where the lane plays other bars too, those keep its settings; the pasted clip keeps its own gain (S-381)", () => {
    const d = apply(base(), [
      { op: 'set_layer_play', variantId: V('arr:v3'), trackId: T('t_a_kick'), play: { mask: '11000000' } },
      { op: 'set_layer_gain', variantId: V('arr:v1'), trackId: T('t_a_kick'), gainDb: -6 },
    ]);
    const clip = copyRegion(d, CATALOG, { spans: [{ trackId: T('t_a_kick'), fromBar: 1, toBar: 4 }] })!;
    const paste = pasteRegionOps(d, CATALOG, clip, 29, { newId: counter() }); // verse′ bar 5
    // Before S-381 the pasted bars took the lane's 0 dB ("kept its existing gain"); now the clip is its own, at its own −6 dB.
    expect(paste.ops).toEqual([
      { op: 'set_layer_play', variantId: 'arr:v3', trackId: 't_a_kick', play: { mask: '11001111' } },
      { op: 'set_clip_gain', variantId: 'arr:v3', trackId: 't_a_kick', bar: 5, atBeats: 0, gainDb: -6 },
    ]);
    expect(paste.notes).toEqual([]);
  });

  it('past the end: clipped, with a notice; into a linked variant: the label says what else changes', () => {
    const linked = apply(base(), [
      { op: 'duplicate_instance', sourceInstanceId: I('arr:i3'), newInstanceId: I('copy'), orderKey: 'a3', linked: true },
    ]);
    const clip = copyRegion(linked, CATALOG, { spans: [{ trackId: T('t_a_kick'), fromBar: 1, toBar: 16 }] })!;
    const paste = pasteRegionOps(linked, CATALOG, clip, 37, { newId: counter() }); // the linked copy's bar 5 → 4 bars left
    expect(paste.selection.spans).toEqual([{ trackId: 't_a_kick', fromBar: 37, toBar: 40 }]);
    expect(paste.notes).toEqual(['clipped at the end of the arrangement', 'also changes 1 linked copy']);
    expect(paste.label).toBe('Paste kick1 (16 bars) — also changes 1 linked copy');
  });

  it('several lanes keep their relative layout and bar offsets', () => {
    const d = base();
    const clip = copyRegion(d, CATALOG, {
      spans: [
        { trackId: T('t_a_kick'), fromBar: 1, toBar: 4 },
        { trackId: T('t_a_bass'), fromBar: 3, toBar: 6 },
      ],
    }) as RegionClipboardV1;
    expect(clip).toMatchObject({ lengthBars: 6, label: '2 lanes (6 bars)' });
    expect(clip.lanes.map((l) => [l.trackId, l.offsetBars])).toEqual([
      ['t_a_kick', 0],
      ['t_a_bass', 2],
    ]);
    const after = apply(d, pasteRegionOps(d, CATALOG, clip, 25, { newId: counter() }).ops);
    expect(played(after, 't_a_kick', 25, 28)).toEqual(played(d, 't_a_kick', 1, 4));
    expect(played(after, 't_a_bass', 27, 30)).toEqual(played(d, 't_a_bass', 3, 6));
  });

  it('delete a region: its bars off, one batch across instances; a lane left silent loses its fades; treatments inside go', () => {
    const d = apply(base(), [
      { op: 'set_layer_fade', variantId: V('arr:v3'), trackId: T('t_a_bass'), fadeInBeats: 2 },
      { op: 'set_treatment', variantId: V('arr:v1'), trackId: T('t_a_kick'), treatment: { id: 'x', type: 'stutter', bar: 16 } },
    ]);
    const del = deleteRegionOps(d, CATALOG, {
      spans: [
        { trackId: T('t_a_kick'), fromBar: 13, toBar: 16 },
        { trackId: T('t_a_bass'), fromBar: 25, toBar: 32 },
      ],
    });
    expect(del.ops).toEqual([
      { op: 'set_layer_play', variantId: 'arr:v1', trackId: 't_a_kick', play: { mask: '1111111111110000' } },
      { op: 'clear_treatment', variantId: 'arr:v1', trackId: 't_a_kick', treatmentId: 'x' },
      { op: 'set_layer_play', variantId: 'arr:v3', trackId: 't_a_bass', play: 'off' },
      { op: 'set_layer_fade', variantId: 'arr:v3', trackId: 't_a_bass', fadeInBeats: null, fadeOutBeats: null },
    ]);
    expect(del.label).toBe('Delete 2 lanes (20 bars)');
    const after = apply(d, del.ops);
    expect(played(after, 't_a_kick', 13, 16).every((b) => !b.on)).toBe(true);
    // Delete then paste back = the original.
    const clip = copyRegion(d, CATALOG, { spans: [{ trackId: T('t_a_kick'), fromBar: 13, toBar: 16 }] })!;
    const restored = apply(after, pasteRegionOps(after, CATALOG, clip, 13, { newId: () => 'x' }).ops);
    expect(played(restored, 't_a_kick', 1, 16)).toEqual(played(d, 't_a_kick', 1, 16));
  });
});

describe('sections: copy, paste (copies or linked), cut', () => {
  const ids = () => {
    let i = 0;
    let v = 0;
    return { instance: () => `p:i${++i}` as InstanceId, variant: () => `p:v${++v}` as VariantId };
  };

  it('pastes independent copies after a point, with the copied content, label and colour', () => {
    const d = doc(['sc_a', 'sc_b'], [
      { op: 'set_layer_play', variantId: V('arr:v2'), trackId: T('t_b_lead'), play: 'off' },
      { op: 'set_instance_label', instanceId: I('arr:i2'), label: 'Drop' },
    ]);
    const clip = copySections(d, CATALOG, [I('arr:i2')])!;
    expect(clip).toMatchObject({ kind: 'sections', label: 'Drop', items: [{ sourceVariantId: 'arr:v2', label: 'Drop' }] });
    const paste = pasteSectionOps(d, clip, 2, {}, ids());
    expect(paste).toMatchObject({ instanceIds: ['p:i1'], label: 'Paste Drop', notes: [] });
    const after = apply(d, paste.ops);
    const copy = after.instances[I('p:i1')];
    expect(copy.label).toBe('Drop');
    expect(after.variants[copy.variantId].layers).toEqual(d.variants[V('arr:v2')].layers);
    expect(orderedInstances(after).map((i) => i.id)).toEqual(['arr:i1', 'arr:i2', 'p:i1']);
  });

  it('⌥⌘V pastes LINKED; after a cut the originals are gone, so they paste as copies (with a note)', () => {
    const d = doc(['sc_a', 'sc_b']);
    const clip = copySections(d, CATALOG, [I('arr:i1'), I('arr:i2')])!;
    expect(clip.label).toBe('2 sections');
    const linked = pasteSectionOps(d, clip, 0, { linked: true }, ids());
    expect(linked.ops.map((op) => (op as { variantId?: string }).variantId)).toEqual(['arr:v1', 'arr:v2']);
    const cut = apply(d, [
      { op: 'delete_instance', instanceId: I('arr:i1') },
      { op: 'delete_instance', instanceId: I('arr:i2') },
    ]);
    const after = pasteSectionOps(cut, clip, 0, { linked: true }, ids());
    expect(after.notes).toEqual(["2 pasted as copies: the originals are gone, so they can't be linked"]);
    const restored = apply(cut, after.ops);
    expect(orderedInstances(restored).map((i) => restored.variants[i.variantId].sceneId)).toEqual(['sc_a', 'sc_b']);
  });
});

describe('pasting INSIDE a section where the layer already plays (S-098: phase segments)', () => {
  // An 8-bar verse of a 4-bar loop: the kick plays loop beats 0 4 8 12 0 4 8 12.
  const verse = (): ArrangementDoc => doc(['sc_a', 'sc_b'], [{ op: 'set_variant_length', variantId: V('arr:v1'), lengthBars: 8 }]);
  const phases = (d: ArrangementDoc, trackId: string, from: number, to: number) => played(d, trackId, from, to).map((b) => (b.on ? b.phaseBeats : null));

  it('copy bars 1–2, paste over bars 7–8: bars 7–8 now play loop bars 1–2 (one segment, one op)', () => {
    const d = verse();
    const clip = copyRegion(d, CATALOG, { spans: [{ trackId: T('t_a_kick'), fromBar: 1, toBar: 2 }] })!;
    const paste = pasteRegionOps(d, CATALOG, clip, 7, { newId: counter() });
    expect(paste.ops).toEqual([
      { op: 'set_layer_phase', variantId: 'arr:v1', trackId: 't_a_kick', phase: null, offsetBeats: null, segments: [{ fromBar: 7, offsetBeats: 0 }] },
      // S-117: the pasted bars are their own clip (they abut bar 6) — no audio effect.
      { op: 'set_layer_splits', variantId: 'arr:v1', trackId: 't_a_kick', splits: [7] },
    ]);
    const after = apply(d, paste.ops);
    expect(phases(after, 't_a_kick', 1, 8)).toEqual([0, 4, 8, 12, 0, 4, 0, 4]);
    // The lowering splits the run at the jump: two lanes of the kick, the second from loop beat 0.
    const lanes = lowerLiteral(after, CATALOG).blocks[0].lanes.filter((l) => l.stem_ref === 't_a_kick');
    expect(lanes.map((l) => [l.enter_bar, l.exit_bar ?? null, l.source_offset_beats])).toEqual([
      [1, 7, 0],
      [7, null, 0],
    ]);
    expect(lowerLiteral(after, CATALOG).phaseJumps).toEqual([{ trackId: 't_a_kick', instanceId: 'arr:i1', beat: 24, fromOffsetBeats: 8 }]);
    // Undo is exact.
    const r = applyOps(d, paste.ops, { catalog: CATALOG });
    expect(applyOps(r.doc, r.inverse).doc).toEqual(d);
  });

  it('a paste in the middle leaves the bars after it playing what they played', () => {
    const d = verse();
    const clip = copyRegion(d, CATALOG, { spans: [{ trackId: T('t_a_kick'), fromBar: 1, toBar: 2 }] })!;
    const after = apply(d, pasteRegionOps(d, CATALOG, clip, 3, { newId: counter() }).ops);
    expect(phases(after, 't_a_kick', 1, 8)).toEqual([0, 4, 0, 4, 0, 4, 8, 12]);
    expect(after.variants[V('arr:v1')].layers[T('t_a_kick')]!.phaseSegments).toEqual([
      { fromBar: 3, offsetBeats: 0 },
      { fromBar: 5, offsetBeats: 0 },
    ]);
  });

  it('pasting what already plays there changes no audio — the bars just become their own clip (S-117)', () => {
    const d = verse();
    const clip = copyRegion(d, CATALOG, { spans: [{ trackId: T('t_a_kick'), fromBar: 1, toBar: 2 }] })!;
    const paste = pasteRegionOps(d, CATALOG, clip, 5, { newId: counter() }); // bars 5–6 already play loop beats 0, 4
    expect([paste.ops, paste.notes]).toEqual([[{ op: 'set_layer_splits', variantId: 'arr:v1', trackId: 't_a_kick', splits: [5, 7] }], []]);
    // Pasted again onto the same clip: nothing at all changes, and it says so.
    const again = apply(d, paste.ops);
    const twice = pasteRegionOps(again, CATALOG, clip, 5, { newId: counter() });
    expect([twice.ops, twice.notes]).toEqual([[], ['already plays exactly that']]);
  });

  it('a segment that continues the run does not split it', () => {
    const d = apply(verse(), [
      { op: 'set_layer_phase', variantId: V('arr:v1'), trackId: T('t_a_kick'), phase: null, segments: [{ fromBar: 5, offsetBeats: 0 }] },
    ]);
    const lowered = lowerLiteral(d, CATALOG);
    expect(lowered.blocks[0].lanes.filter((l) => l.stem_ref === 't_a_kick')).toEqual(lowerLiteral(verse(), CATALOG).blocks[0].lanes.filter((l) => l.stem_ref === 't_a_kick'));
    expect(lowered.phaseJumps).toEqual([]);
  });

  it('a guest: pasted bars play their copied loop bars, the rest of its run keeps going', () => {
    const d = apply(verse(), [{ op: 'set_layer_play', variantId: V('arr:v2'), trackId: T('t_a_kick'), play: { mask: '00111111' } }]);
    const before = phases(d, 't_a_kick', 11, 16);
    const clip = copyRegion(d, CATALOG, { spans: [{ trackId: T('t_a_kick'), fromBar: 2, toBar: 3 }] })!;
    const after = apply(d, pasteRegionOps(d, CATALOG, clip, 13, { newId: counter() }).ops); // the chorus's bars 5–6
    expect(phases(after, 't_a_kick', 13, 14)).toEqual([4, 8]);
    expect(phases(after, 't_a_kick', 11, 12)).toEqual(before.slice(0, 2));
    expect(phases(after, 't_a_kick', 15, 16)).toEqual(before.slice(4, 6));
    expect(lowerLiteral(after, CATALOG).stems.t_a_kick.sceneId).toBe('sc_a'); // still a's kick (its home bus)
  });

  it("under exact edges the split EXITS (its exit render) and the new phase ENTERS (its entry render); J14 cuts", () => {
    const d = verse();
    const clip = copyRegion(d, CATALOG, { spans: [{ trackId: T('t_a_kick'), fromBar: 2, toBar: 3 }] })!;
    const after = apply(d, pasteRegionOps(d, CATALOG, clip, 7, { newId: counter() }).ops); // bars 7–8 play loop beats 4, 8
    const lowered = lowerLiteral(after, CATALOG);
    const exact = planGeometry(lowered, CATALOG, { bpm: 120, sampleRate: 48000 }, { edges: 'exact' });
    const runs = exact.layers.find((l) => l.stemRef === 't_a_kick')!.runs.filter((r) => r.blockIndex === 0);
    expect(runs.map((r) => [r.startBeat, r.lengthBeats, r.entry, r.entryLoopBeat ?? null, r.exit, r.exitLoopBeat ?? null])).toEqual([
      [0, 24, 'cold', null, 'exitTail', 8],
      [24, 8, 'entry', 4, 'exitTail', 12], // loop beats 4, 8 then stop mid-pass…
    ]);
    expect(runs[1].spanKey).toBeDefined(); // …inside one pass from silence: one span render
    const j14 = planGeometry(lowered, CATALOG, { bpm: 120 }).layers.find((l) => l.stemRef === 't_a_kick')!.runs.filter((r) => r.blockIndex === 0);
    expect(j14.map((r) => [r.entry, r.exit])).toEqual([
      ['cold', 'cut'],
      ['cold', 'cut'],
    ]);
  });

  it('delete keeps what still plays on its phase (a segment moves or goes); linked copies still hint', () => {
    const d = verse();
    const clip = copyRegion(d, CATALOG, { spans: [{ trackId: T('t_a_kick'), fromBar: 1, toBar: 2 }] })!;
    const pasted = apply(d, pasteRegionOps(d, CATALOG, clip, 3, { newId: counter() }).ops); // segments at 3 and 5
    const del = deleteRegionOps(pasted, CATALOG, { spans: [{ trackId: T('t_a_kick'), fromBar: 3, toBar: 4 }] });
    const after = apply(pasted, del.ops);
    expect(phases(after, 't_a_kick', 1, 8)).toEqual([0, 4, null, null, 0, 4, 8, 12]);
    expect(after.variants[V('arr:v1')].layers[T('t_a_kick')]!.phaseSegments).toBeUndefined(); // bar 5 is on its natural phase again
    const linked = apply(pasted, [{ op: 'duplicate_instance', sourceInstanceId: I('arr:i1'), newInstanceId: I('copy'), orderKey: 'a3', linked: true }]);
    expect(pasteRegionOps(linked, CATALOG, clip, 7, { newId: counter() }).label).toBe('Paste kick1 (2 bars) — also changes 1 linked copy');
  });
});
