import { useState, useCallback, useRef, useEffect } from 'react';
import type React from 'react';

import { isLowFingerPage } from '../utils/fingerPage';

/**
 * The workstation's two ROWS (D10, S-061): the composition on top, the local
 * arrangement editor at the bottom. Heights are percentages of the container,
 * dragged by the handle between them; no persistence (a fresh window starts
 * in the compose layout with the arranger folded, D-505; a collapse lasts the
 * session — the page stays mounted).
 *
 * Collapse (S-095, D-047): either row can fold to a thin strip — its name and
 * a show toggle — while the other fills the rest. Only one at a time
 * (collapsing one reopens the other). A collapsed row stays MOUNTED (the page
 * hides it by size/CSS), so its panels, engine subscriptions and editor state
 * survive and reopening is instant. Dragging a row to within SNAP_PERCENT of
 * its edge snaps it collapsed; the toggle reopens it at its last open size,
 * a drag at the pointer. A mode switch (setLayout) sizes the open split but
 * never undoes an explicit collapse — the page opens a row only where the
 * user needs it (Arrange → the arranger; open an instance → the composer).
 */

/** Identifiers for the two rows */
export type DeckRowId = 'top' | 'bottom';

/** Row height percentages when both are open (sum to 100) */
export interface RowSizes {
  top: number;
  bottom: number;
}

/** Identifies which drag handle is active */
export type ResizeHandleId = 'top-bottom';

/** Minimum percentage height of an OPEN row. */
export const MIN_OPEN_PERCENT = 12;

/** Dragging a row to within this much of its edge snaps it collapsed. */
export const SNAP_PERCENT = 5;

/** Height of a collapsed row's strip (its name + the show toggle). */
export const COLLAPSED_STRIP_PX = 30;

/** D-505: the arranger (the bottom row) starts folded in a fresh window. */
export const ARRANGER_CLOSED_BY_DEFAULT = true;

/** Compose mode: the composition gets the larger share. */
const COMPOSE_SIZES: RowSizes = { top: 80, bottom: 20 };

/** Arrange mode: the editor gets the larger share; the composition stays usable above. */
const ARRANGE_SIZES: RowSizes = { top: 40, bottom: 60 };

export type WorkstationLayout = 'compose' | 'arrange';

export interface UseDeckRowResizeReturn {
  /** The open split (percent); a collapsed row ignores its share. */
  sizes: RowSizes;
  /** The row folded to a strip, or null. */
  collapsed: DeckRowId | null;
  isDragging: boolean;
  containerRef: React.RefObject<HTMLDivElement>;
  startDrag: (handleId: ResizeHandleId, event: React.MouseEvent) => void;
  /** Fold a row to its strip, or reopen it (at its last open size) when it is folded. */
  toggleCollapse: (rowId: DeckRowId) => void;
  /** Reopen a row when it is folded (the page's auto-open); a no-op otherwise. */
  openRow: (rowId: DeckRowId) => void;
  /** Explicitly fold a row to its strip (reopening the other row when only one fits). */
  collapseRow: (rowId: DeckRowId) => void;
  /** Size the open split for a mode (compose 80/20, arrange 40/60); a collapse stays. */
  setLayout: (layout: WorkstationLayout) => void;
  /**
   * The workstation's mode changed: arrange reopens a folded arranger (the
   * user needs it) and sizes the split; compose only sizes it (a fold stays).
   */
  applyMode: (arrangeMode: boolean) => void;
  /** The inline style of a row's container (a strip when folded, the rest when the other is). */
  rowStyle: (rowId: DeckRowId) => React.CSSProperties;
  /**
   * Keyboard (⌘⌥↑ / ⌘⌥↓): move the divider one step. Up: reopen a folded
   * arranger, else fold the composer; down: reopen a folded composer, else
   * fold the arranger.
   */
  nudge: (direction: 'up' | 'down') => void;
}

const other = (row: DeckRowId): DeckRowId => (row === 'top' ? 'bottom' : 'top');

/** What is folded once a row has opened: nothing, or the other row where there is no height for two. */
const foldedBeside = (opened: DeckRowId): DeckRowId | null => (isLowFingerPage() ? other(opened) : null);

export interface DeckRowResizeOptions {
  /** The fold a fresh window starts with (default: the arranger folded, D-505). */
  initialCollapsed?: DeckRowId | null;
}

