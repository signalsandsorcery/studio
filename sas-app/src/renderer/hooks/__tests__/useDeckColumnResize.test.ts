import { renderHook, act } from '@testing-library/react';
import {
  COLLAPSED_STRIP_PX,
  MIN_OPEN_PERCENT,
  SNAP_PERCENT,
  useDeckColumnResize,
  type RowSizes,
} from '../useDeckColumnResize';

/** Helper: assert sizes sum to ~100 */
function expectSizesSum(sizes: RowSizes): void {
  expect(sizes.top + sizes.bottom).toBeCloseTo(100, 0);
}

type Hook = ReturnType<typeof useDeckColumnResize>;

/** A 1000 px container, so 10 px = 1 %. */
function withContainer(result: { current: Hook }): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (result.current.containerRef as any).current = { getBoundingClientRect: () => ({ height: 1000 }) } as HTMLDivElement;
}

function drag(result: { current: Hook }, fromY: number, toY: number): void {
  act(() => {
    result.current.startDrag('top-bottom', { clientY: fromY, preventDefault: jest.fn() } as unknown as React.MouseEvent);
  });
  act(() => {
    document.dispatchEvent(new MouseEvent('mousemove', { clientY: toY }));
  });
  act(() => {
    document.dispatchEvent(new MouseEvent('mouseup'));
  });
}

