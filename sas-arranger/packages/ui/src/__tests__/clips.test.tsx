/**
 * Clips in the editor (S-117, D-054): Steve's case end to end — a 16-bar run,
 * ⌘D after itself, click B → only B, Delete → A remains, undo → B back — and
 * ⌘E / ⌘J / "Split at bar N", and the boundary drawn as a gap. A host that
 * applies every batch (like the desktop and the web).
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';

import { applyOps, canonicalJson, layerBars, type ArrangementDoc, type Op, type RegionSelection } from '@signalsandsorcery/arranger-contract';

import { ArrangerTimeline, type ArrangerTimelineProps } from '../editor/ArrangerTimeline';
import { drawLanes } from '../editor/draw';
import { buildRowLayout, buildTimelineModel, cellCenter } from '../editor/model';
import { DEFAULT_THEME } from '../theme';
import { applyAll, CATALOG, seeded, T, V } from './fixtures';

const ZOOM = 6;

/** A 32-bar verse; the kick plays its first 16 bars (A). */
const start = (): ArrangementDoc =>
  applyAll(seeded(['sc_a']), [
    { op: 'set_variant_length', variantId: V('arr:v1'), lengthBars: 32 },
    { op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_a_kick'), play: { mask: '1'.repeat(16) + '0'.repeat(16) } },
  ]);

function setup(initial: ArrangementDoc, extra: Partial<ArrangerTimelineProps> = {}) {
  const edits: Array<{ ops: Op[]; label: string; before: ArrangementDoc }> = [];
  const regions: Array<RegionSelection | null> = [];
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
          edits.push({ ops, label, before: doc });
          current.doc = result.doc!;
          setDoc(result.doc!);
        }}
        onRegionSelectionChange={(r) => regions.push(r)}
        {...extra}
      />
    );
  }
  const utils = render(<Host />);
  const lanes = utils.container.querySelector('[data-sas-part="lanes"]') as HTMLElement;
  const root = utils.container.querySelector('[data-sas-part="arranger"]') as HTMLElement;
  const model = buildTimelineModel(initial, CATALOG);
  const layout = buildRowLayout(model, new Set(), { rowHeight: 22, groupHeight: 20 });
  const cell = (bar: number) => {
    const p = cellCenter(model, layout, ZOOM, T('t_a_kick'), { instanceIndex: 0, bar });
    return { x: p.x, y: p.y - 4 };
  };
  const click = (bar: number, mods: Record<string, boolean> = {}) => {
    const p = cell(bar);
    fireEvent.pointerDown(lanes, { clientX: p.x, clientY: p.y, button: 0, ...mods });
    fireEvent.pointerUp(lanes, { clientX: p.x, clientY: p.y, button: 0, ...mods });
  };
  /** A marquee from bar a's start line to bar b's end line (S-373: selections snap to the beat grid; bar lines this close win). */
  const drag = (a: number, b: number) => {
    const half = (model.instances[0].qpb / 2) * ZOOM;
    const p = { ...cell(a), x: cell(a).x - half + 2 };
    const q = { ...cell(b), x: cell(b).x + half - 2 };
    fireEvent.pointerDown(lanes, { clientX: p.x, clientY: p.y, button: 0 });
    fireEvent.pointerMove(lanes, { clientX: q.x, clientY: q.y });
    fireEvent.pointerUp(lanes, { clientX: q.x, clientY: q.y, button: 0 });
  };
  const key = (k: string, mods: Record<string, boolean> = {}) => fireEvent.keyDown(root, { key: k, ...mods });
  const lastRegion = () => regions[regions.length - 1];
  return { ...utils, edits, current, lanes, cell, click, drag, key, lastRegion };
}

const kickOn = (doc: ArrangementDoc) => layerBars(doc, CATALOG, T('t_a_kick')).map((b) => (b.on ? 1 : 0)).join('');