export function useDeckColumnResize(opts: DeckRowResizeOptions = {}): UseDeckRowResizeReturn {
  const [sizes, setSizes] = useState<RowSizes>({ ...COMPOSE_SIZES });
  // D-505 (Steve, 2026-11-14: "also, the arranger should be fully closed by default"): a fresh window starts with the
  // arranger folded to its strip, on both engines. Nothing persists the fold (see the header), so there is no saved
  // state to honour; Arrange mode and the arranger's own show toggle reopen it.
  const [collapsed, setCollapsed] = useState<DeckRowId | null>(
    opts.initialCollapsed !== undefined ? opts.initialCollapsed : ARRANGER_CLOSED_BY_DEFAULT ? 'bottom' : null
  );
  const [isDragging, setIsDragging] = useState<boolean>(false);

  const containerRef = useRef<HTMLDivElement>(null) as React.RefObject<HTMLDivElement>;
  // Mirrors for the document-level drag handlers (no stale closures).
  const sizesRef = useRef<RowSizes>(sizes);
  sizesRef.current = sizes;
  const collapsedRef = useRef<DeckRowId | null>(collapsed);
  collapsedRef.current = collapsed;

  const dragRef = useRef<{
    handleId: ResizeHandleId;
    startY: number;
    /** The top row's share when the drag began (0 / 100 when a row was folded). */
    startTop: number;
  } | null>(null);

  const startDrag = useCallback((handleId: ResizeHandleId, event: React.MouseEvent): void => {
    event.preventDefault();
    setIsDragging(true);
    const folded = collapsedRef.current;
    const startTop = folded === 'top' ? 0 : folded === 'bottom' ? 100 : sizesRef.current.top;
    dragRef.current = { handleId, startY: event.clientY, startTop };
  }, []);

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent): void => {
      if (!dragRef.current || !containerRef.current) return;
      const containerHeight = containerRef.current.getBoundingClientRect().height;
      if (containerHeight === 0) return;
      const deltaPct = ((e.clientY - dragRef.current.startY) / containerHeight) * 100;
      const top = dragRef.current.startTop + deltaPct;
      if (top < SNAP_PERCENT) {
        setCollapsed('top');
        return;
      }
      if (100 - top < SNAP_PERCENT) {
        setCollapsed('bottom');
        return;
      }
      // Open: follow the pointer, never below an open row's minimum.
      const clamped = Math.max(MIN_OPEN_PERCENT, Math.min(100 - MIN_OPEN_PERCENT, top));
      setCollapsed(null);
      setSizes({ top: clamped, bottom: 100 - clamped });
    };

    const handleMouseUp = (): void => {
      if (dragRef.current) {
        dragRef.current = null;
        setIsDragging(false);
      }
    };

    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
    return () => {
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
    };
  }, []);

  // The split is untouched while a row is folded, so reopening restores it.
  const toggleCollapse = useCallback((rowId: DeckRowId): void => {
    setCollapsed((prev: DeckRowId | null) => (prev === rowId ? foldedBeside(rowId) : rowId));
  }, []);

  const openRow = useCallback((rowId: DeckRowId): void => {
    setCollapsed((prev: DeckRowId | null) => (prev === rowId ? foldedBeside(rowId) : prev));
  }, []);

  const collapseRow = useCallback((rowId: DeckRowId): void => {
    setCollapsed(rowId);
  }, []);

  const setLayout = useCallback((layout: WorkstationLayout): void => {
    setSizes({ ...(layout === 'compose' ? COMPOSE_SIZES : ARRANGE_SIZES) });
  }, []);

  const applyMode = useCallback((arrangeMode: boolean): void => {
    if (arrangeMode) setCollapsed((prev: DeckRowId | null) => (prev === 'bottom' ? foldedBeside('bottom') : prev));
    setSizes({ ...(arrangeMode ? ARRANGE_SIZES : COMPOSE_SIZES) });
  }, []);

  const nudge = useCallback((direction: 'up' | 'down'): void => {
    setCollapsed((prev: DeckRowId | null) => {
      if (direction === 'up') return prev === 'bottom' ? null : 'top';
      return prev === 'top' ? null : 'bottom';
    });
  }, []);

  const rowStyle = useCallback(
    (rowId: DeckRowId): React.CSSProperties => {
      if (collapsed === rowId) return { height: `${COLLAPSED_STRIP_PX}px`, flex: '0 0 auto' };
      if (collapsed === other(rowId)) return { flex: '1 1 0%' };
      return { height: `${sizes[rowId]}%` };
    },
    [collapsed, sizes]
  );

  return { sizes, collapsed, isDragging, containerRef, startDrag, toggleCollapse, openRow, collapseRow, setLayout, applyMode, rowStyle, nudge };
}
