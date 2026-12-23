/**
 * DAW-standard selection + clipboard (S-096, D-048) end to end: a host that
 * applies every batch (like the desktop and the web do), real pointer and key
 * sequences, and the audio read back through the contract (layerBars: what
 * each bar plays, and its loop phase).
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import {
  applyOps,
  layerBars,
  type ArrangementClipboard,
  type ArrangementDoc,
  type Op,
  type RegionSelection,
} from '@signalsandsorcery/arranger-contract';

import { ArrangerTimeline, type ArrangerTimelineProps } from '../editor/ArrangerTimeline';
import { buildRowLayout, buildTimelineModel, cellCenter } from '../editor/model';
import { applyAll, CATALOG, I, seeded, T, V } from './fixtures';

const ZOOM = 12;

/** verse (16 bars of a 4-bar loop) · chorus (8) · verse′ (8, its kick off). */
const base = (): ArrangementDoc =>
  applyAll(seeded(['sc_a', 'sc_b', 'sc_a']), [
    { op: 'set_variant_length', variantId: V('arr:v1'), lengthBars: 16 },
    { op: 'set_variant_length', variantId: V('arr:v3'), lengthBars: 8 },
    { op: 'set_layer_play', variantId: V('arr:v3'), trackId: T('t_a_kick'), play: 'off' },
  ]);

function setup(initial: ArrangementDoc, extra: Partial<ArrangerTimelineProps> = {}) {
  const edits: Array<{ ops: Op[]; label: string }> = [];
  const regions: Array<RegionSelection | null> = [];
  const clipboards: Array<ArrangementClipboard | null> = [];
  const current = { doc: initial };
  let n = 0;
  function Host(): JSX.Element {
    const [doc, setDoc] = useState(initial);
    return (
      <ArrangerTimeline
        doc={doc}
        catalog={CATALOG}
        zoom={ZOOM}
        newId={() => `u${++n}`}
        onOps={(ops, label) => {
          const result = applyOps(doc, ops, { catalog: CATALOG });
          expect(result.dropped, JSON.stringify(result.dropped)).toEqual([]);
          edits.push({ ops, label });
          current.doc = result.doc!;
          setDoc(result.doc!);
        }}
        onRegionSelectionChange={(r) => regions.push(r)}
        onClipboardChange={(c) => clipboards.push(c)}
        {...extra}
      />
    );
  }
  const utils = render(<Host />);
  const lanes = utils.container.querySelector('[data-sas-part="lanes"]') as HTMLElement;
  const root = utils.container.querySelector('[data-sas-part="arranger"]') as HTMLElement;
  const strip = utils.container.querySelector('[data-sas-part="strip"]') as HTMLElement;
  const model = buildTimelineModel(initial, CATALOG);
  const layout = buildRowLayout(model, new Set(), { rowHeight: 22, groupHeight: 20 });
  /** The centre of (lane, instance, bar) — upper half, clear of treatment glyphs. */
  const cell = (trackId: string, instanceIndex: number, bar: number) => {
    const p = cellCenter(model, layout, ZOOM, T(trackId), { instanceIndex, bar });
    return { x: p.x, y: p.y - 4 };
  };
  /**
   * Just inside a bar's start / end line on a lane (S-373): selections and the
   * caret snap to the beat grid, and a bar line this close wins (it's sticky),
   * so a press here selects or lands on whole bars.
   */
  const lineIn = (trackId: string, instanceIndex: number, bar: number) => ({ ...cell(trackId, instanceIndex, bar), x: cell(trackId, instanceIndex, bar).x - (model.instances[instanceIndex].qpb / 2) * ZOOM + 2 });
  const lineOut = (trackId: string, instanceIndex: number, bar: number) => ({ ...cell(trackId, instanceIndex, bar), x: cell(trackId, instanceIndex, bar).x + (model.instances[instanceIndex].qpb / 2) * ZOOM - 2 });
  const click = (p: { x: number; y: number }, mods: Record<string, boolean> = {}) => {
    fireEvent.pointerDown(lanes, { clientX: p.x, clientY: p.y, button: 0, ...mods });
    fireEvent.pointerUp(lanes, { clientX: p.x, clientY: p.y, button: 0, ...mods });
  };
  const drag = (a: { x: number; y: number }, b: { x: number; y: number }, mods: Record<string, boolean> = {}) => {
    fireEvent.pointerDown(lanes, { clientX: a.x, clientY: a.y, button: 0, ...mods });
    fireEvent.pointerMove(lanes, { clientX: b.x, clientY: b.y, ...mods });
    fireEvent.pointerUp(lanes, { clientX: b.x, clientY: b.y, button: 0, ...mods });
  };
  const key = (k: string, mods: Record<string, boolean> = {}) => fireEvent.keyDown(root, { key: k, ...mods });
  const lastRegion = () => regions[regions.length - 1];
  return { ...utils, edits, regions, clipboards, current, lanes, root, strip, cell, lineIn, lineOut, click, drag, key, lastRegion };
}

