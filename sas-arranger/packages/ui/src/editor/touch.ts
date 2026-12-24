/**
 * Touch gestures (S-197, D-084..D-087): the phone's way into the same editor.
 * Only TOUCH pointers take these paths — a mouse keeps every desktop
 * behaviour — so the constants and pure helpers live here, apart from the
 * component that wires them:
 *
 * - long-press (LONG_PRESS_MS, cancelled past TOUCH_SLOP_PX) = right-click;
 * - one finger on empty space scrolls, with momentum after the release;
 * - long-press then drag draws a selection box;
 * - a tap selects, a double tap (DOUBLE_TAP_MS) opens the wave editor;
 * - two fingers pinch to zoom around their mid-point (and pan).
 */
import type { PointerEvent as ReactPointerEvent } from 'react';

export const LONG_PRESS_MS = 450;
export const TOUCH_SLOP_PX = 8;
export const DOUBLE_TAP_MS = 350;
export const DOUBLE_TAP_PX = 24;
/** A native contextmenu this soon after a touch long-press is the browser's echo of it (Android). */
export const TOUCH_ECHO_MS = 1200;

export const isTouch = (event: { pointerType?: string } | null | undefined): boolean => event?.pointerType === 'touch';

/** A contextmenu event a finger made (Android fires one on long-press; iOS doesn't). */
export function isTouchContextMenu(event: { nativeEvent: Event }, lastTouchAt: number, now: number): boolean {
  const pointerType = (event.nativeEvent as Partial<PointerEvent>).pointerType;
  return pointerType === 'touch' || now - lastTouchAt < TOUCH_ECHO_MS;
}

/** A contextmenu event of the menu key or Shift+F10 on a focused control: no pointer made it. */
export function isKeyContextMenu(event: object): boolean {
  if (!('nativeEvent' in event)) return false; // a finger's long-press, made up by us
  const native = event.nativeEvent as Partial<PointerEvent>;
  return native.button !== 2 && !native.pointerType;
}

/** A synthetic mouse-like event at a point, for handlers written for right-click. */
export function pointAsMouseEvent(clientX: number, clientY: number): { clientX: number; clientY: number; preventDefault(): void } {
  return { clientX, clientY, preventDefault: () => undefined };
}

export interface PinchStart {
  distance: number;
  midX: number;
  midY: number;
}

export function pinchOf(a: { x: number; y: number }, b: { x: number; y: number }): PinchStart {
  return { distance: Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)), midX: (a.x + b.x) / 2, midY: (a.y + b.y) / 2 };
}

/** The zoom a pinch asks for: the start zoom scaled by how far the fingers spread. */
export function pinchZoom(startZoom: number, start: PinchStart, now: PinchStart): number {
  return startZoom * (now.distance / start.distance);
}

/**
 * How much a wheel event with Ctrl or ⌘ stretches time: a notch of a mouse is one step. A pinch on a trackpad arrives as
 * many small events, and each counts for as much as the fingers moved.
 */
export function wheelZoom(event: { deltaY: number; deltaMode?: number }): number {
  const pixels = event.deltaY * (event.deltaMode ? 33 : 1);
  return Math.max(1 / 1.15, Math.min(1.15, Math.exp(-pixels / 100)));
}

/**
 * Release velocity (px/ms) from the recent moves, newest last: the average
 * over the last ~100 ms, so a pause before lifting stops the fling.
 */
export function releaseVelocity(samples: ReadonlyArray<{ x: number; y: number; t: number }>, now: number): { vx: number; vy: number } {
  const recent = samples.filter((s) => now - s.t <= 100);
  if (recent.length < 2) return { vx: 0, vy: 0 };
  const a = recent[0];
  const b = recent[recent.length - 1];
  const dt = Math.max(1, b.t - a.t);
  return { vx: (b.x - a.x) / dt, vy: (b.y - a.y) / dt };
}

/** One frame of momentum: velocity decays by FRICTION per 16 ms; stops below MIN_SPEED. */
export const FRICTION = 0.94;
export const MIN_SPEED = 0.02;
export function momentumStep(v: { vx: number; vy: number }, dt: number): { vx: number; vy: number; dx: number; dy: number; done: boolean } {
  const k = FRICTION ** (dt / 16);
  const vx = v.vx * k;
  const vy = v.vy * k;
  return { vx, vy, dx: vx * dt, dy: vy * dt, done: Math.hypot(vx, vy) < MIN_SPEED };
}

/** Light haptic tick where the platform has one (Android); silently nothing elsewhere. */
export function hapticTick(): void {
  try {
    (globalThis.navigator as Navigator | undefined)?.vibrate?.(8);
  } catch {
    // no haptics here
  }
}

export type TouchPointer = { id: number; x: number; y: number };
export const pointerOf = (event: ReactPointerEvent | PointerEvent): TouchPointer => ({ id: event.pointerId, x: event.clientX, y: event.clientY });