describe("Steve's case (D-054)", () => {
  it('select the 16-bar run, ⌘D → B; click B selects ONLY B; Delete → A remains; undo → B is back', () => {
    const { click, key, edits, current, lastRegion } = setup(start());
    click(5);
    expect(lastRegion()).toEqual({ spans: [{ trackId: 't_a_kick', fromBar: 1, toBar: 16 }] });
    key('d', { metaKey: true });
    expect(edits.map((e) => e.label)).toEqual(['Duplicate kick1 (16 bars)']);
    expect(edits[0].ops.at(-1)).toEqual({ op: 'set_layer_splits', variantId: 'arr:v1', trackId: 't_a_kick', splits: [17] }); // one undo step
    expect(kickOn(current.doc)).toBe('1'.repeat(32));
    // Still one continuous run to render — but two clips to the eye and the pointer.
    expect(buildTimelineModel(current.doc, CATALOG).clipStarts.get(T('t_a_kick'))).toEqual([64]);
    click(20);
    expect(lastRegion()).toEqual({ spans: [{ trackId: 't_a_kick', fromBar: 17, toBar: 32 }] });
    key('Delete');
    expect(edits.at(-1)!.label).toBe('Delete kick1 (16 bars)');
    expect(kickOn(current.doc)).toBe('1'.repeat(16) + '0'.repeat(16)); // A stays
    // Undo (the host applies the batch's inverse): B and its boundary are back, exactly.
    const last = edits.at(-1)!;
    const undo = applyOps(current.doc, applyOps(last.before, last.ops, { catalog: CATALOG }).inverse, { catalog: CATALOG }).doc;
    expect(canonicalJson(undo)).toBe(canonicalJson(last.before));
    expect(last.before.variants[V('arr:v1')].layers[T('t_a_kick')]!.splits).toEqual([17]);
  });
});

