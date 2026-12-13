/**
 * Dragging a clip's edge in the editor (S-286, Steve's D-111 / D-112): grab
 * a clip's start or end in the LOWER half of its row (the fade handles keep
 * the top corners), drag, and it extends (revealing its source) or trims —
 * whole bars, the nearest bar line on release, a live readout and ghost,
 * held at the section and the neighbouring clip. Alt+⇧+← / → moves the
 * selected clip's start, Alt+← / → its end. The phone's grips: 44 px, on the
 * selected clip. A host that applies every batch (like the desktop and web).
 */
import { act, fireEvent, render } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { applyOps, layerBars, splitOps, type ArrangementDoc, type Op, type RegionSelection } from '@signalsandsorcery/arranger-contract';

import { ArrangerTimeline, type ArrangerTimelineProps } from '../editor/ArrangerTimeline';
import { clampClipEdge, clipEdgeBarAt, clipEdgeNear, clipEdgeReadout } from '../editor/clipEdge';
import { drawLanes } from '../editor/draw';
import { barBeats, beatToX, buildRowLayout, buildTimelineModel } from '../editor/model';
import { DEFAULT_THEME } from '../theme';
import { applyAll, CATALOG, seeded, T, V } from './fixtures';

const ZOOM = 10;

/** Steve's case in the chorus (bars 5–12): the kick split at bar 9, bars 5–8 erased — one 4-bar clip, bars 9–12. */
const stevesCase = (): ArrangementDoc => {
  const doc = seeded();
  return applyAll(applyAll(doc, splitOps(doc, CATALOG, [{ trackId: T('t_b_kick'), bar: 9 }]).ops), [
    { op: 'set_layer_play', variantId: V('arr:v2'), trackId: T('t_b_kick'), play: { mask: '00001111' } },
  ]);
};
const phases = (doc: ArrangementDoc) => layerBars(doc, CATALOG, T('t_b_kick')).map((b) => (b.on ? b.phaseBeats : null));

function setup(initial: ArrangementDoc, extra: Partial<ArrangerTimelineProps> = {}) {
  const edits: Array<{ ops: Op[]; label: string }> = [];
  const regions: Array<RegionSelection | null> = [];
  const notices: string[] = [];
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
        onRegionSelectionChange={(r) => regions.push(r)}
        onNotice={(text) => notices.push(text)}
        {...extra}
      />
    );
  }
  const utils = render(<Host />);
  const part = (name: string) => utils.container.querySelector(`[data-sas-part="${name}"]`) as HTMLElement;
  const lanes = part('lanes');
  const root = part('arranger');
  const model = buildTimelineModel(initial, CATALOG);
  const layout = buildRowLayout(model, new Set(), { rowHeight: 22, groupHeight: 20 });
  const row = layout.byTrack.get(T('t_b_kick'))!;
  /** A bar line on the kick's row: the start of `bar` (absolute), in the row's lower (or upper) half. */
  const line = (bar: number, half: 'lower' | 'upper' = 'lower', dx = 0) => ({
    x: beatToX(barBeats(model, bar)!.startBeat, ZOOM) + dx,
    y: row.top + row.height * (half === 'lower' ? 0.75 : 0.25),
  });
  const pointer = (type: 'down' | 'move' | 'up', p: { x: number; y: number }, mods: Record<string, unknown> = {}) => {
    const init = { clientX: p.x, clientY: p.y, button: 0, pointerId: 1, ...mods };
    if (type === 'down') fireEvent.pointerDown(lanes, init);
    else if (type === 'move') fireEvent.pointerMove(lanes, init);
    else fireEvent.pointerUp(lanes, init);
  };
  const drag = (from: { x: number; y: number }, ...to: Array<{ x: number; y: number }>) => {
    pointer('down', from);
    for (const p of to) pointer('move', p);
    pointer('up', to[to.length - 1] ?? from);
  };
  const key = (k: string, mods: Record<string, boolean> = {}) => fireEvent.keyDown(root, { key: k, ...mods });
  const lastRegion = () => regions[regions.length - 1];
  return { ...utils, edits, regions, notices, current, part, lanes, line, pointer, drag, key, lastRegion, model, row };
}

const span = (fromBar: number, toBar: number) => ({ spans: [{ trackId: 't_b_kick', fromBar, toBar }] });

