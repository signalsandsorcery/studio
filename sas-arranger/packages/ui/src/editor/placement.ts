/**
 * Popups stay where they can be seen (S-269): a context menu opened near the
 * bottom (or right) edge of the editor used to run below the fold, its items
 * out of reach. Every popup in the editor — the track / run / section menus
 * (mouse and long-press), their submenus, the lane and treatment inspectors,
 * the phone's sheets — is placed inside the VISIBLE part of the editor: its
 * box ∩ every clipping ancestor ∩ the window.
 *
 * - A menu opens at the click (a finger's: beside it). If it doesn't fit below
 *   / to the right, it opens above / to the left of the point; whatever still
 *   doesn't fit is clamped inside with a margin, and a menu taller than the
 *   room scrolls.
 * - An anchored popover (an inspector) is nudged in.
 * - A submenu NEVER covers its parent menu (S-269b): right of the parent,
 *   aligned with its item; else left of it; neither fits → the roomier side,
 *   clipped at the window's edge rather than covering the parent. Only then
 *   is it nudged up / down. It opens after a short rest on its item (hover
 *   intent: passing over it opens nothing), and an open one closes a beat
 *   after the pointer settles elsewhere, so the pointer can reach it.
 * - Re-placed on resize, on any scroll, and when the popup's size changes.
 *
 * The geometry is pure (tested); the hooks only measure and apply. Without a
 * layout (no size measured) they leave the popup exactly where it was put.
 */
import { useLayoutEffect, type RefObject } from 'react';

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** The gap kept between a popup and the edge of what can be seen (px). */
export const POPUP_MARGIN = 8;
/** A finger's menu opens this far beside the finger, never under it (px). */
export const THUMB_GAP = 28;
/** Hover intent (S-269b): a submenu opens after the pointer rests this long on its item… */
export const SUBMENU_OPEN_MS = 200;
/** …and an open one closes (or gives way to another) this long after the pointer settles elsewhere. */
export const SUBMENU_CLOSE_MS = 300;
/** The gap between a submenu and its parent menu, and how far above its item's top it starts (the menu's padding + border). */
const SUBMENU_GAP = 2;
const SUBMENU_INSET = 5;

const intersect = (a: Box, b: Box): Box => ({
  left: Math.max(a.left, b.left),
  top: Math.max(a.top, b.top),
  right: Math.min(a.right, b.right),
  bottom: Math.min(a.bottom, b.bottom),
});
const empty = (b: Box): boolean => b.right - b.left <= 0 || b.bottom - b.top <= 0;
const boxOf = (r: { left: number; top: number; right: number; bottom: number }): Box => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });

/**
 * The part of `el` that can be seen, in window px: its box ∩ every ancestor
 * that clips (overflow other than visible) ∩ the window. The window alone
 * when that is nothing (no layout).
 */
export function visibleBox(el: Element, win: Window = window): Box {
  const viewport: Box = { left: 0, top: 0, right: win.innerWidth, bottom: win.innerHeight };
  let box = boxOf(el.getBoundingClientRect());
  if (empty(box)) return viewport;
  for (let p = el.parentElement; p && p !== win.document.documentElement; p = p.parentElement) {
    const style = win.getComputedStyle(p);
    if ([style.overflow, style.overflowX, style.overflowY].some((o) => o !== '' && o !== 'visible')) {
      const clip = boxOf(p.getBoundingClientRect());
      if (!empty(clip)) box = intersect(box, clip);
    }
  }
  box = intersect(box, viewport);
  return empty(box) ? viewport : box;
}

/** `value` moved into [lo, hi]; `lo` when the range is empty (too big: its start shows). */
const clamp = (value: number, lo: number, hi: number): number => (hi < lo ? lo : Math.min(Math.max(value, lo), hi));

/**
 * Where a menu opened at `point` goes (window px). A mouse's: at the point,
 * flipped above / left of it when it doesn't fit below / right (and fits
 * there, or there is more room there). A finger's
 * (`beside`): that far to the right of the finger (else to its left), centred
 * on it vertically. Then clamped inside `bounds` with `margin`; taller than
 * the room → `maxHeight` (it scrolls).
 */
