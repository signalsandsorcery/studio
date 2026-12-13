/**
 * Submenus (S-269b; Steve: moving down a menu, "Fade in" popped its submenu
 * over the menu, hiding the rest of it):
 * - a submenu NEVER overlaps its parent menu: right of it, aligned with its
 *   item; else left of it; neither fits → the roomier side, clipped at the
 *   window's edge rather than covering the parent; then only nudged up/down;
 * - hover intent: passing over an item opens nothing; resting on it opens its
 *   submenu after a beat; an open submenu stays while the pointer heads to it
 *   and closes a beat after the pointer settles elsewhere; a click opens at once.
 *
 * jsdom has no layout, so the stub below lays the editor out like a browser
 * does — including a submenu's STATIC position (over its parent) when its
 * left / right are unset.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ArrangerTimeline } from '../editor/ArrangerTimeline';
import { placeSubmenu, SUBMENU_CLOSE_MS, SUBMENU_OPEN_MS } from '../editor/placement';
import { CATALOG, seeded } from './fixtures';

const MENU = { width: 200, height: 180 };
const SUB = { width: 160, height: 160 };
const ROW = 20;
const PAD = 4;

type Box = { left: number; top: number; right: number; bottom: number };
const overlaps = (a: Box, b: Box): boolean => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

describe('placeSubmenu', () => {
  const bounds = { left: 0, top: 0, right: 800, bottom: 600 };
  const item = (parent: Box, i: number): Box => ({ left: parent.left + PAD, top: parent.top + PAD + i * ROW, right: parent.right - PAD, bottom: parent.top + PAD + (i + 1) * ROW });
  const at = (left: number, top: number): Box => ({ left, top, right: left + MENU.width, bottom: top + MENU.height });
  const box = (p: { left: number; top: number }, size = SUB): Box => ({ left: p.left, top: p.top, right: p.left + size.width, bottom: p.top + size.height });

  it.each([
    ['bottom-right', at(592, 412), 'left'],
    ['bottom-left', at(8, 412), 'right'],
    ['middle', at(300, 200), 'right'],
  ])('a parent menu at the %s: beside it (%s), never over it, and in sight', (_where, parent, side) => {
    const p = placeSubmenu(parent, item(parent, 6), SUB, bounds);
    const sub = box(p);
    expect(overlaps(sub, parent)).toBe(false);
    expect(side === 'right' ? sub.left >= parent.right : sub.right <= parent.left).toBe(true);
    expect([sub.top >= 8, sub.bottom <= 592]).toEqual([true, true]);
  });

  it('a tiny window (neither side fits): the roomier side, clipped at the edge — never over the parent', () => {
    const tiny = { left: 0, top: 0, right: 300, bottom: 600 };
    const parent = at(80, 100); // room: 80 to the left, 20 to the right
    const sub = box(placeSubmenu(parent, item(parent, 0), SUB, tiny));
    expect(overlaps(sub, parent)).toBe(false);
    expect(sub.right).toBeLessThanOrEqual(parent.left);
  });

  it('aligned with its item; nudged up only as far as the bottom needs', () => {
    const parent = at(300, 100);
    expect(placeSubmenu(parent, item(parent, 2), SUB, bounds)).toEqual({ left: parent.right + 2, top: parent.top + PAD + 2 * ROW - 5 });
    const low = at(300, 412);
    expect(placeSubmenu(low, item(low, 7), SUB, bounds).top).toBe(592 - SUB.height);
  });
});

// --- In the editor, laid out like a browser: the editor is 800 × 600 at the window's top-left.
describe('submenus in the editor', () => {
  const original = {
    rect: Element.prototype.getBoundingClientRect,
    width: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth')!,
    height: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')!,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
  };
  const px = (v: string): number => Number.parseFloat(v || '0') || 0;
  const isTopMenu = (el: HTMLElement): boolean => /-menu$/.test(el.dataset?.sasPart ?? '');
  const isSubmenu = (el: HTMLElement): boolean => el.getAttribute?.('role') === 'menu' && !isTopMenu(el);
  /** A browser's layout of the menus: the top menu where its style puts it; items stacked; a submenu where ITS style puts it. */
  const rectOf = (el: HTMLElement): Box | null => {
    if (el.dataset?.sasPart === 'arranger') return { left: 0, top: 0, right: 800, bottom: 600 };
    if (isTopMenu(el)) {
      const left = px(el.style.left);
      const top = px(el.style.top);
      return { left, top, right: left + MENU.width, bottom: top + MENU.height };
    }
    const menu = el.parentElement;
    if (menu && menu.getAttribute('role') === 'menu' && el.tagName === 'DIV' && el.style.position === 'relative') {
      // A submenu item's wrapper: a row of its menu.
      const m = rectOf(menu)!;
      const i = [...menu.children].indexOf(el) - (menu.querySelector('[data-sas-part="menu-header"]') ? 1 : 0);
      return { left: m.left + PAD, top: m.top + PAD + i * ROW, right: m.right - PAD, bottom: m.top + PAD + (i + 1) * ROW };
    }
    if (isSubmenu(el)) {
      const item = rectOf(el.parentElement!)!;
      const [dx, dy] = (/translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec(el.style.transform) ?? [0, '0', '0']).slice(1).map(Number);
      let left: number;
      if (el.style.left.endsWith('px')) left = item.left + px(el.style.left) + px(el.style.marginLeft);
      else if (el.style.left === '100%') left = item.right + px(el.style.marginLeft);
      else if (el.style.right === '100%') left = item.left - SUB.width - px(el.style.marginRight);
      else left = item.left; // left / right unset: the static position — over its parent
      const top = item.top + px(el.style.top);
      return { left: left + dx, top: top + dy, right: left + dx + SUB.width, bottom: top + dy + SUB.height };
    }
    return null;
  };
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1000 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 600 });
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get(this: HTMLElement) { return isTopMenu(this) ? MENU.width : isSubmenu(this) ? SUB.width : 0; } });
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get(this: HTMLElement) { return isTopMenu(this) ? MENU.height : isSubmenu(this) ? SUB.height : 0; } });
    Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
      const r = rectOf(this as HTMLElement);
      if (!r) return original.rect.call(this);
      return { ...r, x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top, toJSON: () => r } as DOMRect;
    };
  });
  afterEach(() => {
    vi.useRealTimers();
    Element.prototype.getBoundingClientRect = original.rect;
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', original.width);
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', original.height);
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: original.innerWidth });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: original.innerHeight });
  });

  const openSectionMenu = (clientX: number, clientY: number) => {
    const utils = render(<ArrangerTimeline doc={seeded()} catalog={CATALOG} onOps={() => undefined} zoom={10} />);
    fireEvent.contextMenu(utils.container.querySelector('[data-sas-part="instance"]') as HTMLElement, { clientX, clientY });
    const menu = utils.container.querySelector('[data-sas-part="instance-menu"]') as HTMLElement;
    const wrapper = (name: RegExp) => screen.getByRole('menuitem', { name }).parentElement as HTMLElement;
    const sub = () => screen.queryByRole('menu', { name: 'Fade in section' });
    return { ...utils, menu, wrapper, sub };
  };
  const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

  it.each([
    ['bottom-right', 790, 590],
    ['bottom-left', 10, 590],
    ['middle', 400, 250],
  ])('a section menu at the %s: its Fade in submenu never covers the menu', (_where, x, y) => {
    const { menu, sub } = openSectionMenu(x, y);
    fireEvent.click(screen.getByRole('menuitem', { name: /^Fade in section/ }));
    expect(overlaps(sub()!.getBoundingClientRect(), menu.getBoundingClientRect())).toBe(false);
  });

  it('passing over a submenu item on the way down opens nothing; resting on it opens it', () => {
    const { wrapper, sub } = openSectionMenu(400, 100);
    fireEvent.pointerEnter(wrapper(/^Fade in section/));
    wait(SUBMENU_OPEN_MS - 50);
    expect(sub()).toBeNull();
    fireEvent.pointerEnter(screen.getByRole('menuitem', { name: 'Copy section name' }));
    wait(1000);
    expect(sub()).toBeNull();
    fireEvent.pointerEnter(wrapper(/^Fade in section/));
    wait(SUBMENU_OPEN_MS + 10);
    expect(sub()).not.toBeNull();
  });

  it('open: it stays while the pointer heads into it, and closes a beat after the pointer settles elsewhere', () => {
    const { wrapper, sub } = openSectionMenu(400, 100);
    fireEvent.pointerEnter(wrapper(/^Fade in section/));
    wait(SUBMENU_OPEN_MS + 10);
    // On the way into it the pointer crosses the next item: still open, and reaching it keeps it.
    fireEvent.pointerEnter(wrapper(/^Fade out section/));
    wait(SUBMENU_CLOSE_MS - 50);
    expect(sub()).not.toBeNull();
    fireEvent.pointerEnter(sub()!);
    wait(1000);
    expect(sub()).not.toBeNull();
    // Settled on another item: it closes.
    fireEvent.pointerEnter(screen.getByRole('menuitem', { name: 'Copy section name' }));
    wait(SUBMENU_CLOSE_MS + 10);
    expect(sub()).toBeNull();
  });

  it('a click opens it at once (and a second click keeps it open)', () => {
    const { sub } = openSectionMenu(400, 100);
    fireEvent.click(screen.getByRole('menuitem', { name: /^Fade in section/ }));
    expect(sub()).not.toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: /^Fade in section/ }));
    expect(sub()).not.toBeNull();
  });
});