const played = (doc: ArrangementDoc, trackId: string, from: number, to: number) =>
  layerBars(doc, CATALOG, T(trackId)).slice(from - 1, to);

describe('Select (the default tool)', () => {
  it('clicking an ON run selects the whole run — the "16-bar kick" — with no edit', () => {
    const { click, cell, lastRegion, edits, container } = setup(base());
    expect(container.querySelector('[data-sas-part="tool-toggle"]')!.textContent).toBe('⬚ Select');
    click(cell('t_a_kick', 0, 7));
    expect(lastRegion()).toEqual({ spans: [{ trackId: 't_a_kick', fromBar: 1, toBar: 16 }] });
    expect(edits).toEqual([]);
  });

  it('⌘C the kick, click an empty cell (the caret), ⌘V: the same bars play there, on the same loop bars', () => {
    const { click, cell, lineIn, key, edits, current, clipboards, lastRegion } = setup(base());
    click(cell('t_a_kick', 0, 3));
    key('c', { metaKey: true });
    expect(clipboards.at(-1)).toMatchObject({ kind: 'region', label: 'kick1 (16 bars)' });
    click(lineIn('t_a_kick', 2, 3)); // verse′ bar 3 (song bar 27), at its bar line (S-373: the caret snaps to the beat grid): off → the caret
    expect(lastRegion()).toBeNull();
    key('v', { metaKey: true });
    expect(edits.map((e) => e.label)).toEqual(['Paste kick1 (16 bars)']);
    // 6 bars fit before the end (song bars 27–32), played exactly as bars 1–6 were.
    expect(played(current.doc, 't_a_kick', 27, 32)).toEqual(played(base(), 't_a_kick', 1, 6));
    expect(lastRegion()).toEqual({ spans: [{ trackId: 't_a_kick', fromBar: 27, toBar: 32 }] }); // the pasted bars are the selection
    expect(screen.getByRole('status').textContent).toBe('clipped at the end of the arrangement');
  });

  it('a drag is a bar-snapped marquee over lanes; Shift extends; Cmd/Ctrl-click adds and removes a lane', () => {
    const { drag, click, cell, lineIn, lineOut, lastRegion } = setup(base());
    drag(lineIn('t_a_kick', 0, 2), lineOut('t_a_bass', 0, 5)); // bar line to bar line (S-373: they're sticky)
    expect(lastRegion()).toEqual({
      spans: [
        { trackId: 't_a_kick', fromBar: 2, toBar: 5 },
        { trackId: 't_a_bass', fromBar: 2, toBar: 5 },
      ],
    });
    click(lineOut('t_a_pad', 0, 8), { shiftKey: true }); // from the marquee's anchor (kick, bar 2) to the last beat of bar 8
    expect(lastRegion()!.spans).toHaveLength(3);
    expect(lastRegion()!.spans[2]).toEqual({ trackId: 't_a_pad', fromBar: 2, toBar: 8 });
    click(cell('t_a_kick', 1, 1)); // the chorus: a's kick doesn't play there → the caret, selection cleared
    expect(lastRegion()).toBeNull();
    click(cell('t_a_kick', 0, 4)); // the kick run…
    click(cell('t_a_bass', 0, 4), { metaKey: true }); // …plus the bass run
    expect(lastRegion()!.spans.map((sp) => sp.trackId)).toEqual(['t_a_kick', 't_a_bass']);
    click(cell('t_a_bass', 0, 4), { metaKey: true }); // and off again
    expect(lastRegion()!.spans.map((sp) => sp.trackId)).toEqual(['t_a_kick']);
  });

  it('Delete, ⌘X and ⌘D on a region: one batch each', () => {
    const { click, cell, key, edits, current } = setup(base());
    click(cell('t_a_bass', 2, 2)); // verse′ bass: bars 25–32
    key('d', { metaKey: true }); // nowhere left after it: clipped
    expect(edits).toEqual([]);
    click(cell('t_a_kick', 0, 1));
    key('Delete');
    expect(edits.at(-1)!.label).toBe('Delete kick1 (16 bars)');
    expect(played(current.doc, 't_a_kick', 1, 16).every((b) => !b.on)).toBe(true);
    click(cell('t_a_bass', 0, 3));
    key('x', { metaKey: true });
    expect(edits.at(-1)!.label).toBe('Cut bass1 (16 bars)');
    key('v', { metaKey: true }); // pastes back where it was cut (the selection's start)
    expect(played(current.doc, 't_a_bass', 1, 16).every((b) => b.on)).toBe(true);
  });

  it('pasting into a linked variant says what else changes', () => {
    const doc = applyAll(base(), [{ op: 'duplicate_instance', sourceInstanceId: I('arr:i3'), newInstanceId: I('copy'), orderKey: 'a3', linked: true }]);
    const { click, cell, key, edits } = setup(doc);
    click(cell('t_a_kick', 0, 1));
    key('c', { metaKey: true });
    click(cell('t_a_kick', 3, 1)); // the copy (linked with verse′ before it)
    key('v', { metaKey: true });
    expect(edits.at(-1)!.label).toBe('Paste kick1 (16 bars) — also changes 1 linked copy');
  });
});