describe("Steve's case: drag the 4-bar clip's start back to the section's start", () => {
  it('one batch; the bars come back playing what they did; one clip, selected', () => {
    const original = seeded();
    const { pointer, line, edits, current, lastRegion, part } = setup(stevesCase());
    pointer('down', line(9));
    pointer('move', line(7));
    expect(part('tooltip').textContent).toBe('kick2: starts at bar 7 (+2 bars)');
    // Past the section's start (into the verse): it holds there, and says so.
    pointer('move', line(2));
    expect(part('tooltip').textContent).toBe('kick2: starts at bar 5 (+4 bars) · the edge stops here');
    pointer('up', line(2));
    expect(edits.map((e) => e.label)).toEqual(['Extend kick2 to start at bar 5']);
    expect(phases(current.doc)).toEqual(phases(original));
    expect(lastRegion()).toEqual(span(5, 12));
    expect(part('tooltip').style.display).toBe('none');
  });

  it('snaps to the nearest BEAT line, a bar line within a few px wins (S-373, D-163); the end edge trims the same way', () => {
    const utils = setup(stevesCase());
    // 60 % into bar 7 (2.4 beats in): the nearest line is beat 3's start.
    utils.drag(utils.line(9), utils.line(7, 'lower', 0.6 * 4 * ZOOM));
    expect(utils.edits.at(-1)!.label).toBe('Extend kick2 to start at 7.3');
    // From there to 2 px before bar 8's line: the bar line is sticky.
    utils.drag(utils.line(7, 'lower', 2 * ZOOM), utils.line(8, 'lower', -2));
    expect(utils.edits.at(-1)!.label).toBe('Trim kick2 to start at bar 8');
    // The end (bar 12's end = bar 13's start), dragged to 40 % into bar 10: the line 1.6 beats in snaps to beat 3's start — it ends after 10.2.
    utils.drag(utils.line(13, 'lower', -2), utils.line(10, 'lower', 0.4 * 4 * ZOOM));
    expect(utils.edits.at(-1)!.label).toBe('Trim kick2 to end at 10.2');
    expect(utils.lastRegion()).toEqual({ spans: [{ trackId: 't_b_kick', fromBar: 8, toBar: 10, toBeat: 2 }] });
    // Bar 10 plays its first two beats (the bar it touches reads 20, its downbeat's loop beat).
    expect(phases(utils.current.doc).slice(4, 12)).toEqual([null, null, null, 12, 16, 20, null, null]);
    expect(utils.current.doc.variants[V('arr:v2')].layers[T('t_b_kick')]?.subBar).toEqual({ play: { '6': '1100' } });
  });

  it('a click on an edge picks the clip; a drag that lands where it started does nothing', () => {
    const { pointer, line, edits, lastRegion } = setup(stevesCase());
    pointer('down', line(9));
    pointer('up', line(9));
    expect(lastRegion()).toEqual(span(9, 12));
    pointer('down', line(9));
    pointer('move', line(7));
    pointer('move', line(9, 'lower', 1));
    pointer('up', line(9, 'lower', 1));
    expect(edits).toEqual([]);
  });
});

describe('what keeps its old meaning', () => {
  it('the upper half of the row (the fade corners), modified presses, the Draw tool, and trim switched off', () => {
    const upper = setup(stevesCase());
    upper.drag(upper.line(9, 'upper'), upper.line(6, 'upper'));
    expect(upper.edits).toEqual([]); // a marquee
    const shift = setup(stevesCase());
    shift.pointer('down', shift.line(9), { shiftKey: true });
    shift.pointer('move', shift.line(6));
    shift.pointer('up', shift.line(6));
    expect(shift.edits).toEqual([]);
    const off = setup(stevesCase(), { capabilities: { trim: false } });
    off.drag(off.line(9), off.line(6));
    off.key('ArrowLeft', { altKey: true, shiftKey: true });
    expect(off.edits).toEqual([]);
    const draw = setup(stevesCase(), { tool: 'draw' } as Partial<ArrangerTimelineProps>);
    draw.drag(draw.line(9, 'lower', 1), draw.line(6));
    expect(draw.edits.every((e) => !e.label.startsWith('Extend'))).toBe(true);
  });

  it('hovering an edge shows the trim cursor and says what a drag does; elsewhere it does not', () => {
    const { lanes, pointer, line, part } = setup(stevesCase());
    pointer('move', line(9));
    expect(lanes.style.cursor).toBe('col-resize');
    expect(part('tooltip').textContent).toBe("kick2: drag to extend or trim the clip's start");
    pointer('move', line(9, 'upper'));
    expect(lanes.style.cursor).not.toBe('col-resize');
    pointer('move', line(11));
    expect(lanes.style.cursor).not.toBe('col-resize');
  });
});

