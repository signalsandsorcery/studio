/**
 * jsdom setup for the component tests.
 * - jsdom has no PointerEvent: shim it on MouseEvent (clientX/Y, buttons and
 *   modifier keys come through; pointerId/pointerType are added).
 * - jsdom has no canvas: getContext returns null (the components skip their
 *   paint), and the painters are tested against a recording context instead.
 */
import { afterEach } from 'vitest';
import { cleanup } from '@testing-library/react';

if (typeof window !== 'undefined' && typeof window.PointerEvent === 'undefined') {
  class PointerEventShim extends MouseEvent {
    readonly pointerId: number;
    readonly pointerType: string;
    readonly isPrimary: boolean;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 1;
      this.pointerType = init.pointerType ?? 'mouse';
      this.isPrimary = init.isPrimary ?? true;
    }
  }
  (window as unknown as { PointerEvent: typeof PointerEventShim }).PointerEvent = PointerEventShim;
  (globalThis as unknown as { PointerEvent: typeof PointerEventShim }).PointerEvent = PointerEventShim;
}

if (typeof HTMLCanvasElement !== 'undefined') {
  HTMLCanvasElement.prototype.getContext = (() => null) as unknown as HTMLCanvasElement['getContext'];
}

afterEach(() => cleanup());
