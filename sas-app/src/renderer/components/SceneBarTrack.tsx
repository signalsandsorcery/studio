/**
 * SceneBarTrack — the per-scene bar track (progress fill + bar tick markers),
 * extracted from the two previously-duplicated blocks in
 * VerticalSceneNavigator, now with optional draggable loop brackets.
 *
 * Loop brackets edit the scene's EPHEMERAL sub-loop window (loop markers):
 * two handles snapped to whole bars select bars [startBar, endBar) for
 * LOOP-A playback. Dragging both to the extremes (or double-clicking the
 * track) clears the window. The range math is the pure shared helpers in
 * shared/utils/scene-loop-range.ts — unit-tested there, because jsdom's
 * zero-size getBoundingClientRect makes the DOM drag itself untestable
 * (same trade the piano-roll made with resizeNoteDuration).
 *
 * Drag mechanics follow the stems plugin's TrimEditorDrawer idiom:
 * setPointerCapture on the grabbed element, anchored
 * {anchorClientX, anchorStartBar, anchorEndBar}, move/up/cancel handled on
 * the captured element. All pointer/click events inside an interactive track
 * stopPropagation so bracket edits never toggle the row's scene selection.
 */

import React, { useRef, useState, useCallback } from 'react';
import {
  barFromClientX,
  clampLoopRangeForDrag,
  type SceneLoopRange,
} from '../../shared/utils/scene-loop-range';

type DragMode = 'start' | 'end' | 'window';

interface DragState {
  mode: DragMode;
  anchorClientX: number;
  anchorStartBar: number;
  anchorEndBar: number;
}

export interface SceneBarTrackProps {
  /** Full scene length in bars. */
  bars: number;
  /** Playback progress across the FULL scene (0-1). */
  progress: number;
  /** Whether to render the progress fill (active/playing row only). */
  showProgress: boolean;
  /** Active sub-loop window; null = full-scene loop. */
  loopRange?: SceneLoopRange | null;
  /**
   * Present = the brackets are editable. Called with commit=false on every
   * drag move (optimistic parent state) and commit=true on drop/clear.
   */
  onLoopRangeChange?: (range: SceneLoopRange | null, commit: boolean) => void;
  testId?: string;
}

/** 1-based human label for a window: [1,2) → "bar 2", [2,5) → "bars 3–5". */
export function formatLoopRangeLabel(range: SceneLoopRange): string {
  const first = range.startBar + 1;
  const last = range.endBar;
  return first === last ? `bar ${first}` : `bars ${first}–${last}`;
}

