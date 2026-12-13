/**
 * Placed treatments in the editor (Phase 6, S-063a): the pure gestures (every
 * batch applies cleanly through the contract), the view model, and the
 * timeline end to end — palette drags onto lanes and instance headers,
 * select / move / delete, the inspector, and loop-this-instance. The
 * palette's treatment row is hidden unless a host passes
 * `showTreatmentPalette` (S-302, D-116); placed treatments work without it.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import {
  applyOps,
  asArrangementId,
  seedDoc,
  type ArrangementDoc,
  type Op,
  type SceneCatalog,
  type TreatmentType,
} from '@signalsandsorcery/arranger-contract';

import { ArrangerTimeline, type ArrangerTimelineProps } from '../editor/ArrangerTimeline';
import {
  counterIds,
  deleteTreatmentOps,
  moveTreatmentOps,
  placeAssetOps,
  placeTreatmentOps,
  treatmentParamsOps,
} from '../editor/gestures';
import { buildRowLayout, buildTimelineModel, cellCenter, treatmentAt } from '../editor/model';
import { I, readFixture, T, V } from './fixtures';

/** The literal catalog plus a crash (verse) and two mix-assets stems (chorus): impact1 (hit), riser1 (riser). */
const FX = readFixture<SceneCatalog>('literal/catalog-fx.json');

/** verse (4 bars, arr:i1/v1) · chorus (8, arr:i2/v2) · bridge (4 × 3/4, arr:i3/v3), then `ops`. */
function doc(ops: Op[] = []): ArrangementDoc {
  const seed = seedDoc(FX, null, { arrangementId: asArrangementId('arr'), projectId: 'p' });
  return apply(seed, ops);
}

function apply(d: ArrangementDoc, ops: Op[]): ArrangementDoc {
  const result = applyOps(d, ops, { catalog: FX });
  expect(result.dropped, JSON.stringify(result.dropped)).toEqual([]);
  return result.doc!;
}

const put = (variant: string, track: string, id: string, type: TreatmentType, bar: number, params?: Record<string, number | string>): Op => ({
  op: 'set_treatment',
  variantId: V(variant),
  trackId: T(track),
  treatment: params ? { id, type, bar, params } : { id, type, bar },
});

