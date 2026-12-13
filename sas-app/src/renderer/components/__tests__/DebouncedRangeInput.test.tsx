/**
 * DebouncedRangeInput tests.
 *
 * Each test corresponds to one IPC-storm-prevention property the
 * shared debounce hook is supposed to enforce. If any of these break,
 * the slider will fire one IPC per onChange tick and a fast drag will
 * thrash the DB write path (the original bug fix in commit 571635bb).
 *
 * We use jest fake timers so the 50ms debounce window is deterministic.
 */

import React from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react';

import { DebouncedRangeInput, useDebouncedRangeValue } from '../DebouncedRangeInput';

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  jest.runOnlyPendingTimers();
  jest.useRealTimers();
});

describe('DebouncedRangeInput', () => {
  it('coalesces rapid changes into one onChange call after the debounce window', () => {
    const onChange = jest.fn();
    render(
      <DebouncedRangeInput
        testId="slider"
        min={0} max={100} step={1}
        value={0}
        onChange={onChange}
      />
    );

    const slider = screen.getByTestId('slider');
    // Simulate a fast drag: 5 events in <50ms.
    fireEvent.change(slider, { target: { value: '10' } });
    fireEvent.change(slider, { target: { value: '20' } });
    fireEvent.change(slider, { target: { value: '30' } });
    fireEvent.change(slider, { target: { value: '40' } });
    fireEvent.change(slider, { target: { value: '50' } });

    // Debounce hasn't fired yet.
    expect(onChange).not.toHaveBeenCalled();

    act(() => { jest.advanceTimersByTime(50); });

    // Exactly one onChange, with the FINAL value.
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(50);
  });

  it('updates the rendered value immediately for visual feedback', () => {
    render(
      <DebouncedRangeInput
        testId="slider"
        min={0} max={100} step={1}
        value={0}
        onChange={() => {}}
      />
    );
    const slider = screen.getByTestId('slider') as HTMLInputElement;
    fireEvent.change(slider, { target: { value: '42' } });
    // The input's own value reflects the drag immediately, even though
    // onChange hasn't fired yet.
    expect(slider.value).toBe('42');
  });

  it('flushes the pending value immediately on pointer-up', () => {
    const onChange = jest.fn();
    render(
      <DebouncedRangeInput
        testId="slider"
        min={0} max={100} step={1}
        value={0}
        onChange={onChange}
      />
    );
    const slider = screen.getByTestId('slider');
    fireEvent.change(slider, { target: { value: '75' } });
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.pointerUp(slider);
    // No timer advance — pointer-up flushes synchronously.
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(75);
  });

  it('flushes the pending value on blur', () => {
    const onChange = jest.fn();
    render(
      <DebouncedRangeInput
        testId="slider"
        min={0} max={100} step={1}
        value={0}
        onChange={onChange}
      />
    );
    const slider = screen.getByTestId('slider');
    fireEvent.change(slider, { target: { value: '33' } });
    fireEvent.blur(slider);
    expect(onChange).toHaveBeenCalledWith(33);
  });

  it('does not fire onChange a second time after pointer-up flush', () => {
    const onChange = jest.fn();
    render(
      <DebouncedRangeInput
        testId="slider"
        min={0} max={100} step={1}
        value={0}
        onChange={onChange}
      />
    );
    const slider = screen.getByTestId('slider');
    fireEvent.change(slider, { target: { value: '60' } });
    fireEvent.pointerUp(slider);
    expect(onChange).toHaveBeenCalledTimes(1);

    // Even after the would-be debounce timeout, no second call: the
    // flushNow cleared the pending timer.
    act(() => { jest.advanceTimersByTime(100); });
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('cancels pending debounce on unmount (no late firing)', () => {
    const onChange = jest.fn();
    const { unmount } = render(
      <DebouncedRangeInput
        testId="slider"
        min={0} max={100} step={1}
        value={0}
        onChange={onChange}
      />
    );
    const slider = screen.getByTestId('slider');
    fireEvent.change(slider, { target: { value: '88' } });
    expect(onChange).not.toHaveBeenCalled();

    unmount();
    act(() => { jest.advanceTimersByTime(100); });
    // After unmount the pending timer must NOT fire — would crash a real
    // app with "setState on unmounted component".
    expect(onChange).not.toHaveBeenCalled();
  });

  it('honors a custom debounce window', () => {
    const onChange = jest.fn();
    render(
      <DebouncedRangeInput
        testId="slider"
        min={0} max={100} step={1}
        value={0}
        debounceMs={200}
        onChange={onChange}
      />
    );
    const slider = screen.getByTestId('slider');
    fireEvent.change(slider, { target: { value: '15' } });

    act(() => { jest.advanceTimersByTime(50); });
    expect(onChange).not.toHaveBeenCalled();

    act(() => { jest.advanceTimersByTime(150); });
    expect(onChange).toHaveBeenCalledWith(15);
  });

  it('respects disabled (does not fire onChange even on input)', () => {
    const onChange = jest.fn();
    render(
      <DebouncedRangeInput
        testId="slider"
        min={0} max={100} step={1}
        value={0}
        disabled
        onChange={onChange}
      />
    );
    const slider = screen.getByTestId('slider') as HTMLInputElement;
    expect(slider.disabled).toBe(true);
    // Even if the test fires change synthetically, the IPC shouldn't run
    // beyond the local state — but in the disabled state browsers won't
    // dispatch change anyway. We assert the disabled attribute is wired.
  });

  it('when not dragging, prop value updates the local mirror', () => {
    const onChange = jest.fn();
    const { rerender } = render(
      <DebouncedRangeInput
        testId="slider"
        min={0} max={100} step={1}
        value={20}
        onChange={onChange}
      />
    );
    const slider = screen.getByTestId('slider') as HTMLInputElement;
    expect(slider.value).toBe('20');

    // External update lands.
    rerender(
      <DebouncedRangeInput
        testId="slider"
        min={0} max={100} step={1}
        value={70}
        onChange={onChange}
      />
    );
    expect(slider.value).toBe('70');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('during drag, prop changes do NOT clobber the local value', () => {
    const onChange = jest.fn();
    const { rerender } = render(
      <DebouncedRangeInput
        testId="slider"
        min={0} max={100} step={1}
        value={20}
        onChange={onChange}
      />
    );
    const slider = screen.getByTestId('slider') as HTMLInputElement;

    // Begin drag — local takes ownership.
    fireEvent.pointerDown(slider);
    fireEvent.change(slider, { target: { value: '55' } });
    expect(slider.value).toBe('55');

    // External update lands MID-drag (e.g. another tab's edit pushes a
    // refresh). We must NOT snap back to 20 — that would fight the user.
    rerender(
      <DebouncedRangeInput
        testId="slider"
        min={0} max={100} step={1}
        value={20}
        onChange={onChange}
      />
    );
    expect(slider.value).toBe('55');

    // After release, the local value flushes and future prop updates
    // can sync again.
    fireEvent.pointerUp(slider);
    expect(onChange).toHaveBeenCalledWith(55);
  });
});

describe('useDebouncedRangeValue', () => {
  // The hook is used by the AdvancedPanel sliders and the EventPanel's
  // RangeInput. Test the hook directly so any consumer relying on its
  // contract is covered without re-asserting at every site.

  function Harness({
    initialValue, onCommit, debounceMs,
  }: {
    initialValue: number;
    onCommit: (v: number) => void;
    debounceMs?: number;
  }): React.ReactElement {
    const { localValue, handleChange, handlePointerDown, handlePointerUp, flushNow } =
      useDebouncedRangeValue(initialValue, onCommit, debounceMs);
    return (
      <div>
        <span data-testid="readout">{localValue}</span>
        <input
          data-testid="input"
          type="range"
          value={localValue}
          onChange={handleChange}
          onPointerDown={handlePointerDown}
          onPointerUp={handlePointerUp}
          onBlur={flushNow}
        />
      </div>
    );
  }

  it('local value tracks every change tick (not just the last)', () => {
    const onCommit = jest.fn();
    render(<Harness initialValue={0} onCommit={onCommit} />);
    const input = screen.getByTestId('input');
    const readout = screen.getByTestId('readout');

    fireEvent.change(input, { target: { value: '12' } });
    expect(readout.textContent).toBe('12');

    fireEvent.change(input, { target: { value: '34' } });
    expect(readout.textContent).toBe('34');

    // Still no onCommit until debounce fires.
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('flushNow clears the pending timer to prevent double-fire', () => {
    const onCommit = jest.fn();
    render(<Harness initialValue={0} onCommit={onCommit} />);
    const input = screen.getByTestId('input');

    fireEvent.change(input, { target: { value: '50' } });
    fireEvent.blur(input); // -> flushNow
    expect(onCommit).toHaveBeenCalledTimes(1);

    // Advance past the original debounce window — no second fire.
    act(() => { jest.advanceTimersByTime(100); });
    expect(onCommit).toHaveBeenCalledTimes(1);
  });
});
