/**
 * PanSlider Component
 *
 * Compact horizontal pan slider for track stereo positioning.
 * Range: -1 (left) to +1 (right), 0 = center.
 * No text label - tooltip only.
 */

import { storeSoon, type StoreSoon } from '../store-soon';
import React, { useCallback, useState, useRef, useEffect } from 'react';

interface PanSliderProps {
  /** Pan value from -1 (left) to 1 (right), 0 = center */
  value: number;
  /** Called when pan changes (debounced) */
  onChange: (value: number) => void;
  /** Disable the slider */
  disabled?: boolean;
  /** Additional CSS classes */
  className?: string;
  /** What a screen reader calls it, for example "Pan of Lead" (default "Pan"). */
  label?: string;
}

/**
 * Convert pan value (-1 to 1) to display string
 */
export function toPanDisplay(value: number): string {
  if (Math.abs(value) < 0.02) {
    return 'Center';
  }
  const percent = Math.abs(Math.round(value * 100));
  return value < 0 ? `L${percent}` : `R${percent}`;
}

/**
 * Compact pan readout for narrow mobile mixer cells ("C", "L50", "R50").
 */
export function toCompactPanLabel(value: number): string {
  if (Math.abs(value) < 0.02) {
    return 'C';
  }
  const percent = Math.abs(Math.round(value * 100));
  return value < 0 ? `L${percent}` : `R${percent}`;
}

/**
 * Debounce helper for pan changes
 */
function useDebouncedCallback<T extends (...args: never[]) => void>(
  callback: T,
  delay: number
): T {
  const waiting = useRef<StoreSoon | null>(null);
  const callbackRef = useRef(callback);

  useEffect(() => {
    callbackRef.current = callback;
  }, [callback]);

  const debouncedCallback = useCallback(
    (...args: Parameters<T>) => {
      waiting.current?.drop();
      waiting.current = storeSoon(() => {
        callbackRef.current(...args);
      }, delay);
    },
    [delay]
  ) as T;

  useEffect(() => {
    return () => waiting.current?.now(); // the last value is stored, not dropped, when the slider goes
  }, []);

  return debouncedCallback;
}

export const PanSlider: React.FC<PanSliderProps> = ({
  value,
  onChange,
  disabled = false,
  className = '',
  label = 'Pan',
}) => {
  // Local state for immediate visual feedback
  const [localValue, setLocalValue] = useState(value);
  const [isDragging, setIsDragging] = useState(false);
  const changedDuringDragRef = useRef(false);

  // Sync local value with prop when not dragging
  useEffect(() => {
    if (!isDragging) {
      setLocalValue(value);
    }
  }, [value, isDragging]);

  // Debounced onChange to prevent IPC spam
  const debouncedOnChange = useDebouncedCallback(onChange, 50);

  const handleChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      changedDuringDragRef.current = true;
      const newValue = parseFloat(e.target.value);
      setLocalValue(newValue);
      debouncedOnChange(newValue);
    },
    [debouncedOnChange]
  );

  const handleMouseDown = useCallback(() => {
    changedDuringDragRef.current = false;
    setIsDragging(true);
  }, []);

  const handleMouseUp = useCallback(() => {
    setIsDragging(false);
    // Only commit on release when the slider value actually changed (avoids
    // spurious updates when a touch scroll brushes past the control).
    if (changedDuringDragRef.current) {
      changedDuringDragRef.current = false;
      onChange(localValue);
    }
  }, [localValue, onChange]);

  // Double-click to reset to center
  const handleDoubleClick = useCallback(() => {
    changedDuringDragRef.current = false;
    setLocalValue(0);
    onChange(0);
  }, [onChange]);

  return (
    <div
      className={`h-3.5 flex items-center touch-pan-y ${className}`}
      title={`Pan: ${toPanDisplay(localValue)}`}
    >
      <input
        type="range"
        min="-1"
        max="1"
        step="0.01"
        value={localValue}
        aria-label={label}
        aria-valuetext={toPanDisplay(localValue)}
        onChange={handleChange}
        onMouseDown={handleMouseDown}
        onMouseUp={handleMouseUp}
        onTouchStart={handleMouseDown}
        onTouchEnd={handleMouseUp}
        onDoubleClick={handleDoubleClick}
        disabled={disabled}
        className={`
          w-full h-1.5 rounded-full appearance-none cursor-pointer
          bg-sas-border
          disabled:opacity-50 disabled:cursor-not-allowed
          [&::-webkit-slider-thumb]:appearance-none
          [&::-webkit-slider-thumb]:w-3
          [&::-webkit-slider-thumb]:h-3
          [&::-webkit-slider-thumb]:rounded-full
          [&::-webkit-slider-thumb]:bg-sas-accent
          [&::-webkit-slider-thumb]:cursor-pointer
          [&::-webkit-slider-thumb]:transition-transform
          [&::-webkit-slider-thumb]:hover:scale-110
          [&::-moz-range-thumb]:w-3
          [&::-moz-range-thumb]:h-3
          [&::-moz-range-thumb]:rounded-full
          [&::-moz-range-thumb]:bg-sas-accent
          [&::-moz-range-thumb]:border-0
          [&::-moz-range-thumb]:cursor-pointer
        `}
      />
    </div>
  );
};

export default PanSlider;
