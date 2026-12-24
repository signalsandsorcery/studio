/**
 * Ctrl (⌘) + wheel in the piano roll: time is stretched about the beat under the pointer, as in the Arranger, never
 * below the width that shows the whole clip; the page is not zoomed; notes still land where they are clicked.
 */
import React from 'react';
import { createEvent, fireEvent, render, screen } from '@testing-library/react';
import { GUTTER_W, PianoRollEditor, PX_PER_BEAT } from '@signalsandsorcery/plugin-sdk';

// jsdom has no PointerEvent; without one a press has no place.
if (typeof window.PointerEvent === 'undefined') {
  (window as unknown as { PointerEvent: unknown }).PointerEvent = class extends MouseEvent {};
}

const VIEW = 400 + GUTTER_W;
let width: jest.SpyInstance;
beforeEach(() => { width = jest.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(VIEW); });
afterEach(() => width.mockRestore());

const onChange = jest.fn();
const show = (bars: number): void => {
  onChange.mockReset();
  render(<PianoRollEditor bars={bars} bpm={120} notes={[]} onChange={onChange} />);
};
const pxPerBeat = (bars: number): number => parseFloat(screen.getByTestId('sdk-pr-grid').style.width) / (bars * 4);
const wheel = (init: WheelEventInit): Event => {
  const event = createEvent.wheel(screen.getByTestId('sdk-pr-grid'), { bubbles: true, cancelable: true, ...init });
  fireEvent(screen.getByTestId('sdk-pr-grid'), event);
  return event;
};

it.each([{ ctrlKey: true }, { metaKey: true }])('a notch up makes the beats wider, a notch down as before: %o', (held) => {
  show(4); // 16 beats fill 400 px
  expect(pxPerBeat(4)).toBeCloseTo(25);
  expect(wheel({ deltaY: -100, ...held }).defaultPrevented).toBe(true);
  expect(pxPerBeat(4)).toBeCloseTo(25 * 1.15);
  wheel({ deltaY: 100, ...held });
  expect(pxPerBeat(4)).toBeCloseTo(25);
  wheel({ deltaY: 100, ...held });
  expect(pxPerBeat(4)).toBeCloseTo(25); // all of it is in view already
});

it('the beat under the pointer stays there', () => {
  show(32);
  const scroll = screen.getByTestId('sdk-pr-scroll');
  scroll.scrollLeft = 1000;
  const x = 228;
  const under = (): number => (scroll.scrollLeft + x - GUTTER_W) / pxPerBeat(32);
  const beat = under();
  for (let i = 0; i < 4; i += 1) wheel({ deltaY: -100, ctrlKey: true, clientX: x });
  expect(pxPerBeat(32)).toBeCloseTo(PX_PER_BEAT * 1.15 ** 4);
  expect(under()).toBeCloseTo(beat);
});

it('a long clip can be drawn narrower until all of it is in view, no further; and wider only so far', () => {
  show(32); // 128 beats, 24 px each at least
  for (let i = 0; i < 40; i += 1) wheel({ deltaY: 100, ctrlKey: true });
  expect(pxPerBeat(32)).toBeCloseTo(400 / 128);
  for (let i = 0; i < 80; i += 1) wheel({ deltaY: -100, ctrlKey: true });
  expect(pxPerBeat(32)).toBeCloseTo(PX_PER_BEAT * 16);
});

it('a note lands on the beat that is clicked in a zoomed grid', () => {
  show(4);
  for (let i = 0; i < 5; i += 1) wheel({ deltaY: -100, ctrlKey: true });
  const x = 3 * pxPerBeat(4);
  const grid = screen.getByTestId('sdk-pr-grid');
  fireEvent.pointerDown(grid, { clientX: x, clientY: 5 });
  fireEvent.pointerUp(grid, { clientX: x, clientY: 5 });
  expect(onChange.mock.calls[0][0][0]).toMatchObject({ startBeat: 3 });
});

it('a pinch on a trackpad stretches by as much as the fingers moved', () => {
  show(4);
  for (let i = 0; i < 10; i += 1) wheel({ deltaY: -2, ctrlKey: true });
  expect(pxPerBeat(4)).toBeCloseTo(25 * Math.exp(0.2));
});

it('a wheel without the key scrolls as ever', () => {
  show(4);
  expect(wheel({ deltaY: -100 }).defaultPrevented).toBe(false);
  expect(pxPerBeat(4)).toBeCloseTo(25);
});
