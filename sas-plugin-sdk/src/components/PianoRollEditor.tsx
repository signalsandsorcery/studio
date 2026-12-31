/**
 * PianoRollEditor — a compact, DOM-based MIDI note editor for the track drawer.
 *
 * Controlled: `notes` in, `onChange(next)` out. Notes render as absolutely-
 * positioned divs over a beat/pitch grid (DOM, not canvas — so it themes with
 * sas-* tokens and is fully driveable by React Testing Library). Supports:
 *   - add     : click an empty grid cell
 *   - delete  : click an existing note (no drag)
 *   - move    : drag a note's body (snap-quantised)
 *   - resize  : drag a note's right-edge handle (snap-quantised, ≥ one step)
 *   - octave  : shift the whole clip ±12 (toolbar) — no velocity lane
 *               / marquee yet.
 *   - keyboard: the grid takes the focus and has a cursor. Arrows move it, Enter adds a note there or removes the one
 *               it stands on, Alt + arrows move that note, Shift + left/right change its length.
 *   - zoom    : Ctrl / ⌘ + wheel (or a pinch on a trackpad) stretches time about the pointer, as in the Arranger.
 * On load the viewport auto-scrolls to vertically center the note cluster, so a
 * low melody isn't stranded off-screen at the bottom of the pitch range.
 *
 * Coordinate spaces:
 *   pitch (0-127)  ── row = hi - pitch ──  top px  = row * ROW_HEIGHT
 *   beat (¼ notes) ─────────────────────── left px = beat * pxPerBeat
 * where pxPerBeat is the EFFECTIVE horizontal scale: at least PX_PER_BEAT
 * (long clips overflow into a horizontal scroll), stretched up so short clips
 * fill the viewport width (see effectivePxPerBeat).
 *
 * The pure helpers (`cellToPx` / `pxToCell` / `transposeNotes`) and layout
 * constants are exported so coordinate math can be unit-tested without a DOM.
 */