describe('pasting INSIDE a playing section (S-098)', () => {
  it('copy bars 1–2 of the kick, select bars 7–8 of the same verse, ⌘V: bars 7–8 play loop bars 1–2, marked as a phase jump', () => {
    const { drag, lineIn, lineOut, key, edits, current } = setup(base());
    drag(lineOut('t_a_kick', 0, 2), lineIn('t_a_kick', 0, 1)); // right to left: a press on bar 1's line would grab the run's fade / trim handle
    key('c', { metaKey: true });
    drag(lineIn('t_a_kick', 0, 7), lineOut('t_a_kick', 0, 8));
    key('v', { metaKey: true });
    expect(edits.map((e) => e.label)).toEqual(['Paste kick1 (2 bars)']);
    expect(played(current.doc, 't_a_kick', 7, 8)).toEqual(played(base(), 't_a_kick', 1, 2));
    expect(played(current.doc, 't_a_kick', 9, 16)).toEqual(played(base(), 't_a_kick', 9, 16)); // the rest keeps its loop bars
    // What the lanes draw: a phase-jump marker where the pasted bars start (song beat 24).
    expect(buildTimelineModel(current.doc, CATALOG).phaseJumps.filter((j) => j.trackId === 't_a_kick').map((j) => j.beat)).toEqual([24, 32]); // in, and back onto loop bar 3
  });

  it('pasting what already plays there changes no audio — the bars become their own clip; again, nothing (S-117)', () => {
    const { drag, lineIn, lineOut, key, edits } = setup(base());
    drag(lineOut('t_a_kick', 0, 2), lineIn('t_a_kick', 0, 1)); // right to left: a press on bar 1's line would grab the run's fade / trim handle
    key('c', { metaKey: true });
    drag(lineIn('t_a_kick', 0, 5), lineOut('t_a_kick', 0, 6)); // bars 5–6 already play loop bars 1–2
    key('v', { metaKey: true });
    expect(edits.map((e) => e.ops)).toEqual([[{ op: 'set_layer_splits', variantId: 'arr:v1', trackId: 't_a_kick', splits: [5, 7] }]]);
    drag(lineIn('t_a_kick', 0, 5), lineOut('t_a_kick', 0, 6));
    key('v', { metaKey: true });
    expect(edits).toHaveLength(1);
    expect(screen.getByRole('status').textContent).toBe('already plays exactly that');
  });

  it('⌘D inside a playing run repeats the selected bars', () => {
    const { drag, lineIn, lineOut, key, edits, current } = setup(base());
    drag(lineIn('t_a_kick', 0, 2), lineOut('t_a_kick', 0, 3));
    key('d', { metaKey: true });
    expect(edits.map((e) => e.label)).toEqual(['Duplicate kick1 (2 bars)']);
    expect(played(current.doc, 't_a_kick', 4, 5)).toEqual(played(base(), 't_a_kick', 2, 3));
  });
});