export function placePopup(
  point: { x: number; y: number },
  size: { width: number; height: number },
  bounds: Box,
  opts: { beside?: number; margin?: number } = {}
): { left: number; top: number; maxHeight?: number } {
  const m = opts.margin ?? POPUP_MARGIN;
  const { width: w } = size;
  const room = bounds.bottom - bounds.top - 2 * m;
  const h = Math.min(size.height, Math.max(0, room));
  let left: number;
  let top: number;
  if (opts.beside !== undefined) {
    left = point.x + opts.beside;
    if (left + w > bounds.right - m) left = point.x - w - opts.beside;
    top = point.y - h / 2;
  } else {
    left = point.x;
    if (left + w > bounds.right - m && (point.x - w >= bounds.left + m || point.x - bounds.left > bounds.right - point.x)) left = point.x - w;
    top = point.y;
    if (top + h > bounds.bottom - m && (point.y - h >= bounds.top + m || point.y - bounds.top > bounds.bottom - point.y)) top = point.y - h;
  }
  left = clamp(left, bounds.left + m, bounds.right - m - w);
  top = clamp(top, bounds.top + m, bounds.bottom - m - h);
  return size.height > room && room > 0 ? { left, top, maxHeight: room } : { left, top };
}

/**
 * How far an anchored popup (an inspector, a submenu) must move to be seen:
 * the shift that brings `rect` inside `bounds` with `margin` (its top-left
 * wins when it can't all fit), and `maxHeight` when it is taller than the room.
 */
export function nudgeIntoView(rect: Box, bounds: Box, margin = POPUP_MARGIN): { dx: number; dy: number; maxHeight?: number } {
  const w = rect.right - rect.left;
  const room = bounds.bottom - bounds.top - 2 * margin;
  const h = Math.min(rect.bottom - rect.top, Math.max(0, room));
  const left = clamp(rect.left, bounds.left + margin, bounds.right - margin - w);
  const top = clamp(rect.top, bounds.top + margin, bounds.bottom - margin - h);
  const out = { dx: left - rect.left, dy: top - rect.top };
  return rect.bottom - rect.top > room && room > 0 ? { ...out, maxHeight: room } : out;
}

/**
 * Where a submenu goes (window px), given its parent menu's box and its
 * item's: right of the parent (a gap away), aligned with the item; when that
 * leaves `bounds`, left of the parent; when neither fits, the side with more
 * room — clipped at the edge, never over the parent. Then clamped vertically
 * only; taller than the room → `maxHeight`.
 */
export function placeSubmenu(
  parent: Box,
  item: Box,
  size: { width: number; height: number },
  bounds: Box,
  margin = POPUP_MARGIN
): { left: number; top: number; maxHeight?: number } {
  const right = parent.right + SUBMENU_GAP;
  const left = parent.left - SUBMENU_GAP - size.width;
  const fitsRight = right + size.width <= bounds.right - margin;
  const fitsLeft = left >= bounds.left + margin;
  const x = fitsRight ? right : fitsLeft ? left : bounds.right - parent.right >= parent.left - bounds.left ? right : left;
  const room = bounds.bottom - bounds.top - 2 * margin;
  const h = Math.min(size.height, Math.max(0, room));
  const top = clamp(item.top - SUBMENU_INSET, bounds.top + margin, bounds.bottom - margin - h);
  return size.height > room && room > 0 ? { left: x, top, maxHeight: room } : { left: x, top };
}

/** Re-run `place` on resize, any scroll (capture: scrolling ancestors too) and the element's own size changes. */
function watch(el: HTMLElement, place: () => void): () => void {
  window.addEventListener('resize', place);
  window.addEventListener('scroll', place, true);
  const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => place()) : null;
  observer?.observe(el);
  return () => {
    window.removeEventListener('resize', place);
    window.removeEventListener('scroll', place, true);
    observer?.disconnect();
  };
}

const sizeOf = (el: HTMLElement): { width: number; height: number } => ({ width: el.offsetWidth, height: el.offsetHeight });

/**
 * A menu at `at` (px relative to its offset parent, as it was opened) placed
 * by `placePopup` inside what can be seen of `boundsOf()` (default: the
 * offset parent — the editor).
 */