import React, { useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { usePhoneWidth } from '../hooks/usePhoneWidth';
import type { PluginMidiNote } from '../types/plugin-sdk.types';

// ============================================================================
// Layout constants (exported for tests)
// ============================================================================

/**
 * MINIMUM horizontal pixels per quarter-note beat. The grid never renders
 * tighter than this (long clips overflow into a horizontal scroll), but it
 * stretches beyond it to fill the container when the clip is short — see
 * {@link effectivePxPerBeat}.
 */
export const PX_PER_BEAT = 24;
/** Vertical pixels per semitone row. */
export const ROW_HEIGHT = 12;
/** Left keyboard-gutter width (px). */
export const GUTTER_W = 28;
/** Pointer travel (px) before a press on a note becomes a drag instead of a click. */
export const DRAG_DEAD_ZONE = 4;
/** A finger rolls a little as it taps. */
const TOUCH_DEAD_ZONE = 10;
/** A note narrower than this (px) is moved by a finger, never stretched. */
const TOUCH_RESIZE_MIN_PX = 24;
/** Width (px) of the right-edge grab handle that resizes a note's length. */
export const RESIZE_HANDLE_PX = 6;
/** Max height (px) of the vertical scroll viewport — drives load-time centering. */
export const SCROLL_MAX_H = 150;

/** How far the wheel stretches time beyond the width that fills the view, and by how much a notch. */
const MAX_ZOOM = 16;
const ZOOM_STEP = 1.15;
/** A pinch on a trackpad arrives as many small wheel events: each counts for as much as the fingers moved. */
const wheelZoom = (e: WheelEvent): number => clamp(Math.exp((-e.deltaY * (e.deltaMode ? 33 : 1)) / 100), 1 / ZOOM_STEP, ZOOM_STEP);

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;
const BLACK_KEYS = new Set([1, 3, 6, 8, 10]);

const SNAP_LABELS: Record<string, string> = {
  '2': '1/2',
  '1': '1/4',
  '0.5': '1/8',
  '0.25': '1/16',
  '0.125': '1/32',
};

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function snapLabel(s: number): string {
  return SNAP_LABELS[String(s)] ?? `${s}`;
}

// ============================================================================
// Pure helpers (DOM-free, exported for unit tests)
// ============================================================================

/**
 * Pixels per beat for a grid of `totalBeats` inside a `containerWidth`-px
 * scroll viewport (which also holds the {@link GUTTER_W} keyboard gutter).
 * Fills the available width when the clip is short; never drops below
 * {@link PX_PER_BEAT}, so long clips overflow into a horizontal scroll.
 * An unknown/unmeasured container (≤ gutter width) yields the minimum.
 */
export function effectivePxPerBeat(containerWidth: number, totalBeats: number): number {
  if (totalBeats <= 0) return PX_PER_BEAT;
  const available = containerWidth - GUTTER_W;
  if (available <= 0) return PX_PER_BEAT;
  return Math.max(PX_PER_BEAT, available / totalBeats);
}

/** MIDI pitch → scientific note name (60 = C4). */
export function pitchToName(pitch: number): string {
  const name = NOTE_NAMES[((pitch % 12) + 12) % 12];
  const octave = Math.floor(pitch / 12) - 1;
  return `${name}${octave}`;
}

/**
 * Cell (pitch, startBeat) → top-left pixel offset within the grid.
 * `hi` is the highest (top) visible pitch. `pxPerBeat` is the effective
 * (possibly stretched) horizontal scale; defaults to the minimum.
 */
export function cellToPx(
  pitch: number,
  startBeat: number,
  hi: number,
  pxPerBeat: number = PX_PER_BEAT,
): { left: number; top: number } {
  return { left: startBeat * pxPerBeat, top: (hi - pitch) * ROW_HEIGHT };
}

/**
 * Grid-local pixel → snapped cell. `hi` is the highest visible pitch; the beat
 * snaps to the nearest `snap` step and clamps to `[0, totalBeats - snap]`;
 * pitch clamps to `[0, 127]`.
 */
export function pxToCell(
  localX: number,
  localY: number,
  hi: number,
  snap: number,
  bars: number,
  beatsPerBar: number,
  pxPerBeat: number = PX_PER_BEAT,
): { pitch: number; startBeat: number } {
  const totalBeats = bars * beatsPerBar;
  const pitch = clamp(hi - Math.floor(localY / ROW_HEIGHT), 0, 127);
  const rawBeat = localX / pxPerBeat;
  const snapped = Math.round(rawBeat / snap) * snap;
  const startBeat = clamp(snapped, 0, Math.max(0, totalBeats - snap));
  return { pitch, startBeat };
}

/**
 * New `durationBeats` for a note whose right edge is dragged to grid-local pixel
 * `localX`. The end snaps to the nearest `snap` step, is clamped to at least one
 * step past `startBeat`, and never extends beyond the grid's right edge
 * (`bars * beatsPerBar`). `startBeat` and `pitch` are untouched.
 */
export function resizeNoteDuration(
  startBeat: number,
  localX: number,
  snap: number,
  bars: number,
  beatsPerBar: number,
  pxPerBeat: number = PX_PER_BEAT,
): number {
  const totalBeats = bars * beatsPerBar;
  const snappedEnd = Math.round(localX / pxPerBeat / snap) * snap;
  const end = clamp(snappedEnd, startBeat + snap, totalBeats);
  return end - startBeat;
}

/**
 * `scrollTop` that vertically centers the bulk of the notes in a `viewportH`-px
 * window. Targets the MEDIAN pitch (robust to a stray high/low outlier — keeps
 * "where the majority of notes are" framed) and clamps to the valid scroll
 * range. `hi` is the top visible pitch; `rowCount` the total rows in the grid.
 * Returns 0 when there are no notes.
 */
export function centerScrollTop(
  pitches: readonly number[],
  hi: number,
  rowCount: number,
  viewportH: number,
): number {
  if (pitches.length === 0) return 0;
  const sorted = [...pitches].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  // Pixel center of the median row, then offset so it lands mid-viewport.
  const medianRowCenterPx = (hi - median) * ROW_HEIGHT + ROW_HEIGHT / 2;
  const maxScroll = Math.max(0, rowCount * ROW_HEIGHT - viewportH);
  return clamp(medianRowCenterPx - viewportH / 2, 0, maxScroll);
}

/** Transpose every note by `semitones`, clamping pitch to [0,127] (never drops a note). */
export function transposeNotes(
  notes: readonly PluginMidiNote[],
  semitones: number,
): PluginMidiNote[] {
  return notes.map((n) => ({ ...n, pitch: clamp(n.pitch + semitones, 0, 127) }));
}

/** The note that sounds at a cell, or -1. Of two that overlap, the one drawn on top. */
export function noteAt(notes: readonly PluginMidiNote[], pitch: number, beat: number): number {
  for (let i = notes.length - 1; i >= 0; i -= 1) {
    const { pitch: own, startBeat, durationBeats } = notes[i];
    if (own === pitch && beat > startBeat - 1e-6 && beat < startBeat + durationBeats - 1e-6) return i;
  }
  return -1;
}

const plain = (n: number): string => String(Number(n.toFixed(2)));

/** Where the cursor is and what is there, as a musician says it: "Added. C4, bar 2, beat 1.5, note 1 beat long". */
function cursorWords(at: { pitch: number; beat: number; did?: string }, beatsPerBar: number, note?: PluginMidiNote): string {
  const bar = Math.floor(at.beat / beatsPerBar + 1e-6);
  const place = `${pitchToName(at.pitch)}, bar ${bar + 1}, beat ${plain(at.beat - bar * beatsPerBar + 1)}`;
  const length = note ? `, note ${plain(note.durationBeats)} ${note.durationBeats > 1 ? 'beats' : 'beat'} long` : ', empty';
  return `${at.did ? `${at.did}. ` : ''}${place}${length}`;
}

const ARROWS: Record<string, [beats: number, semitones: number]> = {
  ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1],
};