describe('Draw (B, or Cmd/Ctrl-drag)', () => {
  it('B toggles the tool (visible), and Draw clicks toggle the layer as before', () => {
    const { key, click, cell, edits, container } = setup(base());
    key('b');
    const toggle = container.querySelector('[data-sas-part="tool-toggle"]') as HTMLElement;
    expect([toggle.textContent, toggle.getAttribute('aria-pressed')]).toEqual(['✎ Draw', 'true']);
    click(cell('t_a_kick', 0, 3));
    expect(edits.at(-1)!.label).toBe('Toggle kick1 in verse (1)');
    fireEvent.click(toggle);
    expect(toggle.textContent).toBe('⬚ Select');
  });

  it('holding Cmd/Ctrl while dragging paints from Select', () => {
    const { drag, cell, edits } = setup(base());
    drag(cell('t_a_kick', 2, 1), cell('t_a_kick', 2, 4), { metaKey: true });
    expect(edits.at(-1)).toEqual({
      ops: [{ op: 'set_layer_play', variantId: 'arr:v3', trackId: 't_a_kick', play: { mask: '11110000' } }],
      label: 'Paint kick1 on',
    });
  });
});

describe('sections', () => {
  const clickInstance = (el: HTMLElement, mods: Record<string, boolean> = {}) => {
    fireEvent.pointerDown(el, { clientX: 5, clientY: 5, button: 0, ...mods });
    fireEvent.pointerUp(el, { clientX: 5, clientY: 5, button: 0, ...mods });
  };

  it('Shift-click selects a range; ⌘A selects all; a marquee on the strip selects what it spans', () => {
    const onSelectionChange = vi.fn();
    const { container, key, strip } = setup(base(), { onSelectionChange });
    const inst = (id: string) => container.querySelector(`[data-instance-id="${id}"]`) as HTMLElement;
    clickInstance(inst('arr:i1'));
    clickInstance(inst('arr:i3'), { shiftKey: true });
    expect(onSelectionChange).toHaveBeenLastCalledWith(['arr:i1', 'arr:i2', 'arr:i3']);
    clickInstance(inst('arr:i2'), { metaKey: true });
    expect(onSelectionChange).toHaveBeenLastCalledWith(['arr:i1', 'arr:i3']);
    key('a', { metaKey: true });
    expect(onSelectionChange).toHaveBeenLastCalledWith(['arr:i1', 'arr:i2', 'arr:i3']);
    // The strip past the last section is empty: marquee back over the chorus and verse′.
    fireEvent.pointerDown(strip, { clientX: 140 * ZOOM, clientY: 5, button: 0 });
    fireEvent.pointerMove(strip, { clientX: 70 * ZOOM, clientY: 5 });
    fireEvent.pointerUp(strip, { clientX: 70 * ZOOM, clientY: 5, button: 0 });
    expect(onSelectionChange).toHaveBeenLastCalledWith(['arr:i2', 'arr:i3']);
  });

  it('⌘C ⌘V pastes after the last selected (they become the selection); ⌥⌘V pastes linked; ⌘D duplicates; ⌘X cuts', () => {
    const onSelectionChange = vi.fn();
    const { container, key, edits, current } = setup(base(), { onSelectionChange });
    const inst = (id: string) => container.querySelector(`[data-instance-id="${id}"]`) as HTMLElement;
    clickInstance(inst('arr:i2'));
    key('c', { metaKey: true });
    key('v', { metaKey: true });
    expect(edits.at(-1)!.label).toBe('Paste chorus');
    const pasted = (edits.at(-1)!.ops[0] as { instanceId: string }).instanceId;
    expect(onSelectionChange).toHaveBeenLastCalledWith([pasted]);
    key('v', { metaKey: true, altKey: true });
    expect(edits.at(-1)!.label).toBe('Paste chorus (linked)');
    expect(edits.at(-1)!.ops[0]).toMatchObject({ op: 'insert_instance', variantId: 'arr:v2' });
    key('d', { metaKey: true });
    expect(edits.at(-1)!.label).toMatch(/^Duplicate chorus/);
    clickInstance(inst('arr:i1'));
    key('x', { metaKey: true });
    expect(edits.at(-1)!.label).toBe('Cut verse (1)');
    expect(current.doc.instances[I('arr:i1')]).toBeUndefined();
  });
});