describe('split and join', () => {
  it('⌘E with a clip selected splits it at the playhead; a click then picks each half', () => {
    const { click, key, edits, current, lastRegion } = setup(start(), { playheadBeat: 32 }); // bar 9
    click(3);
    key('e', { metaKey: true });
    expect(edits.at(-1)).toMatchObject({ label: 'Split kick1 at bar 9', ops: [{ op: 'set_layer_splits', variantId: 'arr:v1', trackId: 't_a_kick', splits: [9] }] });
    expect(current.doc.variants[V('arr:v1')].layers[T('t_a_kick')]!.splits).toEqual([9]);
    click(12);
    expect(lastRegion()).toEqual({ spans: [{ trackId: 't_a_kick', fromBar: 9, toBar: 16 }] });
    click(2);
    expect(lastRegion()).toEqual({ spans: [{ trackId: 't_a_kick', fromBar: 1, toBar: 8 }] });
  });

  it('⌘E on a marquee inside a clip splits at its edges; ⌘J over the whole run joins them all', () => {
    const { drag, key, edits, current } = setup(start());
    drag(5, 8);
    key('e', { metaKey: true });
    expect(edits.at(-1)!.label).toBe('Split kick1 at bars 5, 9');
    expect(current.doc.variants[V('arr:v1')].layers[T('t_a_kick')]!.splits).toEqual([5, 9]);
    drag(2, 15); // over both splits (a press on the run's own edge would grab its fade / trim handle)
    key('j', { metaKey: true });
    expect(edits.at(-1)!.label).toBe('Join kick1 clips');
    expect(canonicalJson(current.doc)).toBe(canonicalJson(start()));
  });

  it('right-click inside a clip: "Split at bar N"', () => {
    const { lanes, cell, edits } = setup(start());
    const p = cell(9);
    fireEvent.contextMenu(lanes, { clientX: p.x, clientY: p.y, button: 2 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Split at bar 9' }));
    expect(edits.at(-1)!.ops).toEqual([{ op: 'set_layer_splits', variantId: 'arr:v1', trackId: 't_a_kick', splits: [9] }]);
  });
});

describe('drawn as clips', () => {
  it('a gap in the run where a clip starts', () => {
    const doc = applyAll(start(), [{ op: 'set_layer_splits', variantId: V('arr:v1'), trackId: T('t_a_kick'), splits: [9] }]);
    const model = buildTimelineModel(doc, CATALOG);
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
    drawLanes(ctx, { model, layout, pxPerBeat: 10, theme: DEFAULT_THEME, viewport: { x: 0, y: 0, width: 2000, height: 400 }, selection: new Set() });
    const top = layout.byTrack.get(T('t_a_kick'))!.top + 2;
    expect(fills.filter(([x, y, w, , style]) => x === 319 && y === top - 1 && w === 2 && style === DEFAULT_THEME.background)).toHaveLength(1);
  });
});

describe('sections always split clips (S-120, D-055)', () => {
  // The kick plays straight through the verse (8 bars) into the chorus (a guest there, 8 bars).
  const through = (): ArrangementDoc =>
    applyAll(seeded(['sc_a', 'sc_b']), [
      { op: 'set_variant_length', variantId: V('arr:v1'), lengthBars: 8 },
      { op: 'set_layer_play', variantId: V('arr:v2'), trackId: T('t_a_kick'), play: 'on' },
    ]);
  const cellIn = (utils: ReturnType<typeof setup>, instanceIndex: number, bar: number) => {
    const model = buildTimelineModel(utils.current.doc, CATALOG);
    const layout = buildRowLayout(model, new Set(), { rowHeight: 22, groupHeight: 20 });
    const p = cellCenter(model, layout, ZOOM, T('t_a_kick'), { instanceIndex, bar });
    return { x: p.x, y: p.y - 4 };
  };
  /** Just inside a bar's start / end line (S-373: the beat grid's bar lines are sticky). */
  const lineIn = (utils: ReturnType<typeof setup>, instanceIndex: number, bar: number) => {
    const p = cellIn(utils, instanceIndex, bar);
    return { ...p, x: p.x - (buildTimelineModel(utils.current.doc, CATALOG).instances[instanceIndex].qpb / 2) * ZOOM + 2 };
  };
  const lineOut = (utils: ReturnType<typeof setup>, instanceIndex: number, bar: number) => {
    const p = cellIn(utils, instanceIndex, bar);
    return { ...p, x: p.x + (buildTimelineModel(utils.current.doc, CATALOG).instances[instanceIndex].qpb / 2) * ZOOM - 2 };
  };
  const press = (utils: ReturnType<typeof setup>, p: { x: number; y: number }, mods: Record<string, boolean> = {}) => {
    fireEvent.pointerDown(utils.lanes, { clientX: p.x, clientY: p.y, button: 0, ...mods });
    fireEvent.pointerUp(utils.lanes, { clientX: p.x, clientY: p.y, button: 0, ...mods });
  };

  it('click the chorus kick → only the chorus; Delete → the verse kick stays; undo → back', () => {
    const utils = setup(through());
    expect(buildTimelineModel(utils.current.doc, CATALOG).clipStarts.get(T('t_a_kick'))).toEqual([32]); // drawn at the section edge
    press(utils, cellIn(utils, 1, 4));
    expect(utils.lastRegion()).toEqual({ spans: [{ trackId: 't_a_kick', fromBar: 9, toBar: 16 }] });
    utils.key('Delete');
    expect(kickOn(utils.current.doc)).toBe('11111111' + '00000000');
    const last = utils.edits.at(-1)!;
    const undo = applyOps(utils.current.doc, applyOps(last.before, last.ops, { catalog: CATALOG }).inverse, { catalog: CATALOG }).doc;
    expect(canonicalJson(undo)).toBe(canonicalJson(through()));
  });

  it('Shift-click and a marquee still select across the section boundary', () => {
    const utils = setup(through());
    press(utils, lineIn(utils, 0, 6));
    expect(utils.lastRegion()).toEqual({ spans: [{ trackId: 't_a_kick', fromBar: 1, toBar: 8 }] }); // the verse clip
    press(utils, lineOut(utils, 1, 3), { shiftKey: true });
    expect(utils.lastRegion()).toEqual({ spans: [{ trackId: 't_a_kick', fromBar: 6, toBar: 11 }] });
    const a = lineIn(utils, 0, 7);
    const b = lineOut(utils, 1, 2);
    fireEvent.pointerDown(utils.lanes, { clientX: a.x, clientY: a.y, button: 0 });
    fireEvent.pointerMove(utils.lanes, { clientX: b.x, clientY: b.y });
    fireEvent.pointerUp(utils.lanes, { clientX: b.x, clientY: b.y, button: 0 });
    expect(utils.lastRegion()).toEqual({ spans: [{ trackId: 't_a_kick', fromBar: 7, toBar: 10 }] });
  });

  it('fades from the chorus clip: its end is the run’s end (fades there); its start isn’t (says so)', () => {
    const utils = setup(through());
    const p = cellIn(utils, 1, 4);
    fireEvent.contextMenu(utils.lanes, { clientX: p.x, clientY: p.y, button: 2 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Fade in' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '1 bar' }));
    expect(utils.edits).toEqual([]);
    expect(screen.getByRole('status').textContent).toBe('no fade in there: the layer plays on into the selection — a fade in sits where it starts');
    fireEvent.contextMenu(utils.lanes, { clientX: p.x, clientY: p.y, button: 2 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Fade out' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '1 bar' }));
    expect(utils.edits.at(-1)).toMatchObject({ label: 'Fade out kick1: 1 bar', ops: [{ op: 'set_clip_fade', variantId: 'arr:v2', trackId: 't_a_kick', fadeOutBeats: 4 }] });
  });

  it('the menu key opens the chosen clip’s menu; → goes into a submenu and ← out of it; its items work by Enter', () => {
    const utils = setup(through());
    const root = utils.lanes.closest<HTMLElement>('[data-sas-part="arranger"]')!;
    const key = (k: string, more: object = {}): void => void fireEvent.keyDown(document.activeElement!, { key: k, ...more });
    const p = cellIn(utils, 1, 4);
    fireEvent.pointerDown(utils.lanes, { clientX: p.x, clientY: p.y, button: 0 });
    fireEvent.pointerUp(utils.lanes, { clientX: p.x, clientY: p.y, button: 0 });
    root.focus();
    const region = utils.lastRegion();
    key('ContextMenu');
    const menu = utils.container.querySelector<HTMLElement>('[data-sas-part="run-menu"]')!;
    expect(menu.contains(document.activeElement)).toBe(true);
    expect(utils.lastRegion()).toEqual(region);
    const names = [...menu.querySelectorAll('button')].map((x) => x.textContent);
    for (let i = 0; i < names.findIndex((x) => x!.startsWith('Fade out')); i += 1) key('ArrowDown');
    const fade = document.activeElement!;
    expect(fade.textContent).toMatch(/^Fade out/);
    key('ArrowRight');
    expect(document.activeElement!.textContent).toBe('1 beat');
    key('ArrowLeft');
    expect(document.activeElement).toBe(fade);
    key('ArrowRight');
    key('ArrowDown');
    key('ArrowDown');
    expect(document.activeElement!.textContent).toBe('1 bar');
    fireEvent.click(document.activeElement!);
    expect(utils.edits.at(-1)).toMatchObject({ label: 'Fade out kick1: 1 bar' });
    expect(document.activeElement).toBe(root);
  });

  it('a menu opened by key from a row’s button has the keys, and gives them back to that button; one opened by mouse takes none', () => {
    const utils = setup(through());
    const row = utils.container.querySelector<HTMLElement>('[data-sas-part="track"]')!;
    const button = row.querySelector('button')!;
    button.focus();
    fireEvent.contextMenu(button, { clientX: 5, clientY: 5, button: 2 });
    expect(document.activeElement).toBe(button);
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    for (const [on, part] of [[button, 'track-menu'], [utils.container.querySelector<HTMLElement>('[data-sas-part="group-header"]')!, 'group-menu']] as const) {
      on.focus();
      fireEvent.contextMenu(on, { clientX: 5, clientY: 5, button: 0 }); // what the browser sends for the menu key
      const menu = utils.container.querySelector<HTMLElement>(`[data-sas-part="${part}"]`)!;
      expect(menu.querySelector('button:not(:disabled)')).toBe(document.activeElement);
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
      expect(utils.container.querySelector(`[data-sas-part="${part}"]`)).toBeNull();
      expect(document.activeElement).toBe(on);
    }
  });

  it('the wave editor opens on the clip you double-click (the chorus piece)', () => {
    const utils = setup(through());
    const p = cellIn(utils, 1, 4);
    fireEvent.doubleClick(utils.lanes, { clientX: p.x, clientY: p.y });
    expect(screen.getByRole('dialog', { name: 'Edit kick1 in chorus' }).textContent).toContain('bars 1–8');
  });
});
