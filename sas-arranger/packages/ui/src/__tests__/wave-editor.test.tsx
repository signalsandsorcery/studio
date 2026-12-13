/**
 * The wave edit view (S-102, D-050): a drawer under the timeline for one lane
 * run — gain points (click adds, drag moves, Delete removes; 1/16-beat snap),
 * the fades' handles and shapes, Reset — every gesture ONE op with a clear
 * label, applied by the host (undo is its op log). jsdom has no layout: the
 * drawer is 800 px wide, so its canvas maps beats and dB exactly.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';

import { applyOps, type ArrangementDoc, type Op } from '@signalsandsorcery/arranger-contract';

import { ArrangerTimeline, type ArrangerTimelineProps } from '../editor/ArrangerTimeline';
import { buildRowLayout, buildTimelineModel, cellCenter } from '../editor/model';
import { dbToY } from '../editor/waveform';
import { applyAll, CATALOG, seeded, T, V } from './fixtures';

const ZOOM = 12;
// The drawer's canvas: 800 px wide, 14 px side pads, dB box from y 10, 130 high.
const PAD_X = 14;
const beatX = (beat: number, runBeats: number) => PAD_X + (beat * (800 - 2 * PAD_X)) / runBeats;
const dbY = (db: number) => dbToY(db, 10, 130);

function setup(initial: ArrangementDoc, extra: Partial<ArrangerTimelineProps> = {}) {
  const edits: Array<{ ops: Op[]; label: string }> = [];
  const current = { doc: initial };
  function Host(): JSX.Element {
    const [doc, setDoc] = useState(initial);
    return (
      <ArrangerTimeline
        doc={doc}
        catalog={CATALOG}
        zoom={ZOOM}
        newId={() => 'u'}
        onOps={(ops, label) => {
          const result = applyOps(doc, ops, { catalog: CATALOG });
          expect(result.dropped, JSON.stringify(result.dropped)).toEqual([]);
          edits.push({ ops, label });
          current.doc = result.doc!;
          setDoc(result.doc!);
        }}
        {...extra}
      />
    );
  }
  const utils = render(<Host />);
  const lanes = utils.container.querySelector('[data-sas-part="lanes"]') as HTMLElement;
  const model = buildTimelineModel(initial, CATALOG);
  const layout = buildRowLayout(model, new Set(), { rowHeight: 22, groupHeight: 20 });
  const cell = (trackId: string, instanceIndex: number, bar: number) => cellCenter(model, layout, ZOOM, T(trackId), { instanceIndex, bar });
  const canvas = () => utils.container.querySelector('[data-sas-part="wave-canvas"]') as HTMLCanvasElement;
  const click = (x: number, y: number, extraEvent: Record<string, unknown> = {}) => {
    fireEvent.pointerDown(canvas(), { clientX: x, clientY: y, button: 0, pointerId: 1, ...extraEvent });
    fireEvent.pointerUp(canvas(), { clientX: x, clientY: y, button: 0, pointerId: 1, ...extraEvent });
  };
  const drag = (a: [number, number], b: [number, number], extraEvent: Record<string, unknown> = {}) => {
    fireEvent.pointerDown(canvas(), { clientX: a[0], clientY: a[1], button: 0, pointerId: 1 });
    fireEvent.pointerMove(canvas(), { clientX: b[0], clientY: b[1], pointerId: 1, ...extraEvent });
    fireEvent.pointerUp(canvas(), { clientX: b[0], clientY: b[1], button: 0, pointerId: 1, ...extraEvent });
  };
  return { ...utils, edits, current, lanes, cell, canvas, click, drag };
}

const lastEdit = (edits: Array<{ ops: Op[]; label: string }>) => edits[edits.length - 1];

describe('opening it', () => {
  it('double-click a run opens its drawer; "Edit fades & gain…" in the run menu too; × closes', () => {
    const { lanes, cell, container } = setup(seeded(['sc_a']));
    const p = cell('t_a_kick', 0, 2);
    fireEvent.doubleClick(lanes, { clientX: p.x, clientY: p.y });
    expect(screen.getByRole('dialog', { name: 'Edit kick1 in verse' }).textContent).toContain('kick1 · verse · bars 1–4');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(container.querySelector('[data-sas-part="wave-editor"]')).toBeNull();
    fireEvent.contextMenu(lanes, { clientX: p.x, clientY: p.y, button: 2 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit fades & gain…' }));
    expect(screen.getByRole('dialog', { name: 'Edit kick1 in verse' })).toBeTruthy();
  });
});

describe('a double press, without a dblclick event (drags preventDefault the pointer in browsers)', () => {
  it('two quick plain presses on a run open it; two quick Cmd-presses stay a selection gesture', () => {
    const { lanes, cell, container } = setup(seeded(['sc_a']));
    const p = cell('t_a_kick', 0, 2);
    const press = (mods: Record<string, boolean> = {}) => {
      fireEvent.pointerDown(lanes, { clientX: p.x, clientY: p.y - 4, button: 0, ...mods });
      fireEvent.pointerUp(lanes, { clientX: p.x, clientY: p.y - 4, button: 0, ...mods });
    };
    press({ metaKey: true });
    press({ metaKey: true });
    expect(container.querySelector('[data-sas-part="wave-editor"]')).toBeNull();
    press();
    press();
    expect(screen.getByRole('dialog', { name: 'Edit kick1 in verse' })).toBeTruthy();
  });
});

describe('the gain envelope: one op per gesture', () => {
  it('click adds a point (snapped to 1/16 beat), drag moves it, Delete removes it — the timeline’s Delete never fires', () => {
    const { lanes, cell, click, drag, edits, current } = setup(seeded(['sc_a']));
    const p = cell('t_a_kick', 0, 2);
    fireEvent.doubleClick(lanes, { clientX: p.x, clientY: p.y });
    click(beatX(4.02, 16), dbY(-6));
    expect(lastEdit(edits)).toEqual({
      ops: [{ op: 'set_layer_gain_envelope', variantId: 'arr:v1', trackId: 't_a_kick', points: [{ beat: 4, db: -6 }] }],
      label: 'Gain envelope kick1: 1 point',
    });
    click(beatX(12, 16), dbY(0));
    expect(lastEdit(edits).label).toBe('Gain envelope kick1: 2 points');
    expect(current.doc.variants[V('arr:v1')].layers[T('t_a_kick')]!.gainEnvelope).toEqual([
      { beat: 4, db: -6 },
      { beat: 12, db: 0 },
    ]);
    // Drag the first to beat 8, −12 dB: one op, the whole new list.
    drag([beatX(4, 16), dbY(-6)], [beatX(8, 16), dbY(-12)]);
    expect(lastEdit(edits).ops).toEqual([
      { op: 'set_layer_gain_envelope', variantId: 'arr:v1', trackId: 't_a_kick', points: [{ beat: 8, db: -12 }, { beat: 12, db: 0 }] },
    ]);
    expect(screen.getByRole('dialog').querySelector('[data-sas-part="wave-readout"]')!.textContent).toBe('-12.0 dB at bar 3 beat 1');
    // It's selected: Delete removes it (and only it).
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Delete' });
    expect(lastEdit(edits)).toEqual({
      ops: [{ op: 'set_layer_gain_envelope', variantId: 'arr:v1', trackId: 't_a_kick', points: [{ beat: 12, db: 0 }] }],
      label: 'Gain envelope kick1: 1 point',
    });
    expect(edits).toHaveLength(4);
  });

  it('a point can’t pass its neighbours; Alt places it freely', () => {
    const doc = applyAll(seeded(['sc_a']), [
      { op: 'set_layer_gain_envelope', variantId: V('arr:v1'), trackId: T('t_a_kick'), points: [{ beat: 4, db: 0 }, { beat: 8, db: -6 }] },
    ]);
    const { lanes, cell, click, drag, edits } = setup(doc);
    const p = cell('t_a_kick', 0, 2);
    fireEvent.doubleClick(lanes, { clientX: p.x, clientY: p.y });
    drag([beatX(4, 16), dbY(0)], [beatX(14, 16), dbY(0)]); // past the next point: stops a 1/16 short
    expect((lastEdit(edits).ops[0] as { points: unknown }).points).toEqual([{ beat: 7.9375, db: 0 }, { beat: 8, db: -6 }]);
    click(beatX(13.013, 16), dbY(-3), { altKey: true });
    expect((lastEdit(edits).ops[0] as { points: Array<{ beat: number }> }).points.map((pt) => pt.beat)).toEqual([7.9375, 8, 13.013]);
  });

  it('a guest’s points are its host variant’s (variant-local beats)', () => {
    // a's kick as a guest in the chorus, bars 3–8.
    const doc = applyAll(seeded(['sc_a', 'sc_b']), [{ op: 'set_layer_play', variantId: V('arr:v2'), trackId: T('t_a_kick'), play: { mask: '00111111' } }]);
    const { lanes, cell, click, edits } = setup(doc);
    const p = cell('t_a_kick', 1, 5);
    fireEvent.doubleClick(lanes, { clientX: p.x, clientY: p.y });
    expect(screen.getByRole('dialog', { name: 'Edit kick1 in chorus' }).textContent).toContain('bars 3–8');
    click(beatX(4, 24), dbY(-3)); // 4 beats into the run = chorus beat 12
    expect(lastEdit(edits).ops).toEqual([{ op: 'set_layer_gain_envelope', variantId: 'arr:v2', trackId: 't_a_kick', points: [{ beat: 12, db: -3 }] }]);
  });
});

describe('fades in the drawer', () => {
  it('shapes: the clip’s own (S-381); Reset clears the envelope and the shapes in one batch', () => {
    const doc = applyAll(seeded(['sc_a']), [
      { op: 'set_layer_fade', variantId: V('arr:v1'), trackId: T('t_a_kick'), fadeInBeats: 4 },
      { op: 'set_layer_gain_envelope', variantId: V('arr:v1'), trackId: T('t_a_kick'), points: [{ beat: 2, db: -3 }] },
    ]);
    const { lanes, cell, edits } = setup(doc);
    const p = cell('t_a_kick', 0, 2);
    fireEvent.doubleClick(lanes, { clientX: p.x, clientY: p.y });
    fireEvent.change(screen.getByLabelText('Fade in shape'), { target: { value: 'linear' } });
    expect(lastEdit(edits)).toEqual({
      ops: [
        { op: 'set_layer_fade', variantId: 'arr:v1', trackId: 't_a_kick', fadeInBeats: null, fadeOutBeats: null, fadeInCurve: null, fadeOutCurve: null },
        { op: 'set_clip_fade', variantId: 'arr:v1', trackId: 't_a_kick', bar: 1, atBeats: 0, fadeInBeats: 4, fadeInCurve: 'linear' },
      ],
      label: 'Fade in shape kick1: Linear',
    });
    expect((screen.getByLabelText('Fade in shape') as HTMLSelectElement).value).toBe('linear');
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect(lastEdit(edits)).toEqual({
      ops: [
        { op: 'set_layer_gain_envelope', variantId: 'arr:v1', trackId: 't_a_kick', points: null },
        { op: 'set_clip_fade', variantId: 'arr:v1', trackId: 't_a_kick', bar: 1, atBeats: 0, fadeInCurve: null }, // only what changes
      ],
      label: 'Reset kick1 envelope',
    });
  });

  it('a fade handle drags on the 1/16 grid', () => {
    const { lanes, cell, drag, edits } = setup(seeded(['sc_a']));
    const p = cell('t_a_kick', 0, 2);
    fireEvent.doubleClick(lanes, { clientX: p.x, clientY: p.y });
    // The fade-out handle sits at the run's top-right corner (no fade yet).
    drag([800 - PAD_X - 4, 14], [beatX(13.3, 16), 14]);
    expect(lastEdit(edits)).toEqual({
      ops: [{ op: 'set_clip_fade', variantId: 'arr:v1', trackId: 't_a_kick', bar: 5, atBeats: 0, fadeOutBeats: 2.6875 }],
      label: 'Fade out kick1: 2.688 beats',
    });
  });
});

describe('capabilities and the playhead', () => {
  it('without gain (the web’s light edits) points are read-only; fades still edit', () => {
    const { lanes, cell, click, edits } = setup(seeded(['sc_a']), { capabilities: { gain: false } });
    const p = cell('t_a_kick', 0, 2);
    fireEvent.doubleClick(lanes, { clientX: p.x, clientY: p.y });
    click(beatX(4, 16), dbY(-6));
    expect(edits).toEqual([]);
    expect((screen.getByLabelText('Fade in shape') as HTMLSelectElement).disabled).toBe(false);
  });

  it('shows the playhead inside the run', () => {
    const { lanes, cell, container } = setup(seeded(['sc_a']), { playheadBeat: 8 });
    const p = cell('t_a_kick', 0, 2);
    fireEvent.doubleClick(lanes, { clientX: p.x, clientY: p.y });
    const head = container.querySelector('[data-sas-part="wave-playhead"]') as HTMLElement;
    expect([head.style.display, head.style.transform]).toEqual(['block', `translateX(${beatX(8, 16)}px)`]);
  });
});

describe('Normalise view (S-116)', () => {
  it('starts from the timeline’s display scale and toggles the drawing only — no op', () => {
    const { lanes, cell, container, edits } = setup(seeded(['sc_a']));
    const p = cell('t_a_kick', 0, 2);
    fireEvent.doubleClick(lanes, { clientX: p.x, clientY: p.y });
    const canvas = () => container.querySelector('[data-sas-part="wave-canvas"]') as HTMLElement;
    const toggle = screen.getByLabelText('Normalise view') as HTMLInputElement;
    expect([toggle.checked, canvas().dataset.waveScale]).toEqual([true, 'normalized']);
    fireEvent.click(toggle);
    expect([toggle.checked, canvas().dataset.waveScale]).toEqual([false, 'linear']);
    expect(edits).toEqual([]);
    const linear = setup(seeded(['sc_a']), { waveScale: 'linear' });
    const q = linear.cell('t_a_kick', 0, 2);
    fireEvent.doubleClick(linear.lanes, { clientX: q.x, clientY: q.y });
    expect((linear.container.querySelector('[data-sas-part="wave-canvas"]') as HTMLElement).dataset.waveScale).toBe('linear');
  });
});
