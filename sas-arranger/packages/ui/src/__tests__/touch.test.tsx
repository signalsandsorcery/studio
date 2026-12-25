/**
 * Touch (S-197, D-084..D-087): phone gestures are for TOUCH pointers only —
 * long-press opens the same menu a right-click does (cancelled by moving),
 * one finger scrolls on empty space, long-press-then-drag selects, a tap
 * selects, a double tap opens the wave editor, two fingers pinch-zoom; a mouse
 * keeps every desktop behaviour. Plus the phone layout (`touchLayout`), the
 * action API a host's rail drives, the palette side sheet, keep-mix restore.
 * In jsdom a client point IS a content point (x = beat × zoom).
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { createRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { applyOps, type ArrangementDoc, type Op, type RegionSelection } from '@signalsandsorcery/arranger-contract';

import { ArrangerTimeline, type ArrangerEditState, type ArrangerTimelineHandle, type ArrangerTimelineProps } from '../editor/ArrangerTimeline';
import { buildRowLayout, buildTimelineModel, cellCenter } from '../editor/model';
import { CATALOG, S, seeded, T, V } from './fixtures';

const ZOOM = 10;
const touch = (x: number, y: number, id = 1) => ({ clientX: x, clientY: y, pointerType: 'touch', pointerId: id, button: 0, isPrimary: id === 1 });
const mouse = (x: number, y: number) => ({ clientX: x, clientY: y, pointerType: 'mouse', pointerId: 1, button: 0 });

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function setup(initial: ArrangementDoc = seeded(), extra: Partial<ArrangerTimelineProps> = {}) {
  const edits: Array<{ ops: Op[]; label: string }> = [];
  const regions: Array<RegionSelection | null> = [];
  const zooms: number[] = [];
  const states: ArrangerEditState[] = [];
  const handle = createRef<ArrangerTimelineHandle>();
  const current = { doc: initial };
  function Host(): JSX.Element {
    const [doc, setDoc] = useState(initial);
    const [zoom, setZoom] = useState(ZOOM);
    return (
      <ArrangerTimeline
        ref={handle}
        doc={doc}
        catalog={CATALOG}
        zoom={zoom}
        onZoomChange={(z) => {
          zooms.push(z);
          setZoom(z);
        }}
        onOps={(ops, label) => {
          const r = applyOps(doc, ops, { catalog: CATALOG });
          expect(r.dropped).toEqual([]);
          edits.push({ ops, label });
          current.doc = r.doc!;
          setDoc(r.doc!);
        }}
        onRegionSelectionChange={(r) => regions.push(r)}
        onEditStateChange={(s) => states.push(s)}
        {...extra}
      />
    );
  }
  const utils = render(<Host />);
  const part = (name: string) => utils.container.querySelector(`[data-sas-part="${name}"]`) as HTMLElement;
  const row = (trackId: string) => utils.container.querySelector(`[data-sas-part="track"][data-track-id="${trackId}"]`) as HTMLElement;
  const model = buildTimelineModel(initial, CATALOG);
  const layout = buildRowLayout(model, new Set(), { rowHeight: 22, groupHeight: 20 });
  const cell = (trackId: string, instanceIndex: number, bar: number) => cellCenter(model, layout, ZOOM, T(trackId), { instanceIndex, bar });
  const hold = (ms = 500) =>
    act(() => {
      vi.advanceTimersByTime(ms);
    });
  return { ...utils, edits, regions, zooms, states, handle, current, part, row, cell, hold, lanes: part('lanes') };
}

describe('long-press = right-click, for touch only', () => {
  it('on a track name: the track menu, headed by the full id; a mouse held as long gets nothing', () => {
    const { row, hold } = setup();
    fireEvent.pointerDown(row('t_a_kick'), mouse(20, 30));
    hold(1000);
    fireEvent.pointerUp(window, mouse(20, 30));
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.pointerDown(row('t_a_kick'), touch(20, 30));
    hold(300);
    expect(screen.queryByRole('menu')).toBeNull(); // not yet
    hold(200);
    const menu = screen.getByRole('menu', { name: 'kick1' });
    expect((menu.querySelector('[data-sas-part="menu-header"]') as HTMLElement).textContent).toBe('kick1 · t_a_kick');
  });

  it('moving past the slop cancels it', () => {
    const { row, hold } = setup();
    fireEvent.pointerDown(row('t_a_kick'), touch(20, 30));
    fireEvent.pointerMove(window, touch(20, 45));
    hold(600);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it("on a section header: the section menu; on a run: the run menu; Android's own contextmenu after it is swallowed", () => {
    const { container, cell, lanes, hold } = setup();
    const header = container.querySelector('[data-instance-id="arr:i2"]') as HTMLElement;
    fireEvent.pointerDown(header, touch(200, 10));
    hold(500);
    expect(screen.getByRole('menu', { name: 'B1 chorus' })).toBeTruthy();
    fireEvent.pointerUp(window, touch(200, 10));
    fireEvent.keyDown(container.querySelector('[data-sas-part="arranger"]') as HTMLElement, { key: 'Escape' });
    const p = cell('t_a_kick', 0, 2);
    fireEvent.pointerDown(lanes, touch(p.x, p.y));
    hold(500);
    expect(container.querySelector('[data-sas-part="run-menu"]')).not.toBeNull();
    const native = new window.PointerEvent('contextmenu', { ...touch(p.x, p.y), bubbles: true, cancelable: true });
    lanes.dispatchEvent(native);
    expect(native.defaultPrevented).toBe(true);
  });
});

describe('one finger on the lanes', () => {
  it('a drag on empty space scrolls (no selection); a mouse drag still draws a marquee', () => {
    const { lanes, regions, cell } = setup();
    const a = cell('t_a_kick', 1, 2); // an empty cell (the kick doesn't play in the chorus)
    fireEvent.pointerDown(lanes, touch(a.x, a.y));
    fireEvent.pointerMove(window, touch(a.x - 60, a.y - 20));
    fireEvent.pointerUp(window, touch(a.x - 60, a.y - 20));
    expect([lanes.scrollLeft, lanes.scrollTop]).toEqual([60, 20]);
    expect(regions).toEqual([]);
    lanes.scrollLeft = 0; // back to the top-left for the mouse
    lanes.scrollTop = 0;
    fireEvent.scroll(lanes);
    const b = cell('t_a_kick', 0, 1);
    const c = cell('t_a_bass', 0, 3);
    fireEvent.pointerDown(lanes, mouse(b.x, b.y));
    fireEvent.pointerMove(lanes, mouse(c.x, c.y));
    fireEvent.pointerUp(lanes, mouse(c.x, c.y));
    expect(regions.at(-1)?.spans.map((sp) => sp.trackId)).toEqual(['t_a_kick', 't_a_bass']);
  });

  it('long-press, then drag: a selection box', () => {
    const { lanes, regions, cell, hold, container } = setup();
    const b = cell('t_a_kick', 0, 1);
    const c = cell('t_a_bass', 0, 3);
    fireEvent.pointerDown(lanes, touch(b.x, b.y)); // without the hold, the same drag scrolls
    fireEvent.pointerMove(window, touch(c.x, c.y));
    fireEvent.pointerUp(window, touch(c.x, c.y));
    expect(regions).toEqual([]);
    fireEvent.pointerDown(lanes, touch(b.x, b.y));
    hold(500);
    fireEvent.pointerMove(window, touch(c.x, c.y));
    expect(container.querySelector('[data-sas-part="run-menu"]')).toBeNull(); // the menu gave way to the selection
    fireEvent.pointerUp(window, touch(c.x, c.y));
    expect(regions.at(-1)?.spans).toEqual([
      { trackId: 't_a_kick', fromBar: 1, toBar: 3 },
      { trackId: 't_a_bass', fromBar: 1, toBar: 3 },
    ]);
  });

  it('a tap selects the clip; a double tap opens the wave editor', () => {
    const { lanes, regions, cell, hold, container } = setup();
    const p = cell('t_a_kick', 0, 2);
    fireEvent.pointerDown(lanes, touch(p.x, p.y));
    fireEvent.pointerUp(window, touch(p.x, p.y));
    expect(regions.at(-1)?.spans).toEqual([{ trackId: 't_a_kick', fromBar: 1, toBar: 4 }]);
    hold(100);
    fireEvent.pointerDown(lanes, touch(p.x + 2, p.y));
    fireEvent.pointerUp(window, touch(p.x + 2, p.y));
    expect(container.querySelector('[data-sas-part="wave-editor"]')).not.toBeNull();
  });

  it('two fingers pinch to zoom', () => {
    const { lanes, zooms } = setup();
    fireEvent.pointerDown(lanes, touch(100, 60, 1));
    fireEvent.pointerDown(lanes, touch(200, 60, 2));
    fireEvent.pointerMove(window, touch(300, 60, 2));
    expect(zooms.at(-1)).toBeCloseTo(ZOOM * 2, 6);
    fireEvent.pointerUp(window, touch(300, 60, 2));
    fireEvent.pointerUp(window, touch(100, 60, 1));
  });
});

describe('the phone layout (touchLayout)', () => {
  it('rows show M / S state only; a tap on the name opens the track menu with Mute, Solo, Solo alone', () => {
    const doc = applyOps(seeded(), [{ op: 'set_track_mute', trackId: T('t_a_kick'), muted: true }], { catalog: CATALOG }).doc!;
    const { row, edits, container } = setup(doc, { touchLayout: true });
    expect(row('t_a_kick').querySelector('[data-sas-part="mute"]')).toBeNull();
    expect(row('t_a_kick').querySelector('[data-sas-part="mute-state"]')?.textContent).toBe('M');
    expect(row('t_a_bass').querySelector('[data-sas-part="mute-state"]')).toBeNull();
    expect(container.querySelector('[data-sas-part="tool-toggle"]')).toBeNull(); // the host's rail switches tools
    fireEvent.pointerDown(row('t_a_bass'), touch(20, 52));
    fireEvent.pointerUp(window, touch(20, 52));
    const items = [...screen.getByRole('menu', { name: 'bass1' }).querySelectorAll('[role="menuitem"]')].map((b) => b.textContent);
    expect(items.slice(0, 3)).toEqual(['Mute bass1', 'Solo bass1', 'Solo bass1 alone']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Solo bass1 alone' }));
    expect(edits.at(-1)).toEqual({ ops: [{ op: 'set_track_solo', trackId: 't_a_bass', soloed: true }], label: 'Solo bass1 alone' });
  });

  it('the click after the tap that opened a menu presses nothing in it; the next tap does', () => {
    const { row, edits } = setup(seeded(), { touchLayout: true });
    fireEvent.pointerDown(row('t_a_bass'), touch(20, 52));
    fireEvent.pointerUp(window, touch(20, 52));
    const solo = screen.getByRole('menuitem', { name: 'Solo bass1' });
    fireEvent.click(solo, { detail: 1 });
    expect(edits).toEqual([]);
    expect(screen.getByRole('menu', { name: 'bass1' })).toBeTruthy();
    fireEvent.pointerDown(solo, touch(40, 90));
    fireEvent.pointerUp(solo, touch(40, 90));
    fireEvent.click(solo, { detail: 1 });
    expect(edits.at(-1)?.label).toBe('Solo bass1');
  });

  it('the wave editor opens as a full-screen sheet', () => {
    const { lanes, cell, hold, container } = setup(seeded(), { touchLayout: true });
    const p = cell('t_a_kick', 0, 2);
    for (let i = 0; i < 2; i++) {
      fireEvent.pointerDown(lanes, touch(p.x, p.y));
      fireEvent.pointerUp(window, touch(p.x, p.y));
      hold(50);
    }
    const sheet = container.querySelector('[data-sas-part="wave-sheet"]') as HTMLElement;
    expect([sheet.style.position, sheet.style.top, sheet.style.bottom, sheet.style.left, sheet.style.right]).toEqual(['absolute', '0px', '0px', '0px', '0px']);
  });

  it('the palette as a side sheet: unavailable scenes greyed with the reason; a tap adds; ✕ closes', () => {
    const onPaletteOpenChange = vi.fn();
    const { container, edits } = setup(seeded(), {
      touchLayout: true,
      paletteOpen: true,
      onPaletteOpenChange,
      unavailable: { scenes: { [S('sc_c')]: 'not uploaded from the desktop yet' } },
    });
    const sheet = container.querySelector('[data-sas-part="palette-sheet"]') as HTMLElement;
    const chip = (id: string) => sheet.querySelector(`[data-sas-part="palette-scene"][data-scene-id="${id}"]`) as HTMLButtonElement;
    expect([chip('sc_c').getAttribute('aria-disabled'), chip('sc_c').title]).toEqual(['true', 'C bridge: not uploaded from the desktop yet']);
    fireEvent.pointerDown(chip('sc_c'), touch(400, 100));
    fireEvent.pointerUp(window, touch(400, 100));
    expect(edits).toEqual([]);
    fireEvent.pointerDown(chip('sc_a'), touch(400, 60));
    fireEvent.pointerUp(window, touch(400, 60));
    expect(edits.at(-1)!.label).toBe('Insert verse');
    fireEvent.click(sheet.querySelector('[data-sas-part="palette-close"]') as HTMLElement);
    expect(onPaletteOpenChange).toHaveBeenCalledWith(false);
  });

  it('a finger pulls a scene out of the sheet sideways and drops it where it lands; the browser taking the finger drops nothing', () => {
    const { container, edits, lanes, current } = setup(seeded(), { touchLayout: true, paletteOpen: true, onPaletteOpenChange: vi.fn() });
    const chip = container.querySelector('[data-sas-part="palette-sheet"] [data-scene-id="sc_a"]') as HTMLElement;
    const before = Object.keys(current.doc.instances).length;

    fireEvent.pointerDown(chip, touch(400, 60));
    fireEvent.pointerMove(chip, touch(398, 90));
    fireEvent.pointerCancel(window, touch(398, 90));
    fireEvent.pointerUp(lanes, touch(1, 60));
    expect(edits).toEqual([]);

    fireEvent.pointerDown(chip, touch(400, 60));
    fireEvent.pointerMove(chip, touch(370, 62));
    fireEvent.pointerMove(lanes, touch(1, 60));
    fireEvent.pointerUp(lanes, touch(1, 60));
    expect(edits.map((e) => e.label)).toEqual(['Insert verse']);
    expect(Object.keys(current.doc.instances)).toHaveLength(before + 1);
    expect(edits[0]!.ops).not.toEqual([]);
  });

  it('the notices speak of a tap', () => {
    const { handle, container } = setup(seeded(), { touchLayout: true });
    act(() => handle.current!.run('split'));
    expect(container.textContent).toContain('Select a clip or tap a bar to split at');
  });

  it('restoreMode "arrangement" keeps the row\'s gain', () => {
    const doc = applyOps(
      seeded(),
      [
        { op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_a_kick'), play: { mask: '0011' } },
        { op: 'set_layer_gain', variantId: V('arr:v1'), trackId: T('t_a_kick'), gainDb: -6 },
      ],
      { catalog: CATALOG }
    ).doc!;
    const { row, current } = setup(doc, { restoreMode: 'arrangement' });
    fireEvent.contextMenu(row('t_a_kick'), mouse(20, 30));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Restore kick1' }));
    expect(current.doc.variants[V('arr:v1')].layers[T('t_a_kick')]).toEqual({ gainDb: -6 });
  });
});

describe("the host's rail: edit state and actions", () => {
  it('reports what the selection allows, and runs split / copy / paste / delete / loop / fit', () => {
    const onLoopChange = vi.fn();
    const { lanes, cell, states, handle, edits, zooms } = setup(seeded(), { loop: { startBeat: 0, endBeat: 60, enabled: true }, onLoopChange });
    expect(states.at(-1)).toMatchObject({ hasSelection: false, split: false, copy: false, delete: false, paste: false });
    const p = cell('t_a_kick', 0, 2);
    fireEvent.pointerDown(lanes, touch(p.x, p.y));
    fireEvent.pointerUp(window, touch(p.x, p.y));
    expect(states.at(-1)).toMatchObject({ hasSelection: true, split: true, copy: true, cut: true, delete: true, duplicate: true, loopSelection: true, join: false, paste: false });
    act(() => handle.current!.run('loopSelection'));
    expect(onLoopChange).toHaveBeenLastCalledWith({ startBeat: 0, endBeat: 16, enabled: true });
    act(() => handle.current!.run('copy'));
    expect(states.at(-1)).toMatchObject({ paste: true });
    act(() => handle.current!.run('delete'));
    expect(edits.at(-1)!.label).toMatch(/^Delete/);
    act(() => handle.current!.run('fit'));
    expect(zooms.length).toBeGreaterThan(0);
  });
});