export function SceneBarTrack({
  bars,
  progress,
  showProgress,
  loopRange = null,
  onLoopRangeChange,
  testId,
}: SceneBarTrackProps): React.ReactElement {
  const trackRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragState | null>(null);
  const [dragging, setDragging] = useState<boolean>(false);

  const interactive = !!onLoopRangeChange;
  const hasSubLoop = !!loopRange;
  const effStartBar = loopRange?.startBar ?? 0;
  const effEndBar = loopRange?.endBar ?? bars;
  const startPct = (effStartBar / bars) * 100;
  const endPct = (effEndBar / bars) * 100;

  const applyDrag = useCallback(
    (clientX: number, commit: boolean): void => {
      const drag = dragRef.current;
      if (!drag || !onLoopRangeChange) return;
      const rect = trackRef.current?.getBoundingClientRect();
      const rectLeft = rect?.left ?? 0;
      const rectWidth = rect?.width ?? 0;

      let next: SceneLoopRange | null;
      if (drag.mode === 'start') {
        const bar = barFromClientX(clientX, rectLeft, rectWidth, bars);
        next = clampLoopRangeForDrag(Math.min(bar, drag.anchorEndBar - 1), drag.anchorEndBar, bars);
      } else if (drag.mode === 'end') {
        const bar = barFromClientX(clientX, rectLeft, rectWidth, bars);
        next = clampLoopRangeForDrag(
          drag.anchorStartBar,
          Math.max(bar, drag.anchorStartBar + 1),
          bars
        );
      } else {
        const width = Math.max(1, rectWidth);
        const deltaBars = Math.round(((clientX - drag.anchorClientX) / width) * bars);
        const span = drag.anchorEndBar - drag.anchorStartBar;
        const start = Math.min(Math.max(drag.anchorStartBar + deltaBars, 0), bars - span);
        next = clampLoopRangeForDrag(start, start + span, bars);
      }
      onLoopRangeChange(next, commit);
    },
    [bars, onLoopRangeChange]
  );

  const beginDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>, mode: DragMode): void => {
      if (!onLoopRangeChange) return;
      e.stopPropagation();
      e.preventDefault();
      // Optional-chained: jsdom's PointerEvent shim has no pointer capture.
      (e.currentTarget as HTMLDivElement).setPointerCapture?.(e.pointerId);
      dragRef.current = {
        mode,
        anchorClientX: e.clientX,
        anchorStartBar: effStartBar,
        anchorEndBar: effEndBar,
      };
      setDragging(true);
    },
    [onLoopRangeChange, effStartBar, effEndBar]
  );

  const onDragMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>): void => {
      if (!dragRef.current) return;
      e.stopPropagation();
      applyDrag(e.clientX, false);
    },
    [applyDrag]
  );

  const endDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>): void => {
      if (!dragRef.current) return;
      e.stopPropagation();
      applyDrag(e.clientX, true);
      dragRef.current = null;
      setDragging(false);
    },
    [applyDrag]
  );

  const handleDoubleClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>): void => {
      if (!interactive) return;
      e.stopPropagation();
      if (hasSubLoop) onLoopRangeChange?.(null, true);
    },
    [interactive, hasSubLoop, onLoopRangeChange]
  );

  const stopRowEvents = useCallback(
    (e: React.SyntheticEvent): void => {
      if (interactive) e.stopPropagation();
    },
    [interactive]
  );

  const handleProps = (mode: DragMode): React.HTMLAttributes<HTMLDivElement> => ({
    onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => beginDrag(e, mode),
    onPointerMove: onDragMove,
    onPointerUp: endDrag,
    onPointerCancel: endDrag,
  });

  const bracketBase =
    'absolute top-[-2px] bottom-[-2px] w-[7px] -translate-x-1/2 rounded-[2px] cursor-ew-resize touch-none';
  const bracketColor = hasSubLoop
    ? 'bg-sas-accent'
    : 'bg-sas-muted/60 opacity-0 group-hover:opacity-100 transition-opacity';

  return (
    <div
      className="relative"
      data-testid={testId}
      onClick={stopRowEvents}
      onKeyDown={stopRowEvents}
      role="presentation"
    >
      <div
        ref={trackRef}
        className={`group relative w-full ${interactive ? 'h-2.5' : 'h-1.5'} bg-sas-panel-alt rounded-sm border border-sas-border`}
        onDoubleClick={handleDoubleClick}
        title={
          interactive
            ? hasSubLoop
              ? `Looping ${formatLoopRangeLabel({ startBar: effStartBar, endBar: effEndBar })} — drag brackets to adjust, double-click to clear`
              : 'Drag the loop brackets to loop part of this scene'
            : undefined
        }
      >
        <div className="absolute inset-0 overflow-hidden rounded-sm">
          {/* Progress fill — absolute scene position, so it cycles inside the brackets */}
          <div
            className="absolute top-0 left-0 h-full bg-sas-accent/50 transition-all duration-100"
            style={{ width: `${showProgress ? progress * 100 : 0}%` }}
          />

          {/* Bar markers (vertical lines) */}
          {Array.from({ length: Math.max(bars - 1, 0) }, (_, i) => (
            <div
              key={i + 1}
              className="absolute top-0 h-full w-[1px] bg-sas-border"
              style={{ left: `${((i + 1) / bars) * 100}%` }}
            />
          ))}

          {/* Sub-loop window: dim outside, tint inside */}
          {hasSubLoop && (
            <>
              <div
                className="absolute top-0 h-full left-0 bg-sas-bg/50"
                style={{ width: `${startPct}%` }}
              />
              <div
                className="absolute top-0 h-full right-0 bg-sas-bg/50"
                style={{ width: `${100 - endPct}%` }}
              />
              <div
                data-testid={testId ? `${testId}-window` : undefined}
                className={`absolute top-0 h-full bg-sas-accent/15 ${interactive ? 'cursor-grab' : ''}`}
                style={{ left: `${startPct}%`, width: `${endPct - startPct}%` }}
                {...(interactive ? handleProps('window') : {})}
              />
            </>
          )}
        </div>

        {/* Loop brackets */}
        {interactive && (
          <>
            <div
              data-testid={testId ? `${testId}-loop-start` : undefined}
              className={`${bracketBase} ${bracketColor}`}
              style={{ left: `${startPct}%` }}
              {...handleProps('start')}
            />
            <div
              data-testid={testId ? `${testId}-loop-end` : undefined}
              className={`${bracketBase} ${bracketColor}`}
              style={{ left: `${endPct}%` }}
              {...handleProps('end')}
            />
          </>
        )}
      </div>

      {/* Range label while dragging */}
      {dragging && hasSubLoop && (
        <div className="absolute -top-5 left-1/2 -translate-x-1/2 px-1.5 py-0.5 rounded bg-sas-panel-alt border border-sas-border text-[10px] text-sas-accent whitespace-nowrap pointer-events-none z-10">
          {formatLoopRangeLabel({ startBar: effStartBar, endBar: effEndBar })}
        </div>
      )}
    </div>
  );
}
