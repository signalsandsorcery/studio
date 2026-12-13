/**
 * Pure loop-range math shared by the main-process scene-loop-range-service
 * and the SceneBarTrack bracket drag. Tested here because jsdom's zero-size
 * getBoundingClientRect makes the DOM drag itself untestable — the pure
 * helpers ARE the behavior (same trade as the piano-roll's
 * resizeNoteDuration).
 */

import {
  normalizeLoopRange,
  clampLoopRangeForDrag,
  barFromClientX,
} from '../scene-loop-range';

describe('normalizeLoopRange', () => {
  it('accepts a plain sub-range', () => {
    expect(normalizeLoopRange(1, 2, 16)).toEqual({
      kind: 'range',
      range: { startBar: 1, endBar: 2 },
    });
  });

  it('normalizes a full-scene range to "full" (single representation of no-sub-loop)', () => {
    expect(normalizeLoopRange(0, 16, 16)).toEqual({ kind: 'full' });
    expect(normalizeLoopRange(0, 4, 4)).toEqual({ kind: 'full' });
  });

  it('rejects zero/negative-width windows', () => {
    expect(normalizeLoopRange(2, 2, 16).kind).toBe('invalid');
    expect(normalizeLoopRange(3, 2, 16).kind).toBe('invalid');
  });

  it('rejects out-of-scene bounds', () => {
    expect(normalizeLoopRange(-1, 2, 16).kind).toBe('invalid');
    expect(normalizeLoopRange(0, 17, 16).kind).toBe('invalid');
    expect(normalizeLoopRange(15, 17, 16).kind).toBe('invalid');
  });

  it('rejects non-integers and bad sceneBars', () => {
    expect(normalizeLoopRange(0.5, 2, 16).kind).toBe('invalid');
    expect(normalizeLoopRange(0, 1.5, 16).kind).toBe('invalid');
    expect(normalizeLoopRange(0, 1, 0).kind).toBe('invalid');
    expect(normalizeLoopRange(0, 1, NaN).kind).toBe('invalid');
  });

  it('accepts the boundary windows (first bar, last bar, 1-bar scene edge)', () => {
    expect(normalizeLoopRange(0, 1, 16)).toEqual({
      kind: 'range',
      range: { startBar: 0, endBar: 1 },
    });
    expect(normalizeLoopRange(15, 16, 16)).toEqual({
      kind: 'range',
      range: { startBar: 15, endBar: 16 },
    });
  });
});

describe('clampLoopRangeForDrag', () => {
  it('passes a valid sub-range through', () => {
    expect(clampLoopRangeForDrag(1, 2, 16)).toEqual({ startBar: 1, endBar: 2 });
  });

  it('returns null for the full scene (cleared)', () => {
    expect(clampLoopRangeForDrag(0, 16, 16)).toBeNull();
  });

  it('pins the moving handle to a >=1-bar window instead of erroring', () => {
    // end dragged onto/behind start
    expect(clampLoopRangeForDrag(3, 3, 16)).toEqual({ startBar: 3, endBar: 4 });
    expect(clampLoopRangeForDrag(3, 1, 16)).toEqual({ startBar: 3, endBar: 4 });
  });

  it('clamps to the scene bounds', () => {
    expect(clampLoopRangeForDrag(-5, 2, 16)).toEqual({ startBar: 0, endBar: 2 });
    expect(clampLoopRangeForDrag(14, 99, 16)).toEqual({ startBar: 14, endBar: 16 });
    // start pushed past the end of the scene pins to the last bar
    expect(clampLoopRangeForDrag(99, 99, 16)).toEqual({ startBar: 15, endBar: 16 });
  });

  it('rounds fractional drag positions to whole bars', () => {
    expect(clampLoopRangeForDrag(1.4, 2.6, 16)).toEqual({ startBar: 1, endBar: 3 });
  });

  it('degrades to null on a bad sceneBars', () => {
    expect(clampLoopRangeForDrag(0, 1, 0)).toBeNull();
  });
});

describe('barFromClientX', () => {
  it('maps track positions to the nearest bar boundary', () => {
    // 160px track, 16 bars → 10px per bar
    expect(barFromClientX(0, 0, 160, 16)).toBe(0);
    expect(barFromClientX(10, 0, 160, 16)).toBe(1);
    expect(barFromClientX(14, 0, 160, 16)).toBe(1); // rounds to nearest
    expect(barFromClientX(16, 0, 160, 16)).toBe(2);
    expect(barFromClientX(160, 0, 160, 16)).toBe(16);
  });

  it('clamps outside the track', () => {
    expect(barFromClientX(-50, 0, 160, 16)).toBe(0);
    expect(barFromClientX(500, 0, 160, 16)).toBe(16);
  });

  it('respects a non-zero rect left', () => {
    expect(barFromClientX(120, 100, 160, 16)).toBe(2);
  });

  it('degrades safely on jsdom zero-width rects (no NaN)', () => {
    expect(barFromClientX(50, 0, 0, 16)).toBe(16); // clamped, never NaN
    expect(Number.isNaN(barFromClientX(0, 0, 0, 16))).toBe(false);
  });
});
