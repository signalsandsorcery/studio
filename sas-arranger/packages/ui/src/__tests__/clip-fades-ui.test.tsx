/**
 * Each clip its own fades and gain in the editor (S-381; Steve: "each paste
 * instance needs to have its own fade information"): the model's clips, a
 * fade handle at EVERY clip edge (a split inside a run included), the run
 * menu's Gain ▸ and Alt + wheel on one clip — each writes that clip only.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { ArrangementDoc, Op } from '@signalsandsorcery/arranger-contract';

import { ArrangerTimeline } from '../editor/ArrangerTimeline';
import { buildRowLayout, buildTimelineModel, cellCenter } from '../editor/model';
import { fadeHandleRect, runEnvelope } from '../editor/waveform';
import { applyAll, CATALOG, seeded, T, V } from './fixtures';

const ZOOM = 12;

/** The verse's kick split at bar 3: two clips, [0, 8) and [8, 16) beats. */
const split = (): ArrangementDoc => applyAll(seeded(), [{ op: 'set_layer_splits', variantId: V('arr:v1'), trackId: T('t_a_kick'), splits: [3] }]);

function setup(doc: ArrangementDoc) {
  const onOps = vi.fn<(ops: Op[], label: string) => void>();
  const utils = render(<ArrangerTimeline doc={doc} catalog={CATALOG} onOps={onOps} newId={() => 'u'} zoom={ZOOM} />);
  const lanes = utils.container.querySelector('[data-sas-part="lanes"]') as HTMLElement;
  const model = buildTimelineModel(doc, CATALOG);
  const layout = buildRowLayout(model, new Set(), { rowHeight: 22, groupHeight: 20 });
  const cell = (trackId: string, instanceIndex: number, bar: number) => cellCenter(model, layout, ZOOM, T(trackId), { instanceIndex, bar });
  return { ...utils, onOps, lanes, model, layout, cell };
}

describe('the model’s clips (S-381)', () => {
  it('a run cut at its clip starts, each clip with its own fades and gain as the lowering plays them', () => {
    const doc = applyAll(split(), [
      { op: 'set_layer_fade', variantId: V('arr:v1'), trackId: T('t_a_kick'), fadeInBeats: 2, fadeOutBeats: 1 },
      { op: 'set_clip_fade', variantId: V('arr:v1'), trackId: T('t_a_kick'), bar: 3, atBeats: 0, fadeOutBeats: 3, fadeInBeats: 0.5 },
      { op: 'set_clip_gain', variantId: V('arr:v1'), trackId: T('t_a_kick'), bar: 3, atBeats: 0, gainDb: -6 },
    ]);
    const model = buildTimelineModel(doc, CATALOG);
    expect(model.runs.get(T('t_a_kick'))!.filter((r) => r.instanceIndex === 0)).toHaveLength(1);
    expect(model.clips.get(T('t_a_kick'))!.filter((c) => c.instanceIndex === 0).map((c) => [c.startBeat, c.endBeat, c.fadeInBeats, c.fadeOutBeats, c.gainDb])).toEqual([
      [0, 8, 2, 3, 0],
      [8, 16, 0.5, 1, -6],
    ]);
  });
});

describe('a fade handle at every clip edge (S-381, Q3)', () => {
  it('the first clip’s fade-out handle at the split: dragging it fades that clip out there — the other clip, and the lane, untouched', () => {
    const { lanes, layout, model, onOps } = setup(split());
    const row = layout.byTrack.get(T('t_a_kick'))!;
    const first = model.clips.get(T('t_a_kick'))![0];
    const box = fadeHandleRect(first, runEnvelope(first), 'out', ZOOM, row.top)!;
    expect(box).not.toBeNull();
    const hx = box.x + box.size / 2;
    fireEvent.pointerDown(lanes, { clientX: hx, clientY: row.top + 3, button: 0 });
    // The fade's length is the pointer's distance from the clip's end (the split, beat 8).
    fireEvent.pointerMove(window, { clientX: (8 - 2) * ZOOM, clientY: row.top + 3 });
    fireEvent.pointerUp(window, { clientX: (8 - 2) * ZOOM, clientY: row.top + 3 });
    const [ops, label] = onOps.mock.calls.at(-1)!;
    expect(ops).toEqual([{ op: 'set_clip_fade', variantId: 'arr:v1', trackId: 't_a_kick', bar: 3, atBeats: 0, fadeOutBeats: 2 }]);
    expect(label).toBe('Fade out kick1: 2 beats');
    const after = buildTimelineModel(applyAll(split(), ops), CATALOG).clips.get(T('t_a_kick'))!;
    expect(after.slice(0, 2).map((c) => [c.fadeInBeats, c.fadeOutBeats])).toEqual([
      [0, 2],
      [0, 0],
    ]);
  });
});

describe('clip gain (S-381)', () => {
  it('run menu Gain ▸ −6 dB on the second clip: that clip only', () => {
    const { lanes, cell, onOps } = setup(split());
    const p = cell('t_a_kick', 0, 4);
    fireEvent.contextMenu(lanes, { clientX: p.x, clientY: p.y, button: 2 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Gain' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '-6 dB' }));
    expect(onOps).toHaveBeenLastCalledWith([{ op: 'set_clip_gain', variantId: 'arr:v1', trackId: 't_a_kick', bar: 3, atBeats: 0, gainDb: -6 }], 'Gain kick1: -6 dB');
  });

  it('Gain ▸ on the FIRST clip: the second keeps its level (a gain holds through a split, so it is pinned)', () => {
    const { lanes, cell, onOps } = setup(split());
    const p = cell('t_a_kick', 0, 1);
    fireEvent.contextMenu(lanes, { clientX: p.x, clientY: p.y, button: 2 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Gain' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '+3 dB' }));
    const [ops] = onOps.mock.calls.at(-1)!;
    expect(ops).toEqual([
      { op: 'set_clip_gain', variantId: 'arr:v1', trackId: 't_a_kick', bar: 1, atBeats: 0, gainDb: 3 },
      { op: 'set_clip_gain', variantId: 'arr:v1', trackId: 't_a_kick', bar: 3, atBeats: 0, gainDb: 0 },
    ]);
    expect(buildTimelineModel(applyAll(split(), ops), CATALOG).clips.get(T('t_a_kick'))!.slice(0, 2).map((c) => c.gainDb)).toEqual([3, 0]);
  });

  it('Alt + wheel over a clip nudges that clip’s gain by 0.5 dB', () => {
    const { lanes, cell, onOps } = setup(split());
    const p = cell('t_a_kick', 0, 4);
    fireEvent.wheel(lanes, { clientX: p.x, clientY: p.y, deltaY: -100, altKey: true });
    expect(onOps).toHaveBeenLastCalledWith([{ op: 'set_clip_gain', variantId: 'arr:v1', trackId: 't_a_kick', bar: 3, atBeats: 0, gainDb: 0.5 }], 'Gain kick1: +0.5 dB');
  });
});
