/**
 * DebouncedRangeInput
 *
 * Reusable range slider with local state + debounced onChange + flush-on-
 * release. Used by every transition-editor slider that maps to an IPC
 * roundtrip (volume, fades, stutter, drum crossfade, fill fades).
 *
 * Why: each onChange tick fires an IPC (`transition:update*`) → DB write
 * + edit_version bump + plan-edited broadcast + refreshPlanAndDirty. A
 * fast drag (e.g. 60 events in 500ms) without coalescing thrashes the
 * pipeline. This component:
 *   - Uses local state so the readout updates instantly during drag.
 *   - Coalesces IPCs with a 50ms debounce (same window as VolumeSlider).
 *   - Flushes pending value immediately on pointer-up / blur so the
 *     final commit isn't delayed by the debounce timer.
 *   - Re-syncs from the prop value when NOT dragging (e.g. when the
 *     parent's refreshPlanAndDirty lands a fresh plan after another
 *     edit).
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';

export interface DebouncedRangeInputProps {
  testId: string;
  min: number;
  max: number;
  step: number;
  value: number;
  disabled?: boolean;
  /** Optional CSS class for the <input> element. */
  className?: string;
  /** Debounce window in ms. Defaults to 50ms (matches VolumeSlider). */
  debounceMs?: number;
  /** Called with the slider's value, debounced during drag, flushed on release. */
  onChange: (v: number) => void;
}

export const DebouncedRangeInput: React.FC<DebouncedRangeInputProps> = ({
  testId, min, max, step, value, disabled = false, className = '',
  debounceMs = 50, onChange,
}) => {
  const clamped = Math.min(Math.max(value, min), max);
  const [localValue, setLocalValue] = useState(clamped);
  const isDraggingRef = useRef(false);
  const timeoutRef = useRef<NodeJS.Timeout | null>(null);
  const onChangeRef = useRef(onChange);

  useEffect(() => { onChangeRef.current = onChange; }, [onChange]);

  // Sync local with prop when NOT dragging (avoid fighting the user's input).
  useEffect(() => {
    if (!isDraggingRef.current) setLocalValue(clamped);
  }, [clamped]);

  useEffect(() => () => {
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
  }, []);

  const handleChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const v = Number(e.target.value);
    setLocalValue(v);
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    timeoutRef.current = setTimeout(() => {
      onChangeRef.current(v);
      timeoutRef.current = null;
    }, debounceMs);
  }, [debounceMs]);

  const flushNow = useCallback(() => {
    if (timeoutRef.current) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
      onChangeRef.current(localValue);
    }
  }, [localValue]);

  const handlePointerDown = useCallback(() => {
    isDraggingRef.current = true;
  }, []);

  const handlePointerUp = useCallback(() => {
    isDraggingRef.current = false;
    flushNow();
  }, [flushNow]);

  return (
    <input
      type="range"
      data-testid={testId}
      min={min}
      max={max}
      step={step}
      value={localValue}
      disabled={disabled}
      onChange={handleChange}
      onPointerDown={handlePointerDown}
      onPointerUp={handlePointerUp}
      onBlur={flushNow}
      className={className}
    />
  );
};

/**
 * Companion hook that exposes the same local-value behavior to callers
 * who already render their own <input> (e.g. for a complex layout that
 * doesn't fit the bare-input shape above). Returns the local value to
 * display + the change handler bound to the same debounce/flush rules.
 */
export function useDebouncedRangeValue(
  value: number,
  onChange: (v: number) => void,
  debounceMs = 50,
): {
  localValue: number;
  handleChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  handlePointerDown: () => void;
  handlePointerUp: () => void;
  flushNow: () => void;
} {
  const [localValue, setLocalValue] = useState(value);
  const isDraggingRef = useRef(false);
  const timeoutRef = useRef<NodeJS.Timeout | null>(null);
  const onChangeRef = useRef(onChange);

  useEffect(() => { onChangeRef.current = onChange; }, [onChange]);

  useEffect(() => {
    if (!isDraggingRef.current) setLocalValue(value);
  }, [value]);

  useEffect(() => () => {
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
  }, []);

  const handleChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const v = Number(e.target.value);
    setLocalValue(v);
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    timeoutRef.current = setTimeout(() => {
      onChangeRef.current(v);
      timeoutRef.current = null;
    }, debounceMs);
  }, [debounceMs]);

  const flushNow = useCallback(() => {
    if (timeoutRef.current) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
      onChangeRef.current(localValue);
    }
  }, [localValue]);

  const handlePointerDown = useCallback(() => {
    isDraggingRef.current = true;
  }, []);

  const handlePointerUp = useCallback(() => {
    isDraggingRef.current = false;
    flushNow();
  }, [flushNow]);

  return { localValue, handleChange, handlePointerDown, handlePointerUp, flushNow };
}