describe('the keyboard: Alt+⇧+← / → the start, Alt+← / → the end of the selected clip', () => {
  it('one bar per press; the selection follows the clip; a limit says why nothing moved', () => {
    const { pointer, line, key, edits, lastRegion, notices } = setup(stevesCase());
    pointer('down', line(11, 'upper', 15));
    pointer('up', line(11, 'upper', 15));
    expect(lastRegion()).toEqual(span(9, 12));
    key('ArrowLeft', { altKey: true, shiftKey: true });
    expect(edits.at(-1)!.label).toBe('Extend kick2 to start at bar 8');
    expect(lastRegion()).toEqual(span(8, 12));
    key('ArrowLeft', { altKey: true });
    expect(edits.at(-1)!.label).toBe('Trim kick2 to end at bar 11');
    key('ArrowRight', { altKey: true });
    expect(edits.at(-1)!.label).toBe('Extend kick2 to end at bar 12');
    key('ArrowRight', { altKey: true });
    expect(edits).toHaveLength(3);
    expect(notices.at(-1)).toBe('stopped at the end of its section');
  });

  it('nothing selected: the keys do nothing', () => {
    const { key, edits } = setup(stevesCase());
    key('ArrowLeft', { altKey: true, shiftKey: true });
    key('ArrowRight', { altKey: true });
    expect(edits).toEqual([]);
  });
});

describe('the phone: grips on the selected clip', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const touch = (x: number, y: number) => ({ clientX: x, clientY: y, pointerType: 'touch', pointerId: 1, button: 0, isPrimary: true });

  it('tap the clip → two 44 px grips at its edges; drag one (anywhere on its 44 px) → the edit', () => {
    const utils = setup(stevesCase(), { touchLayout: true });
    const grips = () => [...utils.container.querySelectorAll<HTMLElement>('[data-sas-part="clip-grip"]')];
    expect(grips()).toEqual([]);
    const mid = utils.line(11, 'upper', 15);
    fireEvent.pointerDown(utils.lanes, touch(mid.x, mid.y));
    fireEvent.pointerUp(utils.lanes, touch(mid.x, mid.y));
    act(() => {
      vi.advanceTimersByTime(20);
    });
    expect(utils.lastRegion()).toEqual(span(9, 12));
    expect(grips().map((g) => [g.dataset.edge, g.style.width, g.style.left])).toEqual([
      ['start', '44px', `${utils.line(9).x - 22}px`],
      ['end', '44px', `${utils.line(13).x - 22}px`],
    ]);
    // 18 px inside the start grip, in the row's UPPER half (a finger is not a mouse): it grabs.
    const grab = utils.line(9, 'upper', 18);
    const to = utils.line(6, 'upper');
    fireEvent.pointerDown(utils.lanes, touch(grab.x, grab.y));
    fireEvent.pointerMove(utils.lanes, touch(to.x, to.y));
    fireEvent.pointerUp(utils.lanes, touch(to.x, to.y));
    expect(utils.edits.map((e) => e.label)).toEqual(['Extend kick2 to start at bar 6']);
    expect(utils.lastRegion()).toEqual(span(6, 12));
  });

  it('no grips without a selected clip, and none on a desktop', () => {
    const desk = setup(stevesCase());
    desk.pointer('down', desk.line(11, 'upper', 15));
    desk.pointer('up', desk.line(11, 'upper', 15));
    expect(desk.lastRegion()).toEqual(span(9, 12));
    expect(desk.container.querySelector('[data-sas-part="clip-grip"]')).toBeNull();
  });
});