// ============================================================================
// Props
// ============================================================================

export interface PianoRollEditorProps {
  /** Controlled note list (quarter-note beats). The editor never mutates this. */
  notes: readonly PluginMidiNote[];
  /** Emitted on every edit (add / delete / move / transpose) with the full next array. */
  onChange: (next: PluginMidiNote[]) => void;
  /** Scene length in bars → grid width = bars * beatsPerBar * pxPerBeat (min PX_PER_BEAT, stretched to fill). */
  bars: number;
  /** BPM — used only for audition timing in v1. */
  bpm: number;
  /**
   * QUARTER-NOTES per bar — NOT the time-signature numerator. Notes are
   * quarter-note denominated (`startBeat`/`durationBeats`), so the grid's
   * bar width must be too: pass `parseTimeSignature(ts).quarterNotesPerBar`
   * (4/4 → 4, 3/4 → 3, 6/8 → 3, 7/8 → 3.5 — fractional values are safe:
   * the geometry is continuous math + CSS gradients, no integer loops).
   * Default 4 (the 4/4 value).
   */
  beatsPerBar?: number;
  /** Snap step in quarter notes (1 = ¼ note, 0.25 = 1/16). Default 0.25. */
  snap?: number;
  /** Snap steps the toolbar selector offers. Default [1, 0.5, 0.25]. */
  snapOptions?: number[];
  /** Notified when the user changes snap (the editor still tracks it internally). */
  onSnapChange?: (snap: number) => void;
  /** Lowest pitch always visible. Default C2 (36). */
  minPitch?: number;
  /** Highest pitch always visible. Default C6 (84). */
  maxPitch?: number;
  /** Expand the visible window to include notes outside [minPitch,maxPitch]. Default true. */
  autoFit?: boolean;
  /** Optional single-note preview, fired when a note is added or dragged to another pitch. */
  onAuditionNote?: (pitch: number, velocity: number, durationMs: number) => void;
  /** Velocity for newly-added notes. Default 100. */
  defaultVelocity?: number;
  /** Disable all interaction (e.g. while the track is generating). Default false. */
  disabled?: boolean;
  /** Extra className for the outer container. */
  className?: string;
  /** Test id for the outer container. Default "sdk-piano-roll". */
  testId?: string;
}

interface DragState {
  /**
   * `pending-*` is an undecided press (becomes the matching committed mode once
   * the pointer travels past {@link DRAG_DEAD_ZONE}, else resolves on pointer-up):
   *   pending-note   → drag (move)   |  no travel → delete
   *   pending-resize → resize        |  no travel → delete
   *   pending-add    → (on up) add a note
   */
  mode: 'pending-note' | 'pending-resize' | 'pending-add' | 'drag' | 'resize';
  /** Index into `notes` for a note press; -1 for an empty-grid press. */
  index: number;
  /** The pitch heard last in this drag: each new pitch sounds once, sideways moves are silent. */
  heardPitch?: number;
  startX: number;
  startY: number;
  /** A finger scrolls the empty grid, so only its tap adds a note. */
  touch: boolean;
}

