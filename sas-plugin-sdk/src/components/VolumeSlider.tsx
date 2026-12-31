/**
 * VolumeSlider Component
 *
 * Compact horizontal volume slider for track volume control.
 * Uses native HTML range input with custom styling.
 */

import React, { useCallback, useState, useRef, useEffect } from 'react';
import { sliderToDb } from '../utils/volume-conversion';
import { storeSoon, type StoreSoon } from '../store-soon';

interface VolumeSliderProps {
  /** Volume value from 0 to 1 */
  value: number;
  /** Called when volume changes (debounced) */
  onChange: (value: number) => void;
  /** Disable the slider */
  disabled?: boolean;
  /** Additional CSS classes */
  className?: string;
  /** What a screen reader calls it, for example "Volume of Lead" (default "Volume"). */
  label?: string;
}

/**
 * Format slider value as dB for tooltip display
 */
function formatDb(value: number): string {
  const db = sliderToDb(value);
  if (db <= -60) return '-∞ dB';
  const sign = db >= 0 ? '+' : '';
  return `${sign}${db.toFixed(1)} dB`;
}

/**
 * Debounce helper for volume changes
 */
function useDebouncedCallback<T extends (...args: never[]) => void>(
  callback: T,
  delay: number
): T {
  const waiting = useRef<StoreSoon | null>(null);
  const callbackRef = useRef(callback);

  // Update callback ref when callback changes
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

  // The last value is stored, not dropped, when the slider goes.
  useEffect(() => {
    return () => waiting.current?.now();
  }, []);

  return debouncedCallback;
}

export const VolumeSlider: React.FC<VolumeSliderProps> = ({
  value,
  onChange,
  disabled = false,
  className = '',
  label = 'Volume',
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

  const pct = Math.round(Math.max(0, Math.min(1, localValue)) * 100);

  return (
    <div
      // h-3 must match the thumb size below: the 12px thumb overhangs the 6px
      // track, and without this height it paints under siblings stacked
      // beneath the slider (e.g. the bus meters in PanelMasterStrip).
      className={`h-3 flex items-center touch-pan-y ${className}`}
      title={`Volume: ${formatDb(localValue)}`}
    >
      <input
        type="range"
        min="0"
        max="1"
        step="0.01"
        value={localValue}
        aria-label={label}
        aria-valuetext={formatDb(localValue)}
        onChange={handleChange}
        onMouseDown={handleMouseDown}
        onMouseUp={handleMouseUp}
        onTouchStart={handleMouseDown}
        onTouchEnd={handleMouseUp}
        disabled={disabled}
        style={{
          background: `linear-gradient(to right, var(--sas-accent, #E0A958) 0%, var(--sas-accent, #E0A958) ${pct}%, #374151 ${pct}%, #374151 100%)`,
        }}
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

export default VolumeSlider;