describe('the pieces', () => {
  it('clipEdgeNear: run edges and clip boundaries; abutting clips pick by side', () => {
    const doc = applyAll(seeded(), [{ op: 'set_layer_splits', variantId: V('arr:v2'), trackId: T('t_b_kick'), splits: [5] }]);
    const model = buildTimelineModel(doc, CATALOG);
    const at = (bar: number) => beatToX(barBeats(model, bar)!.startBeat, ZOOM);
    expect(clipEdgeNear(model, T('t_b_kick'), at(5) + 3, ZOOM, 7)).toEqual({ edge: 'start', bar: 5, beat: 16 });
    // The split at the chorus' bar 5 (bar 9): right of the line, the second clip's start; left, the first's end.
    expect(clipEdgeNear(model, T('t_b_kick'), at(9) + 2, ZOOM, 7)).toEqual({ edge: 'start', bar: 9, beat: 32 });
    expect(clipEdgeNear(model, T('t_b_kick'), at(9) - 2, ZOOM, 7)).toEqual({ edge: 'end', bar: 8, beat: 32 });
    expect(clipEdgeNear(model, T('t_b_kick'), at(13) - 1, ZOOM, 7)).toEqual({ edge: 'end', bar: 12, beat: 48 });
    expect(clipEdgeNear(model, T('t_b_kick'), at(7), ZOOM, 7)).toBeNull();
  });

  it('clipEdgeBarAt snaps to the nearest line; clampClipEdge holds it; the readout counts bars', () => {
    const model = buildTimelineModel(seeded(), CATALOG);
    expect([clipEdgeBarAt(model, 'start', 16 + 4 * 2 + 1.9), clipEdgeBarAt(model, 'start', 16 + 4 * 2 + 2.1)]).toEqual([7, 8]);
    expect([clipEdgeBarAt(model, 'end', 16 + 4 * 2 + 1.9), clipEdgeBarAt(model, 'end', 16 + 4 * 2 + 2.1)]).toEqual([6, 7]);
    const limits = { clip: { trackId: T('t_b_kick'), fromBar: 9, toBar: 12 }, section: { fromBar: 5, toBar: 12 }, edge: 'start' as const, at: 9, extendTo: 5, trimTo: 12 };
    expect([2, 7, 15].map((b) => clampClipEdge(limits, b))).toEqual([5, 7, 12]);
    expect(clipEdgeReadout('kick2', limits, 8, false)).toBe('kick2: starts at bar 8 (+1 bar)');
    expect(clipEdgeReadout('kick2', limits, 11, true)).toBe('kick2: starts at bar 11 (−2 bars) · the edge stops here');
    expect(clipEdgeReadout('kick2', { ...limits, edge: 'end', at: 12, extendTo: 12, trimTo: 9 }, 12, false)).toBe('kick2: ends at bar 12');
  });

  it('the ghost: gained bars shaded on, trimmed bars shaded off, the edge where it lands', () => {
    const model = buildTimelineModel(stevesCase(), CATALOG);
    const layout = buildRowLayout(model, new Set(), { rowHeight: 22, groupHeight: 20 });
    const fills: Array<[number, number, number, number, unknown]> = [];
    const state = { fillStyle: '' as unknown };
    const ctx = new Proxy(state as unknown as CanvasRenderingContext2D, {
      get: (_t, prop: string) =>
        prop in state
          ? (state as Record<string, unknown>)[prop]
          : (...args: number[]) => {
              if (prop === 'fillRect') fills.push([args[0], args[1], args[2], args[3], state.fillStyle]);
            },
      set: (_t, prop: string, v) => ((state as Record<string, unknown>)[prop] = v) !== undefined || true,
    });
    const top = layout.byTrack.get(T('t_b_kick'))!.top;
    const draw = (fromBar: number, toBar: number, edge: 'start' | 'end') => {
      fills.length = 0;
      drawLanes(ctx, {
        model,
        layout,
        pxPerBeat: 10,
        theme: DEFAULT_THEME,
        viewport: { x: 0, y: 0, width: 2000, height: 400 },
        selection: new Set(),
        preview: { clipEdge: { trackId: T('t_b_kick'), edge, clip: { fromBar: 9, toBar: 12 }, fromBar, toBar } },
      });
      return fills.filter(([, y, , , style]) => y >= top && y <= top + 1 && (style === DEFAULT_THEME.paintOn || style === DEFAULT_THEME.paintOff || style === DEFAULT_THEME.insertion));
    };
    // Extend the start to bar 7: bars 7 and 8 (beats 40–48) shaded on; the edge at bar 7's start.
    expect(draw(7, 12, 'start')).toEqual([
      [240, top + 1, 40, 20, DEFAULT_THEME.paintOn],
      [280, top + 1, 40, 20, DEFAULT_THEME.paintOn],
      [239, top, 2, 22, DEFAULT_THEME.insertion],
    ]);
    // Trim the end to bar 11: bar 12 shaded off; the edge at bar 11's end.
    expect(draw(9, 11, 'end')).toEqual([
      [440, top + 1, 40, 20, DEFAULT_THEME.paintOff],
      [439, top, 2, 22, DEFAULT_THEME.insertion],
    ]);
  });
});
