/**
 * Popups stay in sight (S-269, Steve: right-click the lowest track and the
 * menu ran below the fold). The geometry first (pure); then the editor with a
 * stubbed layout — jsdom has none — whose bottom is the window's fold:
 * - the lowest track's menu opens ABOVE the click, inside the editor;
 * - near the right edge it opens to the left of the click;
 * - a menu taller than the room is clamped to the top and scrolls;
 * - anywhere else it opens exactly at the click, as before;
 * - a submenu at the right edge opens to the left of its menu — never over
 *   it (S-269b) — and is nudged up at the bottom; an inspector is nudged into
 *   the part of the editor that can be seen.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildRowLayout, buildTimelineModel, cellCenter } from '../editor/model';
import { ArrangerTimeline } from '../editor/ArrangerTimeline';
import { nudgeIntoView, placePopup, POPUP_MARGIN, THUMB_GAP, visibleBox } from '../editor/placement';
import { CATALOG, seeded, T } from './fixtures';

const bounds = { left: 0, top: 0, right: 800, bottom: 600 };
const menu = { width: 200, height: 180 };
const m = POPUP_MARGIN;

describe('placePopup (a menu at a point)', () => {
  it('where it fits: exactly at the point', () => {
    expect(placePopup({ x: 100, y: 100 }, menu, bounds)).toEqual({ left: 100, top: 100 });
  });

  it('near the bottom: above the point; near the right: left of it; in the corner: both', () => {
    expect(placePopup({ x: 100, y: 580 }, menu, bounds)).toEqual({ left: 100, top: 400 });
    expect(placePopup({ x: 750, y: 100 }, menu, bounds)).toEqual({ left: 550, top: 100 });
    expect(placePopup({ x: 750, y: 580 }, menu, bounds)).toEqual({ left: 550, top: 400 });
  });

  it('room neither below nor above: the roomier side, clamped inside with the margin; taller than the room: it scrolls', () => {
    // More room below the click (y 150): it stays below, as low as it must.
    expect(placePopup({ x: 100, y: 150 }, { width: 200, height: 500 }, bounds)).toEqual({ left: 100, top: 600 - m - 500 });
    // More room above (y 450): above, as high as it must.
    expect(placePopup({ x: 100, y: 450 }, { width: 200, height: 500 }, bounds)).toEqual({ left: 100, top: m });
    expect(placePopup({ x: 100, y: 300 }, { width: 200, height: 700 }, bounds)).toEqual({ left: 100, top: m, maxHeight: 600 - 2 * m });
  });

  it('a finger’s menu: beside the finger (left of it near the right edge), centred on it, inside', () => {
    expect(placePopup({ x: 100, y: 300 }, menu, bounds, { beside: THUMB_GAP })).toEqual({ left: 100 + THUMB_GAP, top: 210 });
    expect(placePopup({ x: 700, y: 300 }, menu, bounds, { beside: THUMB_GAP })).toEqual({ left: 700 - 200 - THUMB_GAP, top: 210 });
    expect(placePopup({ x: 100, y: 590 }, menu, bounds, { beside: THUMB_GAP }).top).toBe(600 - m - 180);
  });
});

describe('nudgeIntoView (an anchored popup)', () => {
  it('moves it in by what overflows; inside already: no move', () => {
    expect(nudgeIntoView({ left: 10, top: 10, right: 210, bottom: 190 }, bounds)).toEqual({ dx: 0, dy: 0 });
    expect(nudgeIntoView({ left: 700, top: 500, right: 900, bottom: 680 }, bounds)).toEqual({ dx: 800 - m - 900, dy: 600 - m - 680 });
    expect(nudgeIntoView({ left: 10, top: -92, right: 230, bottom: 108 }, bounds)).toEqual({ dx: 0, dy: m + 92 });
  });
});

describe('visibleBox', () => {
  it('the element ∩ its clipping ancestors ∩ the window', () => {
    const outer = document.createElement('div');
    outer.style.overflow = 'hidden';
    const inner = document.createElement('div');
    outer.appendChild(inner);
    document.body.appendChild(outer);
    const rect = (r: { left: number; top: number; right: number; bottom: number }) => () => ({ ...r, x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top, toJSON: () => r }) as DOMRect;
    outer.getBoundingClientRect = rect({ left: 0, top: 100, right: 600, bottom: 500 });
    inner.getBoundingClientRect = rect({ left: -50, top: 50, right: 700, bottom: 900 });
    expect(visibleBox(inner)).toEqual({ left: 0, top: 100, right: 600, bottom: 500 });
    outer.remove();
  });
});

// --- The editor, with a layout stubbed in: the editor fills 800 × 600 at the window's top-left; the fold is at 600.
describe('the editor’s popups near the edges', () => {
  const original = {
    rect: Element.prototype.getBoundingClientRect,
    width: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth')!,
    height: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')!,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
  };
  /** The editor's box (a test may move it: scrolled partly out of sight). */
  let editor = { left: 0, top: 0, right: 800, bottom: 600 };
  /** Sizes by what the element is. */
  const sizeOf = (el: HTMLElement): { width: number; height: number } | null => {
    const part = el.dataset.sasPart;
    if (part === 'track-menu' || part === 'instance-menu' || part === 'run-menu') return { width: 200, height: Number(el.dataset.testHeight ?? 180) };
    if (el.getAttribute('role') === 'menu') return { width: 160, height: 160 }; // a submenu
    if (part === 'inspector') return { width: 220, height: 200 };
    return null;
  };
  const px = (v: string): number => Number.parseFloat(v || '0');
  beforeEach(() => {
    editor = { left: 0, top: 0, right: 800, bottom: 600 };
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1000 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 600 });
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get(this: HTMLElement) { return sizeOf(this)?.width ?? 0; } });
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get(this: HTMLElement) { return sizeOf(this)?.height ?? 0; } });
    Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
      const box = (l: number, t: number, w: number, h: number) => ({ left: l, top: t, right: l + w, bottom: t + h, x: l, y: t, width: w, height: h, toJSON: () => null }) as DOMRect;
      const el = this as HTMLElement;
      if (el.dataset?.sasPart === 'arranger') return box(editor.left, editor.top, editor.right - editor.left, editor.bottom - editor.top);
      const size = sizeOf(el);
      const parent = el.parentElement;
      if (parent && /-menu$/.test(parent.dataset.sasPart ?? '') && el.style.position === 'relative') {
        // A submenu's item, 200 px down its menu (the menu's own box, read from its style; 4 px padding).
        return box(editor.left + px(parent.style.left) + 4, editor.top + px(parent.style.top) + 200, 192, 20);
      }
      if (size && el.getAttribute('role') === 'menu' && !el.dataset.sasPart) {
        // A submenu where its style puts it, relative to its item (unset: its static position, over the menu).
        const item = el.parentElement!.getBoundingClientRect();
        const left = el.style.left.endsWith('px') ? item.left + px(el.style.left) : el.style.left === '100%' ? item.right + px(el.style.marginLeft) : item.left;
        return box(left, item.top + px(el.style.top), size.width, size.height);
      }
      if (size) return box(editor.left + px(el.style.left || String(800 - 8 - size.width)), editor.top + px(el.style.top || '8'), size.width, size.height);
      return original.rect.call(this);
    };
  });
  afterEach(() => {
    Element.prototype.getBoundingClientRect = original.rect;
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', original.width);
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', original.height);
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: original.innerWidth });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: original.innerHeight });
  });

  const setup = () => {
    const doc = seeded();
    const utils = render(<ArrangerTimeline doc={doc} catalog={CATALOG} onOps={() => undefined} zoom={10} />);
    const row = (id: string) => utils.container.querySelector(`[data-sas-part="track"][data-track-id="${id}"]`) as HTMLElement;
    return { ...utils, doc, row };
  };
  const placed = (part: string) => {
    const el = document.querySelector(`[data-sas-part="${part}"]`) as HTMLElement;
    return { left: el.style.left, top: el.style.top, maxHeight: el.style.maxHeight, overflowY: el.style.overflowY };
  };

  it('right-click the lowest track at the fold: the menu opens above the click, all of it in sight', () => {
    const { row } = setup();
    fireEvent.contextMenu(row('t_b_lead'), { clientX: 100, clientY: 580 });
    expect(placed('track-menu')).toEqual({ left: '100px', top: '400px', maxHeight: '', overflowY: '' });
  });

  it('near the right edge: to the left of the click', () => {
    const { row } = setup();
    fireEvent.contextMenu(row('t_b_lead'), { clientX: 750, clientY: 100 });
    expect(placed('track-menu')).toEqual({ left: '550px', top: '100px', maxHeight: '', overflowY: '' });
  });

  it('anywhere else: exactly at the click, as before', () => {
    const { row } = setup();
    fireEvent.contextMenu(row('t_a_kick'), { clientX: 20, clientY: 40 });
    expect(placed('track-menu')).toEqual({ left: '20px', top: '40px', maxHeight: '', overflowY: '' });
  });

  it('a menu taller than the room: at the top, scrolling', () => {
    const { row } = setup();
    fireEvent.contextMenu(row('t_a_kick'), { clientX: 20, clientY: 300 });
    const el = document.querySelector('[data-sas-part="track-menu"]') as HTMLElement;
    el.dataset.testHeight = '700';
    fireEvent(window, new Event('resize')); // re-placed on resize
    expect(placed('track-menu')).toEqual({ left: '20px', top: '8px', maxHeight: '584px', overflowY: 'auto' });
  });

  it('a submenu at the right edge opens to the left of its item, nudged up at the bottom', () => {
    const { container } = setup();
    const section = container.querySelector('[data-sas-part="instance"]') as HTMLElement;
    fireEvent.contextMenu(section, { clientX: 590, clientY: 470 });
    fireEvent.click(screen.getByRole('menuitem', { name: /^Fade in section/ }));
    const sub = screen.getByRole('menu', { name: 'Fade in section' });
    // The menu: above the click (470 + 180 runs past the fold) → top 290, left 590.
    expect(placed('instance-menu')).toEqual({ left: '590px', top: '290px', maxHeight: '', overflowY: '' });
    // Its submenu (S-269b): right of the menu (792…952) would leave the editor → left of the menu, never over it:
    // 590 − 2 − 160 = 428, i.e. −166 px from its item (594). Aligned with the item (490 − 5) it would end at 645,
    // past 592 → at 432, i.e. −58 px from the item.
    expect([sub.style.left, sub.style.top]).toEqual(['-166px', '-58px']);
    const menuBox = (document.querySelector('[data-sas-part="instance-menu"]') as HTMLElement).getBoundingClientRect();
    expect(sub.getBoundingClientRect().right).toBeLessThanOrEqual(menuBox.left);
  });

  it('an inspector, the editor partly scrolled out of sight above: nudged into the part that can be seen', () => {
    editor = { left: 0, top: -100, right: 800, bottom: 500 };
    const doc = seeded();
    const { container } = render(<ArrangerTimeline doc={doc} catalog={CATALOG} onOps={() => undefined} zoom={10} />);
    const model = buildTimelineModel(doc, CATALOG);
    const layout = buildRowLayout(model, new Set(), { rowHeight: 22, groupHeight: 20 });
    const p = cellCenter(model, layout, 10, T('t_a_kick'), { instanceIndex: 0, bar: 2 });
    fireEvent.contextMenu(container.querySelector('[data-sas-part="lanes"]') as HTMLElement, { clientX: p.x, clientY: p.y, button: 2 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Fade & gain settings…' }));
    const inspector = container.querySelector('[data-sas-part="inspector"]') as HTMLElement;
    // Its CSS puts it 8 px below the editor's top (−92 on screen): moved down to 8 px below the window's top.
    expect(inspector.style.transform).toBe(`translate(0px, ${8 - -92}px)`);
  });
});
