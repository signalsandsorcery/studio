/**
 * Fade grabs vs the grid (S-382; Steve: "if the mouse is slightly to the
 * right of a track region the grid is the priority and if slightly left of
 * the end of a track region the fade is picked up by the mouse over"): a
 * clip covers [start, end) — its fade-out grabs only left of its end, its
 * fade-in only from its start on, a trim grip only from inside; on an end's
 * pixel or past it the grid wins at every zoom, and a click there puts the
 * paste caret ON the downbeat, never the beat after.
 */
import { fireEvent, render } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';

import { applyOps, copyRegion, layerCells, type ArrangementClipboard, type ArrangementDoc, type Op } from '@signalsandsorcery/arranger-contract';

import { ArrangerTimeline } from '../editor/ArrangerTimeline';
import { caretLineAt } from '../editor/beatGrid';
import { clipEdgeNear } from '../editor/clipEdge';
import { buildRowLayout, buildTimelineModel, type LaneRun } from '../editor/model';
import { fadeHandleHit } from '../editor/waveform';
import { applyAll, CATALOG, seeded, T, V } from './fixtures';

/** A verse (4 bars) whose kick plays bars 1–2: its clip ends on bar 3's downbeat (beat 8). */
const twoBars = (): ArrangementDoc => applyAll(seeded(), [{ op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_a_kick'), play: { mask: '1100' } }]);

const ZOOMS = [4, 6, 12, 48];
const OFFSETS = [-2, -1, 0, 1, 2];

describe('the fade grab zones, at −2 … +2 px around each edge, at every zoom', () => {
  it.each(ZOOMS)('%s px per beat: the end’s fade-out only left of it; the start’s fade-in only from it on; the grid outside', (zoom) => {
    const clip: LaneRun = buildTimelineModel(twoBars(), CATALOG).clips.get(T('t_a_kick'))![0];
    const a = clip.startBeat * zoom; // 0
    const b = clip.endBeat * zoom; // 8 beats
    const atEnd = OFFSETS.map((dx) => fadeHandleHit(clip, b + dx, 3, zoom));
    const atStart = OFFSETS.map((dx) => fadeHandleHit(clip, a + dx, 3, zoom));
    expect(atEnd).toEqual(['out', 'out', null, null, null]);
    expect(atStart).toEqual([null, null, 'in', 'in', 'in']);
  });

  it.each(ZOOMS)('%s px per beat: a one-beat clip — its left half fades in, its right half out; outside, the grid', (zoom) => {
    // Bar 2 plays only its 2nd beat: a clip of its own, [5, 6).
    const doc = applyAll(twoBars(), [{ op: 'set_layer_sub_bar', variantId: V('arr:v1'), trackId: T('t_a_kick'), subBar: { play: { '2': '0100' } } }]);
    const clip = buildTimelineModel(doc, CATALOG).clips.get(T('t_a_kick'))!.find((c) => c.startBeat === 5)!;
    expect([clip.startBeat, clip.endBeat]).toEqual([5, 6]);
    const a = 5 * zoom;
    const b = 6 * zoom;
    expect(fadeHandleHit(clip, a - 1, 3, zoom)).toBeNull();
    expect(fadeHandleHit(clip, a, 3, zoom)).toBe('in');
    expect(fadeHandleHit(clip, b - 0.5, 3, zoom)).toBe('out');
    expect(fadeHandleHit(clip, b, 3, zoom)).toBeNull();
    expect(fadeHandleHit(clip, b + 1, 3, zoom)).toBeNull();
  });

  it('the lower part of the row never grabs a drawn handle (the trim grips and selection live there)', () => {
    const clip = buildTimelineModel(twoBars(), CATALOG).clips.get(T('t_a_kick'))![0];
    expect(fadeHandleHit(clip, 8 * 12 - 2, 3, 12)).toBe('out');
    expect(fadeHandleHit(clip, 8 * 12 - 2, 16, 12)).toBeNull();
  });
});

describe('the trim grips: only from inside the clip', () => {
  it.each(ZOOMS)('%s px per beat: the end grips left of it, the start from it on; past either, nothing', (zoom) => {
    const model = buildTimelineModel(twoBars(), CATALOG);
    const end = OFFSETS.map((dx) => clipEdgeNear(model, T('t_a_kick'), 8 * zoom + dx, zoom, 7)?.edge ?? null);
    const start = OFFSETS.map((dx) => clipEdgeNear(model, T('t_a_kick'), dx, zoom, 7)?.edge ?? null);
    expect(end).toEqual(['end', 'end', null, null, null]);
    expect(start).toEqual([null, null, 'start', 'start', 'start']);
  });
});

describe('the paste caret: on the bar line when near, else the beat clicked — never the beat after', () => {
  const model = buildTimelineModel(twoBars(), CATALOG);
  it.each(ZOOMS)('%s px per beat: every click inside bar 3’s first beat (or a few px before it) lands on its downbeat', (zoom) => {
    for (const px of [-3, 0, 1, 2, 5, 0.9 * zoom]) expect(caretLineAt(model, 8 + px / zoom, zoom)).toBe(8);
    // Inside the beat before, farther than the sticky few px: that beat.
    if (zoom >= 12) expect(caretLineAt(model, 8 - 0.9, zoom)).toBe(7);
    // Inside a later beat, past the bar line's few px: that beat (2.4 beats in → beat 3's start, 2 beats in).
    expect(caretLineAt(model, 8 + 2.4, zoom)).toBe(10);
    // 2.6 beats in: the next bar line is within its few px only when zoomed out that far.
    expect(caretLineAt(model, 8 + 2.6, zoom)).toBe(1.4 * zoom <= 6 ? 12 : 10);
  });
});

describe('in the editor: a click just right of a clip’s end is the grid’s', () => {
  function setup(initial: ArrangementDoc, zoom: number, clipboard: ArrangementClipboard | null = null) {
    const edits: Array<{ ops: Op[]; label: string }> = [];
    const current = { doc: initial };
    function Host(): JSX.Element {
      const [doc, setDoc] = useState(initial);
      return (
        <ArrangerTimeline
          doc={doc}
          catalog={CATALOG}
          zoom={zoom}
          newId={() => 'u'}
          clipboard={clipboard}
          onOps={(ops, label) => {
            const result = applyOps(doc, ops, { catalog: CATALOG });
            expect(result.dropped).toEqual([]);
            edits.push({ ops, label });
            current.doc = result.doc!;
            setDoc(result.doc!);
          }}
        />
      );
    }
    const utils = render(<Host />);
    const lanes = utils.container.querySelector('[data-sas-part="lanes"]') as HTMLElement;
    const root = utils.container.querySelector('[data-sas-part="arranger"]') as HTMLElement;
    const model = buildTimelineModel(initial, CATALOG);
    const row = buildRowLayout(model, new Set(), { rowHeight: 22, groupHeight: 20 }).byTrack.get(T('t_a_kick'))!;
    return { ...utils, edits, current, lanes, root, row };
  }

  it.each([6, 12, 48])('%s px per beat: +1 px past the end, in the fade corner — no fade cursor, no fade; the caret on the downbeat, where a paste lands', (zoom) => {
    // The host's clipboard: the kick's first beat.
    const clip = copyRegion(twoBars(), CATALOG, { spans: [{ trackId: T('t_a_kick'), fromBar: 1, toBar: 1, toBeat: 1 }] });
    const { lanes, root, row, edits, current } = setup(twoBars(), zoom, clip);
    const y = row.top + 3;
    // Inside, just left of the end: the fade cursor (a drag would fade).
    fireEvent.pointerMove(lanes, { clientX: 8 * zoom - 2, clientY: y });
    expect(lanes.style.cursor).toBe('ew-resize');
    // Just past it: the grid's.
    fireEvent.pointerMove(lanes, { clientX: 8 * zoom + 1, clientY: y });
    expect(lanes.style.cursor).not.toBe('ew-resize');
    // Click just past the clip's end, then paste.
    fireEvent.pointerDown(lanes, { clientX: 8 * zoom + 1, clientY: y, button: 0 });
    fireEvent.pointerUp(lanes, { clientX: 8 * zoom + 1, clientY: y, button: 0 });
    expect(edits.filter((e) => e.label.startsWith('Fade'))).toEqual([]);
    fireEvent.keyDown(root, { key: 'v', metaKey: true });
    expect(edits.at(-1)!.label.startsWith('Paste kick1')).toBe(true);
    // The pasted beat sounds on bar 3's downbeat (beat 8), not the beat after.
    const cells = layerCells(current.doc, CATALOG, T('t_a_kick'));
    expect([cells[8].on, cells[9].on]).toEqual([true, false]);
  });

  it('a fade drag from inside, just left of the end, still fades', () => {
    const { lanes, row, edits } = setup(twoBars(), 12);
    const y = row.top + 3;
    fireEvent.pointerDown(lanes, { clientX: 8 * 12 - 2, clientY: y, button: 0 });
    fireEvent.pointerMove(window, { clientX: 6 * 12, clientY: y });
    fireEvent.pointerUp(window, { clientX: 6 * 12, clientY: y });
    expect(edits.at(-1)).toMatchObject({ label: 'Fade out kick1: 2 beats', ops: [{ op: 'set_clip_fade', fadeOutBeats: 2 }] });
  });
});