export function usePopupAt(
  ref: RefObject<HTMLElement | null>,
  at: { x: number; y: number },
  opts: { beside?: number; boundsOf?: () => Element | null } = {}
): void {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const place = (): void => {
      const parent = (el.offsetParent as HTMLElement | null) ?? el.parentElement;
      if (!parent) return;
      el.style.maxHeight = '';
      el.style.overflowY = '';
      const size = sizeOf(el);
      if (!size.width || !size.height) return; // no layout: where it was put
      const pr = parent.getBoundingClientRect();
      const ox = pr.left + parent.clientLeft;
      const oy = pr.top + parent.clientTop;
      const bounds = visibleBox(opts.boundsOf?.() ?? parent);
      const p = placePopup({ x: ox + at.x, y: oy + at.y }, size, bounds, { beside: opts.beside });
      el.style.left = `${p.left - ox}px`;
      el.style.top = `${p.top - oy}px`;
      if (p.maxHeight !== undefined) {
        el.style.maxHeight = `${p.maxHeight}px`;
        el.style.overflowY = 'auto';
      }
    };
    place();
    return watch(el, place);
    // `opts.boundsOf` is read when placing; a new function each render must not re-place.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ref, at.x, at.y, opts.beside]);
}

/**
 * An anchored popup (placed by its own CSS: an inspector) nudged into what
 * can be seen of `boundsOf()`: by a transform, so its CSS anchor stays.
 */
export function useKeepInView(ref: RefObject<HTMLElement | null>, boundsOf: () => Element | null): void {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const place = (): void => {
      el.style.transform = '';
      el.style.maxHeight = '';
      el.style.overflowY = '';
      const size = sizeOf(el);
      if (!size.width || !size.height) return; // no layout: where its CSS put it
      const target = boundsOf();
      const bounds = target ? visibleBox(target) : visibleBox(el.parentElement ?? el);
      const rect = boxOf(el.getBoundingClientRect());
      const n = nudgeIntoView(rect, bounds);
      if (n.dx || n.dy) el.style.transform = `translate(${n.dx}px, ${n.dy}px)`;
      if (n.maxHeight !== undefined) {
        el.style.maxHeight = `${n.maxHeight}px`;
        el.style.overflowY = 'auto';
      }
    };
    place();
    return watch(el, place);
    // `boundsOf` is read when placing; a new function each render must not re-place.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ref]);
}

/**
 * A submenu placed by `placeSubmenu` beside its parent menu (the nearest
 * `role="menu"` above its item — the element it is positioned in), inside
 * what can be seen of `boundsOf()`. Its CSS (`left: 100%`) stays the
 * no-layout fallback; with a layout, its left / top are set outright, never
 * cleared.
 */
export function useSubmenuPlacement(ref: RefObject<HTMLElement | null>, boundsOf: () => Element | null): void {
  useLayoutEffect(() => {
    const el = ref.current;
    const item = el?.parentElement;
    const menu = item?.parentElement?.closest('[role="menu"]');
    if (!el || !item || !menu) return;
    const place = (): void => {
      el.style.maxHeight = '';
      el.style.overflowY = '';
      const size = sizeOf(el);
      if (!size.width || !size.height) return; // no layout: where its CSS put it
      const bounds = visibleBox(boundsOf() ?? menu);
      const itemBox = boxOf(item.getBoundingClientRect());
      const p = placeSubmenu(boxOf(menu.getBoundingClientRect()), itemBox, size, bounds);
      el.style.left = `${p.left - itemBox.left}px`;
      el.style.top = `${p.top - itemBox.top}px`;
      el.style.right = 'auto';
      el.style.marginLeft = '0px';
      if (p.maxHeight !== undefined) {
        el.style.maxHeight = `${p.maxHeight}px`;
        el.style.overflowY = 'auto';
      }
    };
    place();
    return watch(el, place);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ref]);
}

/**
 * A sheet docked to the editor's edges (top: 0; bottom: 0): when part of the
 * editor is out of sight, its top and bottom follow what can be seen.
 */
export function useDockInView(ref: RefObject<HTMLElement | null>, open: boolean): void {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const place = (): void => {
      const parent = (el.offsetParent as HTMLElement | null) ?? el.parentElement;
      if (!parent) return;
      const pr = boxOf(parent.getBoundingClientRect());
      if (empty(pr)) return; // no layout: docked as its CSS says
      const seen = visibleBox(parent);
      el.style.top = `${Math.max(0, seen.top - pr.top)}px`;
      el.style.bottom = `${Math.max(0, pr.bottom - seen.bottom)}px`;
    };
    place();
    return watch(el, place);
  }, [ref, open]);
}