describe('treatment gestures → op batches', () => {
  it('drops a treatment on a lane cell; a replacing one takes the place of what it overlaps', () => {
    const ids = counterIds('x');
    const base = doc([put('arr:v1', 't_a_kick', 's', 'hp_sweep', 2, { bars: 3 }), put('arr:v1', 't_a_kick', 'c', 'crash_wash', 3)]);
    const fill = placeTreatmentOps(base, FX, { instanceId: I('arr:i1'), trackId: T('t_a_kick'), bar: 3 }, 'fill_roll8', ids);
    expect(fill).toEqual([
      { op: 'clear_treatment', variantId: 'arr:v1', trackId: 't_a_kick', treatmentId: 's' },
      { op: 'set_treatment', variantId: 'arr:v1', trackId: 't_a_kick', treatment: { id: 'x:t1', type: 'fill_roll8', bar: 3 } },
    ]);
    // The crash (it adds) stays.
    expect(apply(base, fill).variants[V('arr:v1')].layers[T('t_a_kick')]!.treatments!.map((t) => t.id)).toEqual(['c', 'x:t1']);
    // Adding treatments never clear anything; nothing past the end or on an unknown track.
    expect(placeTreatmentOps(base, FX, { instanceId: I('arr:i1'), trackId: T('t_a_kick'), bar: 2 }, 'impact_hit', ids)).toHaveLength(1);
    expect(placeTreatmentOps(base, FX, { instanceId: I('arr:i1'), trackId: T('t_a_kick'), bar: 5 }, 'gap', ids)).toEqual([]);
    expect(placeTreatmentOps(base, FX, { instanceId: I('arr:i1'), trackId: T('t_gone'), bar: 1 }, 'gap', ids)).toEqual([]);
  });

  it("an asset dropped on an instance lands on the ASSET track's lane: a hit on bar 1, a riser on the last bar", () => {
    const ids = counterIds('x');
    const base = doc();
    expect(placeAssetOps(base, FX, I('arr:i1'), T('t_b_riser'), ids)).toEqual([
      { op: 'set_treatment', variantId: 'arr:v1', trackId: 't_b_riser', treatment: { id: 'x:t1', type: 'asset_riser', bar: 4 } },
    ]);
    expect(placeAssetOps(base, FX, I('arr:i2'), T('t_b_impact'), ids)).toEqual([
      { op: 'set_treatment', variantId: 'arr:v2', trackId: 't_b_impact', treatment: { id: 'x:t2', type: 'asset_hit', bar: 1 } },
    ]);
    expect(placeAssetOps(base, FX, I('arr:i1'), T('t_a_kick'), ids)).toEqual([]); // not an asset
    apply(base, [...placeAssetOps(base, FX, I('arr:i1'), T('t_b_riser'), ids), ...placeAssetOps(base, FX, I('arr:i2'), T('t_b_impact'), ids)]);
  });

  it('moves a treatment within its variant (same id) or to another instance (clear + set), keeping ids unique', () => {
    const ids = counterIds('x');
    const base = doc([put('arr:v1', 't_a_kick', 'f', 'fill_roll8', 4), put('arr:v1', 't_a_kick', 'g', 'gap', 2), put('arr:v3', 't_a_kick', 'f', 'stutter', 1)]);
    const ref = { instanceId: I('arr:i1'), trackId: T('t_a_kick'), treatmentId: 'f' };
    const within = moveTreatmentOps(base, ref, { instanceId: I('arr:i1'), bar: 2 }, ids);
    expect(within).toEqual([
      { op: 'clear_treatment', variantId: 'arr:v1', trackId: 't_a_kick', treatmentId: 'g' },
      { op: 'set_treatment', variantId: 'arr:v1', trackId: 't_a_kick', treatment: { id: 'f', type: 'fill_roll8', bar: 2 } },
    ]);
    apply(base, within);
    const across = moveTreatmentOps(base, ref, { instanceId: I('arr:i3'), bar: 3 }, ids);
    expect(across).toEqual([
      { op: 'clear_treatment', variantId: 'arr:v1', trackId: 't_a_kick', treatmentId: 'f' },
      { op: 'set_treatment', variantId: 'arr:v3', trackId: 't_a_kick', treatment: { id: 'x:t1', type: 'fill_roll8', bar: 3 } },
    ]);
    apply(base, across);
    expect(moveTreatmentOps(base, ref, { instanceId: I('arr:i1'), bar: 4 }, ids)).toEqual([]);
    expect(deleteTreatmentOps(base, ref)).toEqual([{ op: 'clear_treatment', variantId: 'arr:v1', trackId: 't_a_kick', treatmentId: 'f' }]);
  });

  it('edits params clamped to the type (whole where whole), null back to the default, and a longer sweep clears what it now covers', () => {
    const base = doc([put('arr:v2', 't_b_lead', 's', 'stutter', 2, { repeats: 8 }), put('arr:v2', 't_b_chords', 'w', 'lp_sweep', 1), put('arr:v2', 't_b_chords', 'r', 'reverse_bar', 3)]);
    const stutter = { instanceId: I('arr:i2'), trackId: T('t_b_lead'), treatmentId: 's' };
    expect(treatmentParamsOps(base, stutter, { repeats: 40 })).toEqual([
      { op: 'set_treatment', variantId: 'arr:v2', trackId: 't_b_lead', treatment: { id: 's', type: 'stutter', bar: 2, params: { repeats: 16 } } },
    ]);
    expect((treatmentParamsOps(base, stutter, { repeats: 3.6 })[0] as { treatment: { params: unknown } }).treatment.params).toEqual({ repeats: 4 });
    expect((treatmentParamsOps(base, stutter, { repeats: null })[0] as { treatment: { params?: unknown } }).treatment.params).toBeUndefined();
    expect(treatmentParamsOps(base, stutter, { repeats: 8 })).toEqual([]);
    const sweep = treatmentParamsOps(base, { instanceId: I('arr:i2'), trackId: T('t_b_chords'), treatmentId: 'w' }, { bars: 4, curve: 'linear' });
    expect(sweep).toEqual([
      { op: 'clear_treatment', variantId: 'arr:v2', trackId: 't_b_chords', treatmentId: 'r' },
      { op: 'set_treatment', variantId: 'arr:v2', trackId: 't_b_chords', treatment: { id: 'w', type: 'lp_sweep', bar: 1, params: { bars: 4, curve: 'linear' } } },
    ]);
    apply(base, sweep);
  });
});

