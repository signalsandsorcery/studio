/**
 * Fades made obvious (S-100, D-049) in the editor: right-click a run (or a
 * selected region) → Fade in / out ▸ presets, Remove…, "Fade & gain
 * settings…"; the section menu's Fade in / out section ▸; the fade handles'
 * hover readout, resize cursor, 1/4-beat snap and Alt = free.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { ArrangementDoc, Op } from '@signalsandsorcery/arranger-contract';

import { ArrangerTimeline, type ArrangerTimelineProps } from '../editor/ArrangerTimeline';
import { buildRowLayout, buildTimelineModel, cellCenter } from '../editor/model';
import { applyAll, CATALOG, seeded, T, V } from './fixtures';

const ZOOM = 12;

function setup(doc: ArrangementDoc, extra: Partial<ArrangerTimelineProps> = {}) {
  const onOps = vi.fn<(ops: Op[], label: string) => void>();
  const utils = render(<ArrangerTimeline doc={doc} catalog={CATALOG} onOps={onOps} newId={() => 'u'} zoom={ZOOM} {...extra} />);
  const lanes = utils.container.querySelector('[data-sas-part="lanes"]') as HTMLElement;
  const model = buildTimelineModel(doc, CATALOG);
  const layout = buildRowLayout(model, new Set(), { rowHeight: 22, groupHeight: 20 });
  const cell = (trackId: string, instanceIndex: number, bar: number) => cellCenter(model, layout, ZOOM, T(trackId), { instanceIndex, bar });
  const rightClick = (p: { x: number; y: number }) => fireEvent.contextMenu(lanes, { clientX: p.x, clientY: p.y, button: 2 });
  const choose = (...path: string[]) => {
    for (const name of path) fireEvent.click(screen.getByRole('menuitem', { name }));
  };
  return { ...utils, onOps, lanes, layout, cell, rightClick, choose };
}

describe('the run menu', () => {
  it('right-click a run → Fade out ▸ 2 bars: that clip’s own fade (S-381), labelled', () => {
    const { rightClick, cell, choose, onOps, container } = setup(seeded());
    rightClick(cell('t_a_kick', 0, 2));
    const menu = screen.getByRole('menu', { name: 'kick1 run' });
    expect([...menu.children].map((el) => el.getAttribute('role') === 'separator' ? '—' : el.textContent!.replace('▸', ''))).toEqual([
      'Fade in',
      'Fade out',
      'Gain', // S-381: the clip's own level
      '—',
      'Split at bar 2', // S-117: bar 2 is inside the kick's clip
      '—',
      'Edit fades & gain…', // S-102
      'Fade & gain settings…',
    ]);
    choose('Fade out');
    expect([...screen.getByRole('menu', { name: 'Fade out' }).querySelectorAll('[role="menuitem"]')].map((b) => b.textContent)).toEqual([
      '1 beat',
      '2 beats',
      '1 bar',
      '2 bars',
      '4 bars',
      'Custom…',
    ]);
    choose('2 bars');
    expect(onOps).toHaveBeenLastCalledWith([{ op: 'set_clip_fade', variantId: 'arr:v1', trackId: 't_a_kick', bar: 5, atBeats: 0, fadeOutBeats: 8 }], 'Fade out kick1: 2 bars');
    expect(container.querySelector('[data-sas-part="run-menu"]')).toBeNull();
  });

  it('on a selected region: every run it touches, one batch; Remove items appear once there are fades', () => {
    const doc = applyAll(seeded(), [{ op: 'set_layer_fade', variantId: V('arr:v1'), trackId: T('t_a_kick'), fadeInBeats: 2, fadeOutBeats: 2 }]);
    const { lanes, rightClick, cell, choose, onOps } = setup(doc);
    // A marquee over the kick and bass lanes of the verse.
    const a = cell('t_a_kick', 0, 1);
    const b = cell('t_a_bass', 0, 3);
    fireEvent.pointerDown(lanes, { clientX: a.x, clientY: a.y, button: 0 });
    fireEvent.pointerMove(lanes, { clientX: b.x, clientY: b.y });
    fireEvent.pointerUp(lanes, { clientX: b.x, clientY: b.y, button: 0 });
    rightClick(cell('t_a_bass', 0, 2));
    const menu = screen.getByRole('menu', { name: '2 lanes' });
    expect([...menu.querySelectorAll(':scope > [role="menuitem"], :scope > div > [role="menuitem"]')].map((el) => el.textContent!.replace('▸', ''))).toEqual([
      'Fade in',
      'Fade out',
      'Remove fade in',
      'Remove fade out',
      'Remove fades',
      'Gain',
      'Split at bar 2',
      'Edit fades & gain…',
      'Fade & gain settings…',
    ]);
    choose('Fade in', '1 bar');
    expect(onOps).toHaveBeenLastCalledWith(
      [
        // S-381: the kick's lane fades become its clip's own first (its fade out stays where it plays), then each clip fades in.
        { op: 'set_layer_fade', variantId: 'arr:v1', trackId: 't_a_kick', fadeInBeats: null, fadeOutBeats: null, fadeInCurve: null, fadeOutCurve: null },
        { op: 'set_clip_fade', variantId: 'arr:v1', trackId: 't_a_kick', bar: 1, atBeats: 0, fadeInBeats: 4 },
        { op: 'set_clip_fade', variantId: 'arr:v1', trackId: 't_a_kick', bar: 5, atBeats: 0, fadeOutBeats: 2 },
        { op: 'set_clip_fade', variantId: 'arr:v1', trackId: 't_a_bass', bar: 1, atBeats: 0, fadeInBeats: 4 },
      ],
      'Fade in 2 layers: 1 bar'
    );
    rightClick(cell('t_a_kick', 0, 2));
    choose('Remove fades');
    // S-120: fades act where the run's edges fall INSIDE the selection (bars 1–3): the fade in goes; the
    // fade out, at bar 4, is past it — kept, and the notice says why.
    expect(onOps).toHaveBeenLastCalledWith(
      [{ op: 'set_layer_fade', variantId: 'arr:v1', trackId: 't_a_kick', fadeInBeats: null, fadeOutBeats: null, fadeInCurve: null, fadeOutCurve: null }, { op: 'set_clip_fade', variantId: 'arr:v1', trackId: 't_a_kick', bar: 5, atBeats: 0, fadeOutBeats: 2 }],
      'Remove fade in kick1'
    );
    expect(screen.getByRole('status').textContent).toBe('no fade out there: the layer plays on past the selection — a fade out sits where it stops');
  });

  it('Custom… takes a length in beats', () => {
    const { rightClick, cell, choose, onOps } = setup(seeded());
    rightClick(cell('t_b_lead', 1, 4));
    choose('Fade in', 'Custom…');
    const field = screen.getByLabelText('Custom length (beats)');
    fireEvent.change(field, { target: { value: '6' } });
    fireEvent.submit(field.closest('form')!);
    expect(onOps).toHaveBeenLastCalledWith([{ op: 'set_clip_fade', variantId: 'arr:v2', trackId: 't_b_lead', bar: 1, atBeats: 0, fadeInBeats: 6 }], 'Fade in lead1: 6 beats');
  });

  it('an empty cell still opens the lane settings directly; read-only has no menu', () => {
    const doc = applyAll(seeded(), [{ op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_a_pad'), play: 'off' }]);
    const { rightClick, cell } = setup(doc);
    rightClick(cell('t_a_pad', 0, 2));
    expect(screen.getByRole('dialog', { name: 'pad1 in verse' })).toBeTruthy();
    const ro = setup(seeded(), { readOnly: true });
    ro.rightClick(ro.cell('t_a_kick', 0, 2));
    expect(ro.container.querySelector('[data-sas-part="run-menu"]')).toBeNull();
  });
});

describe('the section menu', () => {
  it('Fade out section ▸ 1 bar: every layer ending at its last bar, one batch', () => {
    const { container, choose, onOps } = setup(seeded());
    const chorus = container.querySelector('[data-instance-id="arr:i2"]') as HTMLElement;
    fireEvent.contextMenu(chorus, { clientX: 300, clientY: 5 });
    choose('Fade out section', '1 bar');
    expect(onOps).toHaveBeenLastCalledWith(
      [
        { op: 'set_clip_fade', variantId: 'arr:v2', trackId: 't_b_kick', bar: 9, atBeats: 0, fadeOutBeats: 4 },
        { op: 'set_clip_fade', variantId: 'arr:v2', trackId: 't_b_lead', bar: 9, atBeats: 0, fadeOutBeats: 4 },
        { op: 'set_clip_fade', variantId: 'arr:v2', trackId: 't_b_chords', bar: 9, atBeats: 0, fadeOutBeats: 4 },
      ],
      'Fade out section chorus: 1 bar'
    );
  });
});

describe('fade handles', () => {
  it('hovering one: a resize cursor and the readout; dragging reads out live, snaps to 1/4 beat, Alt = free', () => {
    const doc = applyAll(seeded(), [{ op: 'set_layer_fade', variantId: V('arr:v1'), trackId: T('t_a_kick'), fadeOutBeats: 8 }]);
    const { lanes, layout, onOps, container } = setup(doc);
    const row = layout.byTrack.get(T('t_a_kick'))!;
    const tooltip = container.querySelector('[data-sas-part="tooltip"]') as HTMLElement;
    // The fade-out handle sits at the fade's start: beat 8 of the verse (16 beats), on the run's top edge.
    const hx = 8 * ZOOM;
    fireEvent.pointerMove(lanes, { clientX: hx, clientY: row.top + 4 });
    expect(lanes.style.cursor).toBe('ew-resize');
    expect(tooltip.textContent).toBe('Fade out: 2 bars');
    fireEvent.pointerMove(lanes, { clientX: 2 * ZOOM, clientY: row.top + 16 });
    expect(lanes.style.cursor).toBe('default');

    fireEvent.pointerDown(lanes, { clientX: hx, clientY: row.top + 4, button: 0 });
    fireEvent.pointerMove(window, { clientX: hx - 1.3 * ZOOM, clientY: row.top + 4 });
    expect(tooltip.textContent).toBe('Fade out: 2 bars 1.25 beats'); // 9.3 → 9.25
    fireEvent.pointerMove(window, { clientX: hx - 1.3 * ZOOM, clientY: row.top + 4, altKey: true });
    expect(tooltip.textContent).toBe('Fade out: 2 bars 1.3 beats');
    fireEvent.pointerUp(window, { clientX: hx - 1.3 * ZOOM, clientY: row.top + 4, altKey: true });
    // S-381: the lane's fade out becomes the clip's own, at the new length.
    expect(onOps).toHaveBeenLastCalledWith(
      [{ op: 'set_layer_fade', variantId: 'arr:v1', trackId: 't_a_kick', fadeInBeats: null, fadeOutBeats: null, fadeInCurve: null, fadeOutCurve: null }, { op: 'set_clip_fade', variantId: 'arr:v1', trackId: 't_a_kick', bar: 5, atBeats: 0, fadeOutBeats: 9.3 }],
      'Fade out kick1: 2 bars 1.3 beats'
    );
    expect(tooltip.style.display).toBe('none');
  });
});