// ============================================================================
// Component
// ============================================================================

export function PianoRollEditor({
  notes,
  onChange,
  bars,
  bpm,
  beatsPerBar = 4,
  snap = 0.25,
  snapOptions = [1, 0.5, 0.25],
  onSnapChange,
  minPitch = 36,
  maxPitch = 84,
  autoFit = true,
  onAuditionNote,
  defaultVelocity = 100,
  disabled = false,
  className,
  testId = 'sdk-piano-roll',
}: PianoRollEditorProps): React.ReactElement {
  const phone = usePhoneWidth();
  const [snapState, setSnapState] = useState(snap);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragState | null>(null);
  // True once we've auto-centered the current note set; re-armed when the notes
  // clear or the user octave-shifts, so the view re-frames only on a fresh load.
  const didCenterRef = useRef(false);

  // Visible pitch window: the default [minPitch, maxPitch], expanded to include
  // any notes that fall outside (± 2 semitones of headroom). Stable + testable.
  const { lo, hi } = useMemo((): { lo: number; hi: number } => {
    if (autoFit && notes.length > 0) {
      const ps = notes.map((n) => n.pitch);
      return {
        lo: Math.max(0, Math.min(minPitch, Math.min(...ps) - 2)),
        hi: Math.min(127, Math.max(maxPitch, Math.max(...ps) + 2)),
      };
    }
    return { lo: minPitch, hi: maxPitch };
  }, [autoFit, notes, minPitch, maxPitch]);

  const rowCount = hi - lo + 1;
  const totalBeats = bars * beatsPerBar;

  // Track the scroll viewport's width so short clips stretch to fill it while
  // long clips keep the PX_PER_BEAT floor and overflow into a horizontal
  // scroll. jsdom / pre-measure renders report 0 → floor scale.
  const [containerW, setContainerW] = useState(0);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = (): void => setContainerW(el.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return (): void => ro.disconnect();
  }, []);

  // 1 is the width as it comes; a long clip can be drawn narrower too, until all of it is in view.
  const [zoom, setZoom] = useState(1);
  const natural = effectivePxPerBeat(containerW, totalBeats);
  const minZoom = containerW > GUTTER_W && totalBeats > 0 ? Math.min(1, (containerW - GUTTER_W) / totalBeats / natural) : 1;
  const pxPerBeat = natural * clamp(zoom, minZoom, MAX_ZOOM);
  const gridWidth = totalBeats * pxPerBeat;
  const gridHeight = rowCount * ROW_HEIGHT;

  // Latest values for the stable pointer handlers — avoids stale closures and
  // handler re-binding (the documented render-loop hazard). Assigned during
  // render so the handlers always read current props/state.
  const stateRef = useRef({
    notes, onChange, snapState, hi, bars, beatsPerBar, defaultVelocity, bpm, onAuditionNote, disabled, pxPerBeat,
  });
  stateRef.current = {
    notes, onChange, snapState, hi, bars, beatsPerBar, defaultVelocity, bpm, onAuditionNote, disabled, pxPerBeat,
  };

  // The keyboard's place in the grid; null while the grid is used with a pointer.
  // `did` is what the last key changed, for a screen reader.
  const [cursor, setCursor] = useState<{ pitch: number; beat: number; did?: string } | null>(null);
  const hintId = useId();

  const handleFocus = useCallback((e: React.FocusEvent<HTMLDivElement>): void => {
    if (e.target !== e.currentTarget || dragRef.current) return;
    const { notes: all } = stateRef.current;
    const first = all.reduce<PluginMidiNote | null>((a, b) => (a && a.startBeat <= b.startBeat ? a : b), null);
    setCursor((was) => was ?? { pitch: first?.pitch ?? 60, beat: first?.startBeat ?? 0 });
  }, []);

  const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>): void => {
    const s = stateRef.current;
    const arrow = ARROWS[e.key];
    if (s.disabled || !cursor || e.ctrlKey || e.metaKey || !(arrow || e.key === 'Enter')) return;
    e.preventDefault();
    e.stopPropagation();
    const step = s.snapState;
    const total = s.bars * s.beatsPerBar;
    const at = noteAt(s.notes, cursor.pitch, cursor.beat);
    const hear = (pitch: number, velocity: number, beats: number): void =>
      s.onAuditionNote?.(pitch, velocity, Math.max(1, beats * (60 / s.bpm) * 1000));
    if (!arrow) {
      if (e.repeat) return;
      if (at >= 0) {
        s.onChange(s.notes.filter((_, i) => i !== at));
        setCursor({ ...cursor, did: 'Removed' });
        return;
      }
      setCursor({ ...cursor, did: 'Added' });
      s.onChange([...s.notes, { pitch: cursor.pitch, startBeat: cursor.beat, durationBeats: step, velocity: s.defaultVelocity, channel: 0 }]);
      hear(cursor.pitch, s.defaultVelocity, step);
      return;
    }
    const [beats, semitones] = arrow;
    if (!e.altKey && !(e.shiftKey && beats)) {
      setCursor({
        pitch: clamp(cursor.pitch + semitones * (e.shiftKey ? 12 : 1), lo, hi),
        beat: clamp(Math.round(cursor.beat / step + beats) * step, 0, Math.max(0, total - step)),
      });
      return;
    }
    const note = s.notes[at];
    if (!note) return;
    const next = e.altKey
      ? { ...note, pitch: clamp(note.pitch + semitones, 0, 127), startBeat: clamp(note.startBeat + beats * step, 0, Math.max(0, total - step)) }
      : { ...note, durationBeats: clamp(note.durationBeats + beats * step, Math.min(step, note.durationBeats), Math.max(step, total - note.startBeat)) };
    if (next.pitch === note.pitch && next.startBeat === note.startBeat && next.durationBeats === note.durationBeats) return;
    s.onChange(s.notes.map((n, i) => (i === at ? next : n)));
    setCursor({ pitch: next.pitch, beat: next.startBeat, did: e.altKey ? 'Moved' : undefined });
    if (next.pitch !== note.pitch) hear(next.pitch, note.velocity, note.durationBeats);
  }, [cursor, lo, hi]);

  // The cursor stays in sight, beside the keys that cover the grid's left edge.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !cursor) return;
    const { left, top } = cellToPx(cursor.pitch, cursor.beat, hi, pxPerBeat);
    if (top < el.scrollTop) el.scrollTop = top;
    else if (top + ROW_HEIGHT > el.scrollTop + el.clientHeight) el.scrollTop = top + ROW_HEIGHT - el.clientHeight;
    const right = GUTTER_W + left + snapState * pxPerBeat;
    if (left < el.scrollLeft) el.scrollLeft = left;
    else if (right > el.scrollLeft + el.clientWidth) el.scrollLeft = right - el.clientWidth;
  }, [cursor, hi, pxPerBeat, snapState]);

  // The beat under the pointer stays there while the wheel zooms. Not a React handler: those cannot keep the browser from
  // zooming the whole page as well.
  const zoomAnchor = useRef<{ beat: number; offset: number } | null>(null);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return undefined;
    const onWheel = (e: WheelEvent): void => {
      if (!(e.ctrlKey || e.metaKey) || e.deltaY === 0) return;
      e.preventDefault();
      if (dragRef.current) return;
      const offset = Math.max(GUTTER_W, e.clientX - el.getBoundingClientRect().left);
      zoomAnchor.current = { beat: (offset + el.scrollLeft - GUTTER_W) / stateRef.current.pxPerBeat, offset };
      setZoom((was) => clamp(clamp(was, minZoom, MAX_ZOOM) * wheelZoom(e), minZoom, MAX_ZOOM));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return (): void => el.removeEventListener('wheel', onWheel);
  }, [minZoom]);
  useLayoutEffect(() => {
    const at = zoomAnchor.current;
    zoomAnchor.current = null;
    if (at && scrollRef.current) scrollRef.current.scrollLeft = Math.max(0, GUTTER_W + at.beat * pxPerBeat - at.offset);
  }, [pxPerBeat]);

  const localCoords = useCallback((clientX: number, clientY: number): { x: number; y: number } => {
    const rect = gridRef.current?.getBoundingClientRect();
    return { x: clientX - (rect?.left ?? 0), y: clientY - (rect?.top ?? 0) };
  }, []);

  const handlePointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>): void => {
    if (stateRef.current.disabled) return;
    const touch = e.pointerType === 'touch';
    if (touch && !e.isPrimary) {
      dragRef.current = null; // a second finger zooms or scrolls
      return;
    }
    setCursor(null);
    const target = e.target as HTMLElement;
    const noteEl = target.closest('[data-testid="sdk-pr-note"]') as HTMLElement | null;
    const idxAttr = noteEl?.getAttribute('data-index');
    // A press that lands on the note's right-edge handle resizes; anywhere else
    // on the note moves/deletes; empty grid adds.
    // The handle is too thin for a finger: it takes the last third of a note that is wide enough, and moves a short one.
    const box = touch ? noteEl?.getBoundingClientRect() : undefined;
    const onResizeHandle = idxAttr != null && (box
      ? box.width >= TOUCH_RESIZE_MIN_PX && e.clientX > box.right - box.width / 3
      : target.closest('[data-resize-handle]') != null);
    dragRef.current = {
      mode: idxAttr == null ? 'pending-add' : onResizeHandle ? 'pending-resize' : 'pending-note',
      index: idxAttr != null ? Number(idxAttr) : -1,
      startX: e.clientX,
      startY: e.clientY,
      touch,
    };
    try {
      (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    } catch {
      /* jsdom / unsupported — drag still works via grid-level handlers */
    }
  }, []);

  const handlePointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current;
    if (!drag) return;
    const dist = Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY);
    if (dist > (drag.touch ? TOUCH_DEAD_ZONE : DRAG_DEAD_ZONE)) {
      if (drag.touch && drag.mode === 'pending-add') {
        dragRef.current = null;
        return;
      }
      if (drag.mode === 'pending-note') drag.mode = 'drag';
      else if (drag.mode === 'pending-resize') drag.mode = 'resize';
    }
    const s = stateRef.current;
    const { x, y } = localCoords(e.clientX, e.clientY);

    if (drag.mode === 'resize') {
      const note = s.notes[drag.index];
      if (!note) return;
      const durationBeats = resizeNoteDuration(note.startBeat, x, s.snapState, s.bars, s.beatsPerBar, s.pxPerBeat);
      if (durationBeats === note.durationBeats) return;
      const next = s.notes.map((n, i) => (i === drag.index ? { ...n, durationBeats } : n));
      s.onChange(next);
      return;
    }

    if (drag.mode !== 'drag') return;
    const { pitch, startBeat } = pxToCell(x, y, s.hi, s.snapState, s.bars, s.beatsPerBar, s.pxPerBeat);
    const moved = s.notes[drag.index];
    const next = s.notes.map((n, i) => (i === drag.index ? { ...n, pitch, startBeat } : n));
    s.onChange(next);
    if (moved && pitch !== (drag.heardPitch ?? moved.pitch)) {
      s.onAuditionNote?.(pitch, moved.velocity, Math.max(1, moved.durationBeats * (60 / s.bpm) * 1000));
    }
    drag.heardPitch = pitch;
  }, [localCoords]);

  const handlePointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (!drag) return;
    const s = stateRef.current;
    if (s.disabled) return;

    if (drag.mode === 'pending-note' || drag.mode === 'pending-resize') {
      // Pressed a note (body or resize handle) without dragging past the dead
      // zone → treat as a plain click → delete it.
      s.onChange(s.notes.filter((_, i) => i !== drag.index));
      return;
    }
    if (drag.mode === 'pending-add') {
      const { x, y } = localCoords(e.clientX, e.clientY);
      const { pitch, startBeat } = pxToCell(x, y, s.hi, s.snapState, s.bars, s.beatsPerBar, s.pxPerBeat);
      const note: PluginMidiNote = {
        pitch,
        startBeat,
        durationBeats: s.snapState,
        velocity: s.defaultVelocity,
        channel: 0,
      };
      s.onChange([...s.notes, note]);
      s.onAuditionNote?.(pitch, s.defaultVelocity, Math.max(1, s.snapState * (60 / s.bpm) * 1000));
    }
    // mode 'drag' / 'resize' already emitted their final state during pointermove.
  }, [localCoords]);

  const handlePointerCancel = useCallback((): void => {
    dragRef.current = null;
  }, []);

  const handleOctave = useCallback((delta: number): void => {
    const s = stateRef.current;
    if (s.disabled) return;
    // The whole clip jumps an octave — re-frame the view onto its new position.
    didCenterRef.current = false;
    s.onChange(transposeNotes(s.notes, delta));
  }, []);

  const handleSnapChange = useCallback((e: React.ChangeEvent<HTMLSelectElement>): void => {
    const v = Number(e.target.value);
    setSnapState(v);
    onSnapChange?.(v);
  }, [onSnapChange]);

  // Auto-frame the notes on load: the autoFit window already contains every note
  // vertically, but the scroll viewport starts pinned to the top — so a melody
  // sitting low needs a manual scroll to find. Center the note cluster once per
  // load (re-armed on clear / octave-shift), never mid-edit or mid-drag.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (notes.length === 0) {
      didCenterRef.current = false;
      return;
    }
    if (didCenterRef.current || dragRef.current) return;
    didCenterRef.current = true;
    const viewportH = el.clientHeight || SCROLL_MAX_H;
    el.scrollTop = centerScrollTop(
      notes.map((n) => n.pitch),
      hi,
      rowCount,
      viewportH,
    );
  }, [notes, hi, rowCount]);

  // Pitch rows for the keyboard gutter, top (hi) first.
  const rows = useMemo((): number[] => {
    const out: number[] = [];
    for (let p = hi; p >= lo; p--) out.push(p);
    return out;
  }, [hi, lo]);

  // Beat columns + bar columns + row lines, drawn purely in CSS so the only
  // hit-testable DOM in the grid is the notes themselves.
  const gridBg = useMemo((): string => {
    const beatPx = pxPerBeat;
    const barPx = pxPerBeat * beatsPerBar;
    return [
      `repeating-linear-gradient(to right, transparent 0 ${beatPx - 1}px, rgba(255,255,255,0.06) ${beatPx - 1}px ${beatPx}px)`,
      `repeating-linear-gradient(to right, transparent 0 ${barPx - 1}px, rgba(255,255,255,0.16) ${barPx - 1}px ${barPx}px)`,
      `repeating-linear-gradient(to bottom, transparent 0 ${ROW_HEIGHT - 1}px, rgba(255,255,255,0.04) ${ROW_HEIGHT - 1}px ${ROW_HEIGHT}px)`,
    ].join(', ');
  }, [beatsPerBar, pxPerBeat]);

  const octaveDisabled = disabled || notes.length === 0;
  const under = cursor ? notes[noteAt(notes, cursor.pitch, cursor.beat)] : undefined;

  return (
    <div className={`flex flex-col gap-1 ${className ?? ''}`} data-testid={testId}>
      {/* Toolbar */}
      <div className="flex items-center gap-1" data-testid="sdk-pr-toolbar">
        <button
          type="button"
          data-testid="sdk-pr-octave-down"
          disabled={octaveDisabled}
          onClick={() => handleOctave(-12)}
          className="px-1.5 py-0.5 text-[10px] rounded-sm border border-sas-border text-sas-muted hover:text-sas-accent hover:border-sas-accent transition-colors disabled:opacity-40"
          title="Octave down (−12 semitones)"
        >
          Oct −
        </button>
        <button
          type="button"
          data-testid="sdk-pr-octave-up"
          disabled={octaveDisabled}
          onClick={() => handleOctave(12)}
          className="px-1.5 py-0.5 text-[10px] rounded-sm border border-sas-border text-sas-muted hover:text-sas-accent hover:border-sas-accent transition-colors disabled:opacity-40"
          title="Octave up (+12 semitones)"
        >
          Oct +
        </button>
        <label className="flex items-center gap-1 text-[10px] text-sas-muted/70 ml-1">
          Snap
          <select
            data-testid="sdk-pr-snap"
            value={snapState}
            disabled={disabled}
            onChange={handleSnapChange}
            className="sas-input px-1 py-0.5 text-[10px]"
          >
            {snapOptions.map((s) => (
              <option key={s} value={s}>
                {snapLabel(s)}
              </option>
            ))}
          </select>
        </label>
        <span className="text-[10px] text-sas-muted/60 ml-auto" data-testid="sdk-pr-note-count">
          {notes.length} {notes.length === 1 ? 'note' : 'notes'}
        </span>
      </div>

      {/* Scroll region: keyboard gutter + note grid */}
      <div
        ref={scrollRef}
        className="overflow-auto border border-sas-border rounded-sm bg-sas-bg"
        style={{ maxHeight: SCROLL_MAX_H }}
        data-testid="sdk-pr-scroll"
      >
        <div className="flex" style={{ width: GUTTER_W + gridWidth }}>
          {/* Keyboard gutter — pinned left during horizontal scroll */}
          <div
            data-testid="sdk-pr-gutter"
            className="sticky left-0 z-10 flex-shrink-0 bg-sas-panel-alt"
            style={{ width: GUTTER_W }}
          >
            {rows.map((p) => (
              <div
                key={p}
                data-testid="sdk-pr-key"
                data-pitch={p}
                className={`flex items-center justify-end pr-1 text-[8px] leading-none border-b border-sas-border/30 ${
                  BLACK_KEYS.has(((p % 12) + 12) % 12)
                    ? 'bg-sas-bg text-sas-muted/40'
                    : 'text-sas-muted/70'
                }`}
                style={{ height: ROW_HEIGHT }}
              >
                {p % 12 === 0 ? pitchToName(p) : ''}
              </div>
            ))}
          </div>

          {/* Note grid */}
          <div
            ref={gridRef}
            data-testid="sdk-pr-grid"
            className="relative flex-shrink-0 outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-sas-accent"
            role="application"
            tabIndex={disabled ? -1 : 0}
            aria-label="Notes"
            aria-describedby={hintId}
            onFocus={handleFocus}
            onBlur={() => setCursor(null)}
            onKeyDown={handleKeyDown}
            style={{
              width: gridWidth,
              height: gridHeight,
              backgroundImage: gridBg,
              cursor: disabled ? 'not-allowed' : 'crosshair',
              touchAction: 'manipulation',
            }}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerCancel}
          >
            {notes.map((n, i) => {
              const { left, top } = cellToPx(n.pitch, n.startBeat, hi, pxPerBeat);
              const width = Math.max(3, n.durationBeats * pxPerBeat);
              // Handle never exceeds half the note, so even a 1-step note keeps a
              // left "body" zone for moving.
              const handleW = Math.min(RESIZE_HANDLE_PX, width / 2);
              return (
                <div
                  key={i}
                  data-testid="sdk-pr-note"
                  data-index={i}
                  data-pitch={n.pitch}
                  data-start-beat={n.startBeat}
                  data-duration-beats={n.durationBeats}
                  className="absolute rounded-[2px] bg-sas-accent/80 border border-sas-accent hover:bg-sas-accent"
                  style={{ left, top, width, height: ROW_HEIGHT, touchAction: 'none' }}
                  title={`${pitchToName(n.pitch)} · beat ${n.startBeat} · ${n.durationBeats}♪ · vel ${n.velocity}`}
                >
                  {!disabled && (
                    <div
                      data-resize-handle=""
                      data-testid="sdk-pr-note-resize"
                      className="absolute top-0 right-0 h-full rounded-r-[2px] hover:bg-sas-bg/40"
                      style={{ width: handleW, cursor: 'ew-resize' }}
                    />
                  )}
                </div>
              );
            })}
            {cursor && (
              <div
                data-testid="sdk-pr-cursor"
                className="absolute border border-sas-text pointer-events-none"
                style={{ ...cellToPx(cursor.pitch, cursor.beat, hi, pxPerBeat), width: Math.max(3, snapState * pxPerBeat), height: ROW_HEIGHT }}
              />
            )}
            {notes.length === 0 && (
              <div
                data-testid="sdk-pr-empty"
                className="absolute inset-0 flex items-center justify-center text-[10px] text-sas-muted/50 pointer-events-none"
              >
                No notes — {phone ? 'tap' : 'click'} to add
              </div>
            )}
          </div>
        </div>
      </div>
      <span id={hintId} className="sr-only">
        Arrow keys move the cursor, Enter adds or removes a note. Alt and arrows move the note, Shift and left or right change its length.
      </span>
      <span className="sr-only" role="status" data-testid="sdk-pr-cursor-text">
        {cursor ? cursorWords(cursor, beatsPerBar, under) : ''}
      </span>
    </div>
  );
}

export default PianoRollEditor;