describe('the view model', () => {
  it('spans: a sweep over its bars (to the instance end), a riser ramping into its bar, not what a resize left past the end', () => {
    const d = doc([
      put('arr:v1', 't_a_pad', 's', 'hp_sweep', 3, { bars: 4 }),
      put('arr:v1', 't_b_riser', 'r', 'asset_riser', 4, { beats: 6 }),
      put('arr:v3', 't_c_perc', 'x', 'fill_roll8', 4),
      { op: 'set_variant_length', variantId: V('arr:v3'), lengthBars: 3 },
      { op: 'duplicate_instance', sourceInstanceId: I('arr:i1'), newInstanceId: I('copy'), orderKey: 'a3', linked: true },
    ]);
    const model = buildTimelineModel(d, FX);
    expect(model.treatments.get(T('t_a_pad'))!.map((t) => [t.instanceId, t.startBeat, t.endBeat, t.mode])).toEqual([
      ['arr:i1', 8, 16, 'replace'], // bars 3–6 of a 4-bar verse: clamped to its end
      ['copy', 65, 73, 'replace'], // the linked copy (from beat 16 + 32 + 9 = 57) plays it too
    ]);
    expect(model.treatments.get(T('t_b_riser'))!.map((t) => [t.startBeat, t.endBeat, t.mode])).toEqual([
      [10, 16, 'add'],
      [67, 73, 'add'],
    ]);
    expect(model.treatments.get(T('t_c_perc'))).toBeUndefined();
    expect(treatmentAt(model, T('t_a_pad'), 12)?.treatment.id).toBe('s');
    expect(treatmentAt(model, T('t_a_pad'), 7)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The timeline end to end
// ---------------------------------------------------------------------------

const ZOOM = 12;

function setup(d: ArrangementDoc, extra: Partial<ArrangerTimelineProps> = {}) {
  const onOps = vi.fn<(ops: Op[], label: string) => void>();
  let n = 0;
  const utils = render(
    <ArrangerTimeline doc={d} catalog={FX} onOps={onOps} newId={() => `u${++n}`} zoom={ZOOM} capabilities={{ treatments: true }} {...extra} />
  );
  const lanes = utils.container.querySelector('[data-sas-part="lanes"]') as HTMLElement;
  const header = utils.container.querySelector('[data-sas-part="header"]') as HTMLElement;
  const root = utils.container.querySelector('[data-sas-part="arranger"]') as HTMLElement;
  const model = buildTimelineModel(d, FX);
  const layout = buildRowLayout(model, new Set(), { rowHeight: 22, groupHeight: 20 });
  const cell = (trackId: string, instanceIndex: number, bar: number) => cellCenter(model, layout, ZOOM, T(trackId), { instanceIndex, bar });
  const chip = (type: string) => utils.container.querySelector(`[data-treatment-type="${type}"]`) as HTMLElement;
  return { ...utils, onOps, lanes, header, root, cell, chip };
}

const at = (p: { x: number; y: number }, extra: Record<string, unknown> = {}) => ({ clientX: p.x, clientY: p.y, button: 0, ...extra });

/** Press on `from`, move over `target` at `to`, release there (window listeners pick it up). */
function drag(from: HTMLElement, fromAt: { x: number; y: number }, target: HTMLElement, to: { x: number; y: number }): void {
  fireEvent.pointerDown(from, at(fromAt));
  fireEvent.pointerMove(target, at({ x: to.x + 1, y: to.y }));
  fireEvent.pointerMove(target, at(to));
  fireEvent.pointerUp(target, at(to));
}

describe('ArrangerTimeline — treatments', () => {
  it('offers the palette only when the host opts in, with the mix-assets stems as asset chips', () => {
    const plain = render(<ArrangerTimeline doc={doc()} catalog={FX} onOps={() => undefined} showTreatmentPalette />);
    expect(plain.container.querySelector('[data-sas-part="treatment-palette"]')).toBeNull();
    plain.unmount();
    const { container } = setup(doc(), { showTreatmentPalette: true });
    expect(container.querySelectorAll('[data-sas-part="palette-treatment"]')).toHaveLength(12);
    expect([...container.querySelectorAll('[data-sas-part="palette-asset"]')].map((b) => b.textContent)).toEqual(['✦ impact1', '↗ riser1']);
  });

  it('S-302 (D-116): by default the treatment row is hidden — no treatment or asset chip, desktop or the phone’s sheet; the scene chips stay', () => {
    // The capability the desktop and the web pass: placed treatments stay editable, the row goes.
    for (const extra of [{}, { touchLayout: true, paletteOpen: true }] as Array<Partial<ArrangerTimelineProps>>) {
      const { container, unmount } = setup(doc(), extra);
      expect(container.querySelector('[data-sas-part="treatment-palette"]')).toBeNull();
      expect(container.querySelectorAll('[data-sas-part="palette-treatment"], [data-sas-part="palette-asset"]')).toHaveLength(0);
      expect([...container.querySelectorAll<HTMLElement>('[data-sas-part="palette-scene"]')].map((b) => b.dataset.sceneId)).toEqual(FX.scenes.map((s) => s.id));
      unmount();
    }
  });

  it('drag a treatment onto a lane cell → one set_treatment on that bar of that variant', () => {
    const { onOps, chip, lanes, cell } = setup(doc(), { showTreatmentPalette: true });
    drag(chip('fill_roll8'), { x: 0, y: 0 }, lanes, cell('t_a_kick', 0, 4));
    expect(onOps).toHaveBeenCalledWith(
      [{ op: 'set_treatment', variantId: 'arr:v1', trackId: 't_a_kick', treatment: { id: 'u1', type: 'fill_roll8', bar: 4 } }],
      'Roll ⅛ in verse bar 4'
    );
  });

  it('drag a riser onto an instance header → on the asset lane, resolving at that instance’s end', () => {
    const { onOps, container, header } = setup(doc(), { showTreatmentPalette: true });
    const riser = container.querySelector('[data-sas-part="palette-asset"][data-track-id="t_b_riser"]') as HTMLElement;
    const instance = container.querySelector('[data-instance-id="arr:i1"]') as HTMLElement;
    drag(riser, { x: 0, y: 0 }, instance, { x: 30, y: 5 });
    expect(header.contains(instance)).toBe(true);
    expect(onOps).toHaveBeenCalledWith(
      [{ op: 'set_treatment', variantId: 'arr:v1', trackId: 't_b_riser', treatment: { id: 'u1', type: 'asset_riser', bar: 4 } }],
      'Place riser1 in verse'
    );
  });

  it('click a placed treatment → its inspector; edit a param; Delete removes it', () => {
    const d = doc([put('arr:v2', 't_b_lead', 's', 'stutter', 2, { repeats: 8 })]);
    const { onOps, lanes, cell, root } = setup(d);
    const p = cell('t_b_lead', 1, 2);
    fireEvent.pointerDown(lanes, at(p));
    fireEvent.pointerUp(lanes, at(p));
    expect(screen.getByRole('dialog', { name: 'Stutter · lead1' })).toBeTruthy();
    const repeats = screen.getByLabelText('Repeats') as HTMLInputElement;
    fireEvent.change(repeats, { target: { value: '4' } });
    fireEvent.blur(repeats);
    expect(onOps).toHaveBeenLastCalledWith(
      [{ op: 'set_treatment', variantId: 'arr:v2', trackId: 't_b_lead', treatment: { id: 's', type: 'stutter', bar: 2, params: { repeats: 4 } } }],
      'Stutter: repeats'
    );
    fireEvent.keyDown(root, { key: 'Delete' });
    expect(onOps).toHaveBeenLastCalledWith([{ op: 'clear_treatment', variantId: 'arr:v2', trackId: 't_b_lead', treatmentId: 's' }], 'Delete Stutter');
  });

  it('drag a placed treatment along its lane → it moves (same id), not a paint', () => {
    const d = doc([put('arr:v1', 't_a_kick', 'f', 'fill_roll8', 4)]);
    const { onOps, lanes, cell } = setup(d);
    drag(lanes, cell('t_a_kick', 0, 4), lanes, cell('t_a_kick', 0, 2));
    expect(onOps).toHaveBeenCalledTimes(1);
    expect(onOps).toHaveBeenCalledWith(
      [{ op: 'set_treatment', variantId: 'arr:v1', trackId: 't_a_kick', treatment: { id: 'f', type: 'fill_roll8', bar: 2 } }],
      'Move Roll ⅛ to verse bar 2'
    );
  });

  it('without the capability: treatments are drawn and can be inspected, but not edited', () => {
    const d = doc([put('arr:v1', 't_a_kick', 'f', 'stutter', 4)]);
    const { onOps, lanes, cell, root } = setup(d, { capabilities: {} });
    const p = cell('t_a_kick', 0, 4);
    fireEvent.pointerDown(lanes, at(p));
    fireEvent.pointerUp(lanes, at(p));
    expect((screen.getByLabelText('Repeats') as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
    fireEvent.keyDown(root, { key: 'Delete' });
    drag(lanes, p, lanes, cell('t_a_kick', 0, 2));
    expect(onOps).not.toHaveBeenCalled();
  });

  it('loop this instance: L with one instance selected, and the looped one shows pressed', () => {
    const onLoopInstance = vi.fn();
    const { container, root, rerender } = setup(doc(), { onLoopInstance, selection: [I('arr:i2')] });
    fireEvent.keyDown(root, { key: 'l' });
    expect(onLoopInstance).toHaveBeenCalledWith('arr:i2');
    rerender(<ArrangerTimeline doc={doc()} catalog={FX} zoom={ZOOM} onLoopInstance={onLoopInstance} loopInstanceId={I('arr:i2')} />);
    const pressed = [...container.querySelectorAll('[data-sas-part="loop-instance"]')].map((b) => b.getAttribute('aria-pressed'));
    expect(pressed).toEqual(['false', 'true', 'false']);
  });
});