describe('useDeckColumnResize', () => {
  // ─── Initial state ─────────────────────────────────────────────────

  it('starts in the compose layout: 80/20, nothing folded, not dragging', () => {
    const { result } = renderHook(() => useDeckColumnResize({ initialCollapsed: null }));
    expect(result.current.sizes).toEqual({ top: 80, bottom: 20 });
    expect(result.current.collapsed).toBeNull();
    expect(result.current.isDragging).toBe(false);
    expectSizesSum(result.current.sizes);
    expect(result.current.rowStyle('top')).toEqual({ height: '80%' });
    expect(result.current.rowStyle('bottom')).toEqual({ height: '20%' });
  });

  it('D-505: a fresh window starts with the arranger fully closed; Arrange (or its toggle) reopens it', () => {
    const { result } = renderHook(() => useDeckColumnResize());
    expect(result.current.collapsed).toBe('bottom');
    expect(result.current.rowStyle('bottom')).toEqual({ height: `${COLLAPSED_STRIP_PX}px`, flex: '0 0 auto' });
    expect(result.current.rowStyle('top')).toEqual({ flex: '1 1 0%' });
    act(() => result.current.applyMode(true));
    expect(result.current.collapsed).toBeNull();
    act(() => result.current.toggleCollapse('bottom'));
    expect(result.current.collapsed).toBe('bottom');
    act(() => result.current.openRow('bottom'));
    expect(result.current.collapsed).toBeNull();
  });

  // ─── Collapse (S-095) ─────────────────────────────────────────────

  it('folding a row makes it a strip and gives the other the rest; the toggle reopens it at its last open size', () => {
    const { result } = renderHook(() => useDeckColumnResize({ initialCollapsed: null }));
    act(() => result.current.toggleCollapse('top'));
    expect(result.current.collapsed).toBe('top');
    expect(result.current.rowStyle('top')).toEqual({ height: `${COLLAPSED_STRIP_PX}px`, flex: '0 0 auto' });
    expect(result.current.rowStyle('bottom')).toEqual({ flex: '1 1 0%' });

    act(() => result.current.toggleCollapse('top'));
    expect(result.current.collapsed).toBeNull();
    expect(result.current.sizes).toEqual({ top: 80, bottom: 20 }); // the split it had
    expect(result.current.rowStyle('top')).toEqual({ height: '80%' });
  });

  it('only one row folds at a time: folding one while the other is folded reopens the other', () => {
    const { result } = renderHook(() => useDeckColumnResize({ initialCollapsed: null }));
    act(() => result.current.toggleCollapse('bottom'));
    expect(result.current.collapsed).toBe('bottom');
    act(() => result.current.toggleCollapse('top'));
    expect(result.current.collapsed).toBe('top');
    expect(result.current.rowStyle('bottom')).toEqual({ flex: '1 1 0%' });
  });

  it('openRow reopens only a folded row (a no-op otherwise)', () => {
    const { result } = renderHook(() => useDeckColumnResize({ initialCollapsed: null }));
    act(() => result.current.openRow('bottom'));
    expect(result.current.collapsed).toBeNull();
    act(() => result.current.toggleCollapse('top'));
    act(() => result.current.openRow('bottom'));
    expect(result.current.collapsed).toBe('top'); // the arranger was open already
    act(() => result.current.openRow('top'));
    expect(result.current.collapsed).toBeNull();
  });

  // ─── Modes ────────────────────────────────────────────────────────

  it('setLayout sizes the open split for a mode and never undoes a fold', () => {
    const { result } = renderHook(() => useDeckColumnResize({ initialCollapsed: null }));
    act(() => result.current.toggleCollapse('top'));
    act(() => result.current.setLayout('arrange'));
    expect(result.current.sizes).toEqual({ top: 40, bottom: 60 });
    expect(result.current.collapsed).toBe('top');
    act(() => result.current.setLayout('compose'));
    expect(result.current.sizes).toEqual({ top: 80, bottom: 20 });
    expect(result.current.collapsed).toBe('top');
  });

  it('applyMode: Arrange reopens a folded arranger (40/60); compose keeps a fold; a folded composer stays folded in arrange', () => {
    const { result } = renderHook(() => useDeckColumnResize({ initialCollapsed: null }));
    act(() => result.current.toggleCollapse('bottom'));
    act(() => result.current.applyMode(true));
    expect(result.current.collapsed).toBeNull();
    expect(result.current.sizes).toEqual({ top: 40, bottom: 60 });

    act(() => result.current.toggleCollapse('bottom'));
    act(() => result.current.applyMode(false));
    expect(result.current.collapsed).toBe('bottom'); // leaving arrange respects the fold
    expect(result.current.sizes).toEqual({ top: 80, bottom: 20 });

    act(() => result.current.toggleCollapse('top'));
    act(() => result.current.applyMode(true));
    expect(result.current.collapsed).toBe('top'); // Arrange needs the arranger, not the composer
  });

  // ─── Drag ─────────────────────────────────────────────────────────

  it('a drag follows the pointer, never below an open row minimum', () => {
    const { result } = renderHook(() => useDeckColumnResize({ initialCollapsed: null }));
    withContainer(result);
    drag(result, 800, 500); // 80 % → 50 %
    expect(result.current.sizes.top).toBeCloseTo(50, 5);
    expectSizesSum(result.current.sizes);
    drag(result, 500, 400); // 50 → 40
    expect(result.current.sizes.top).toBeCloseTo(40, 5);
    // Toward the edge but outside the snap zone: clamped to the open minimum.
    drag(result, 400, 10 * (SNAP_PERCENT + 1)); // 40 → 6 %
    expect(result.current.collapsed).toBeNull();
    expect(result.current.sizes.top).toBe(MIN_OPEN_PERCENT);
  });

  it('dragging a row to within the snap zone folds it; the toggle then reopens it at its last open size', () => {
    const { result } = renderHook(() => useDeckColumnResize({ initialCollapsed: null }));
    withContainer(result);
    drag(result, 800, 600); // open at 60/40
    drag(result, 600, 980); // the arranger into the bottom 5 %
    expect(result.current.collapsed).toBe('bottom');
    expect(result.current.sizes).toEqual({ top: 60, bottom: 40 }); // the last open split is kept
    act(() => result.current.toggleCollapse('bottom'));
    expect(result.current.collapsed).toBeNull();
    expect(result.current.sizes).toEqual({ top: 60, bottom: 40 });

    drag(result, 600, 20); // the composer into the top 5 %
    expect(result.current.collapsed).toBe('top');
  });

  it('dragging out of a fold reopens the row at the pointer', () => {
    const { result } = renderHook(() => useDeckColumnResize({ initialCollapsed: null }));
    withContainer(result);
    act(() => result.current.toggleCollapse('top'));
    drag(result, 0, 300); // from the top edge down to 30 %
    expect(result.current.collapsed).toBeNull();
    expect(result.current.sizes.top).toBeCloseTo(30, 5);
    expect(result.current.isDragging).toBe(false);
  });

  // ─── Keyboard ─────────────────────────────────────────────────────

  it('nudge up: reopen a folded arranger, else fold the composer; nudge down mirrors it', () => {
    const { result } = renderHook(() => useDeckColumnResize({ initialCollapsed: null }));
    act(() => result.current.nudge('up'));
    expect(result.current.collapsed).toBe('top');
    act(() => result.current.nudge('down'));
    expect(result.current.collapsed).toBeNull();
    act(() => result.current.nudge('down'));
    expect(result.current.collapsed).toBe('bottom');
    act(() => result.current.nudge('up'));
    expect(result.current.collapsed).toBeNull();
  });

  // ─── No persistence (a fold lasts the session) ────────────────────

  it('never reads or writes localStorage', () => {
    const getItemSpy = jest.spyOn(Storage.prototype, 'getItem');
    const setItemSpy = jest.spyOn(Storage.prototype, 'setItem');
    const { result } = renderHook(() => useDeckColumnResize({ initialCollapsed: null }));
    act(() => result.current.toggleCollapse('top'));
    act(() => result.current.applyMode(true));
    act(() => result.current.nudge('down'));
    expect(getItemSpy).not.toHaveBeenCalled();
    expect(setItemSpy).not.toHaveBeenCalled();
    getItemSpy.mockRestore();
    setItemSpy.mockRestore();
  });

  it('the actions are stable across renders', () => {
    const { result, rerender } = renderHook(() => useDeckColumnResize({ initialCollapsed: null }));
    const first = result.current;
    rerender();
    for (const k of ['startDrag', 'toggleCollapse', 'openRow', 'setLayout', 'applyMode', 'nudge'] as const) {
      expect(result.current[k]).toBe(first[k]);
    }
  });
});