describe('the host owns the clipboard (controlled), and read-only still copies', () => {
  it("pastes the host's clipboard; copying reports it", () => {
    const { click, cell, key, edits, clipboards } = setup(base());
    click(cell('t_a_bass', 0, 1));
    key('c', { metaKey: true });
    const clip = clipboards.at(-1)!;
    const second = setup(base(), { clipboard: clip });
    act(() => undefined);
    second.click(second.cell('t_a_kick', 1, 1)); // the chorus (the bass doesn't play there): the caret
    second.key('v', { metaKey: true });
    expect(second.edits.at(-1)!.label).toBe('Paste bass1 (16 bars)');
    expect(edits).toEqual([]);
  });

  it('read-only: select and copy work; paste and delete do nothing', () => {
    const onClipboardChange = vi.fn();
    const onRegionSelectionChange = vi.fn();
    const doc = base();
    const model = buildTimelineModel(doc, CATALOG);
    const layout = buildRowLayout(model, new Set(), { rowHeight: 22, groupHeight: 20 });
    const { container } = render(
      <ArrangerTimeline doc={doc} catalog={CATALOG} zoom={ZOOM} readOnly onClipboardChange={onClipboardChange} onRegionSelectionChange={onRegionSelectionChange} />
    );
    const lanes = container.querySelector('[data-sas-part="lanes"]') as HTMLElement;
    const root = container.querySelector('[data-sas-part="arranger"]') as HTMLElement;
    const p = cellCenter(model, layout, ZOOM, T('t_a_kick'), { instanceIndex: 0, bar: 2 });
    fireEvent.pointerDown(lanes, { clientX: p.x, clientY: p.y - 4, button: 0 });
    fireEvent.pointerUp(lanes, { clientX: p.x, clientY: p.y - 4, button: 0 });
    expect(onRegionSelectionChange).toHaveBeenLastCalledWith({ spans: [{ trackId: 't_a_kick', fromBar: 1, toBar: 16 }] });
    fireEvent.keyDown(root, { key: 'c', metaKey: true });
    expect(onClipboardChange).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(root, { key: 'Delete' });
    fireEvent.keyDown(root, { key: 'v', metaKey: true });
  });
});

describe('The sections by keyboard', () => {
  const chosen = (root: HTMLElement) => [...root.querySelectorAll('[data-sas-part="instance"][data-selected]')].map((x) => x.getAttribute('data-instance-id'));
  const spoken = (root: HTMLElement) => root.querySelector('[data-sas-part="spoken-selection"]')!.textContent;
  const order = (doc: ArrangementDoc) => buildTimelineModel(doc, CATALOG).instances.map((x) => x.id);

  it('← and → choose a section, say which, and stop at the ends; ⇧ takes more along and lets go again', () => {
    const { key, root, edits } = setup(base());
    const [a, b, c] = order(base());
    key('ArrowRight');
    expect(chosen(root)).toEqual([a]);
    expect(spoken(root)).toMatch(/, section 1 of 3, 16 bars$/);
    key('ArrowLeft');
    expect(chosen(root)).toEqual([a]);
    key('ArrowRight', { shiftKey: true });
    key('ArrowRight', { shiftKey: true });
    expect(chosen(root)).toEqual([a, b, c]);
    expect(spoken(root)).toBe('3 sections, up to 3 of 3, 32 bars');
    key('ArrowLeft', { shiftKey: true });
    expect(chosen(root)).toEqual([a, b]);
    key('ArrowRight');
    expect(chosen(root)).toEqual([c]);
    expect(edits).toEqual([]);
  });

  it('Home and End choose the first and the last section; ⇧ takes all between along', () => {
    const { key, root } = setup(base());
    const [a, b, c] = order(base());
    key('End');
    expect(chosen(root)).toEqual([c]);
    key('Home');
    expect(chosen(root)).toEqual([a]);
    key('End', { shiftKey: true });
    expect(chosen(root)).toEqual([a, b, c]);
    key('Home', { shiftKey: true });
    expect(chosen(root)).toEqual([a]);
  });

  it('the menu key and ⇧F10 open the chosen section’s menu, walked with ↑ and ↓; Escape gives the editor the keys back', () => {
    const { key, root } = setup(base());
    const menu = () => root.querySelector<HTMLElement>('[data-sas-part="instance-menu"]');
    key('ContextMenu');
    expect(menu()).toBeNull(); // nothing chosen
    key('End');
    for (const press of [() => key('ContextMenu'), () => key('F10', { shiftKey: true })]) {
      press();
      const items = [...menu()!.querySelectorAll('button')];
      expect(document.activeElement).toBe(items[0]);
      fireEvent.keyDown(items[0], { key: 'ArrowDown' });
      expect(document.activeElement).toBe(items[1]);
      fireEvent.keyDown(items[1], { key: 'Home' });
      fireEvent.keyDown(items[0], { key: 'ArrowUp' });
      expect(document.activeElement).toBe(items[items.length - 1]);
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
      expect(menu()).toBeNull();
      expect(document.activeElement).toBe(root.closest('[data-sas-part="arranger"]') ?? root.querySelector('[data-sas-part="arranger"]'));
      expect(chosen(root)).toEqual([order(base())[2]]);
    }
  });

  it('Alt + ← / → move the chosen section one place, as one edit each, and not past the ends', () => {
    const { key, root, edits, current } = setup(base());
    const [a, b, c] = order(base());
    key('ArrowRight');
    key('ArrowRight', { altKey: true });
    expect(order(current.doc)).toEqual([b, a, c]);
    expect(spoken(root)).toMatch(/section 2 of 3/);
    key('ArrowRight', { altKey: true });
    key('ArrowRight', { altKey: true });
    expect(order(current.doc)).toEqual([b, c, a]);
    key('ArrowLeft', { altKey: true });
    expect(order(current.doc)).toEqual([b, a, c]);
    expect(edits).toHaveLength(3);
  });

  it('Enter opens the chosen section; a button inside the editor keeps its own keys', () => {
    const onOpenInstance = vi.fn();
    const { key, root } = setup(base(), { onOpenInstance });
    key('ArrowLeft');
    key('Enter');
    expect(onOpenInstance).toHaveBeenCalledWith(order(base())[2]);
    fireEvent.keyDown(root.querySelector('button')!, { key: 'ArrowLeft' });
    expect(chosen(root)).toEqual([order(base())[2]]);
  });
});
