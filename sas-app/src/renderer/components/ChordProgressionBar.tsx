import { recordDiagnostic } from '../services/browserDiagnostics';

/**
 * ChordProgressionBar Component
 *
 * Displays the current key and chord progression with optional refresh buttons.
 * Used by LoopWorkstation for both scene chords and transition chords.
 *
 * Features:
 * - Key display with mode (e.g., "C Major")
 * - Refresh key button (generates new key and chords)
 * - Refresh chords button (keeps key, regenerates chords)
 * - Meter-aware chord grid: one row per bar, one cell per chord-grid SLOT
 *   (slot = denominator beat, so a bar has `numerator` cells — 4 for 4/4,
 *   3 for 3/4, 6 for 6/8). Multi-group meters get a subtle extra gap at
 *   each accent-group boundary (6/8 → before slot 3). Defaults to '4/4',
 *   rendering exactly the legacy 4-cells-per-bar grid.
 * - Lock indicator when progression is locked
 */

import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import type { LoopProject } from '../../music-engine/models/LoopProject';
import { parseExtractedBpm, isExtractedBpmDifferent } from '../../shared/utils/bpm-display';
import { chordPickerChoices, isSameChord } from '../../music-engine/chord-picker-choices';
import { chordSlotToString, collapseSlotRuns } from '../../shared/utils/chord-grid';
import { isComposingKey } from '../services/edit-command-router';
import {
  DEFAULT_TIME_SIGNATURE,
  parseTimeSignature,
  strongSlots,
  tryParseTimeSignature,
} from '../../shared/utils/time-signature';
import {
  ChordPreviewPlayer,
  type ChordPreviewEvent,
  type ChordPreviewSegment,
} from '../services/chord-preview-player';

/**
 * Refresh icon SVG component
 */
const RefreshIcon: React.FC<{ className?: string }> = ({ className }) => (
  <svg className={className} fill="none" stroke="currentColor" viewBox="0 0 24 24">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
  </svg>
);

const PlayIcon: React.FC<{ className?: string }> = ({ className }) => (
  <svg className={className} fill="currentColor" viewBox="0 0 24 24">
    <path d="M8 5v14l11-7z" />
  </svg>
);

const StopIcon: React.FC<{ className?: string }> = ({ className }) => (
  <svg className={className} fill="currentColor" viewBox="0 0 24 24">
    <path d="M6 6h12v12H6z" />
  </svg>
);

export interface ChordProgressionBarProps {
  progression: LoopProject['currentLoop']['chordProgression'];
  onRefreshKey: () => void;
  onRefreshChords: () => void;
  /** When true, hide refresh buttons entirely (for read-only display) */
  hideRefreshButtons?: boolean;
  /** Project tempo in BPM (optional, shown in header when provided) */
  tempo?: number;
  /** Whether BPM can be edited (false when audio tracks exist) */
  canEditTempo?: boolean;
  /** Why the tempo stays as it is, when that is not because of audio tracks. */
  tempoHeldBy?: string;
  /** Opening that owns the input draft, even when two songs share the same BPM. */
  tempoOwner?: string;
  /** Callback when tempo is changed */
  onTempoChange?: (newBpm: number) => Promise<void>;
  /** Current genre value (optional) */
  genre?: string | null;
  /** Scene's LLM-extracted BPM before global tempo override (optional) */
  extractedBpm?: string | null;
  /** Whether any track in the scene is currently generating MIDI */
  isGenerating?: boolean;
  /**
   * Callback when user picks a different chord. Editing is PER BEAT: clicking
   * a beat cell opens the picker scoped to that beat, and the grid always
   * sends `beatRange` = [beat, beat + 1) within the bar. (Changing a full bar
   * = editing each of its 4 cells.) Omitting `beatRange` applies the chord to
   * the whole bar — kept for programmatic callers only; no UI gesture sends it.
   */
  onChordChange?: (barIndex: number, newChord: string, beatRange?: [number, number]) => void;
  /** Scene length in bars — controls how many rows the grid renders. Defaults to 4. */
  bars?: 2 | 4 | 8 | 16;
  /** When true, omit the read-only `Bars:` readout in the header (e.g. when an editable selector sits directly above). */
  hideBarsReadout?: boolean;
  /**
   * The scene's time signature (Migration 078). Sets the cells-per-bar of the
   * grid (= the numerator: 3 cells for 3/4, 6 for 6/8) and the preview
   * player's slot duration. Defaults to '4/4' — the legacy 4-cell grid,
   * byte-identical DOM; unparseable values fall back to '4/4'.
   */
  timeSignature?: string;
  /**
   * 0-based index of the bar currently playing on the deck, for a live highlight
   * during real scene playback. `null`/omitted = no live playback. The chord-only
   * preview (its own `playingBarIndex`) takes priority while it is running.
   */
  livePlaybackBarIndex?: number | null;
}

// BPM constraints
const MIN_BPM = 20;
const MAX_BPM = 200;

export const ChordProgressionBar: React.FC<ChordProgressionBarProps> = ({
  progression,
  onRefreshKey,
  onRefreshChords,
  hideRefreshButtons = false,
  tempo,
  canEditTempo = false,
  tempoHeldBy,
  tempoOwner,
  onTempoChange,
  genre,
  extractedBpm,
  isGenerating = false,
  onChordChange,
  bars = 4,
  hideBarsReadout = false,
  timeSignature = DEFAULT_TIME_SIGNATURE,
  livePlaybackBarIndex = null,
}) => {
  // Meter geometry (Migration 078). cellsPerBar replaces every hardcoded 4 in
  // the grid math below; groupStartSlots drives the accent-group emphasis for
  // multi-group meters (empty set for single-group meters like 4/4 and 3/4,
  // so their DOM carries no group markers at all).
  const meterInfo = useMemo(
    () =>
      tryParseTimeSignature(timeSignature) ?? parseTimeSignature(DEFAULT_TIME_SIGNATURE),
    [timeSignature],
  );
  const cellsPerBar = meterInfo.slotsPerBar;
  const groupStartSlots = useMemo((): Set<number> => {
    if (meterInfo.grouping.length <= 1) return new Set();
    const meterId = `${meterInfo.num}/${meterInfo.den}`;
    // Slot 0 starts the bar itself — only interior boundaries get emphasis.
    return new Set(strongSlots(meterId).filter((slot) => slot > 0));
  }, [meterInfo]);
  // 12/8 and friends: let the extra cells breathe by trimming the horizontal
  // cell padding instead of forcing a horizontal scroll. ≤8 cells keeps the
  // legacy px-1 (4/4 DOM byte-identical).
  const cellPadClass = cellsPerBar > 8 ? 'px-0.5' : 'px-1';
  // Chord picker state. `openPickerBeat` scopes the picker to a single beat
  // (⌥/Alt-click gesture); null = whole-bar scope (the default click).
  const [openPickerBar, setOpenPickerBar] = useState<number | null>(null);
  const [openPickerBeat, setOpenPickerBeat] = useState<number | null>(null);
  const pickerRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);

  // Chord preview state. The player instance lives for the component's lifetime;
  // playingBarIndex drives the per-bar highlight while a preview is running.
  const previewPlayerRef = useRef<ChordPreviewPlayer | null>(null);
  const [playingBarIndex, setPlayingBarIndex] = useState<number | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const getPreviewPlayer = useCallback((): ChordPreviewPlayer => {
    if (!previewPlayerRef.current) {
      previewPlayerRef.current = new ChordPreviewPlayer();
    }
    return previewPlayerRef.current;
  }, []);

  useEffect(() => (): void => {
    // Tear down AudioContext when the component unmounts or re-mounts for a new scene.
    previewPlayerRef.current?.dispose();
    previewPlayerRef.current = null;
  }, []);

  // The chords of the key's own mode
  const diatonicChordOptions = useMemo((): string[] => {
    if (!progression.key?.tonic || !progression.key?.mode) return [];
    return chordPickerChoices(progression.key);
  }, [progression.key]);

  // Close picker on click-outside
  useEffect(() => {
    if (openPickerBar === null) return;
    const handleMouseDown = (e: MouseEvent): void => {
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) {
        setOpenPickerBar(null);
      }
    };
    document.addEventListener('mousedown', handleMouseDown);
    return () => document.removeEventListener('mousedown', handleMouseDown);
  }, [openPickerBar]);

  // Clicking a beat cell opens the picker scoped to THAT BEAT — the chord
  // grid edits at the same resolution the data lives at (one chord per beat).
  // Clicking the same cell again toggles the picker closed.
  const handleBeatClick = useCallback((barIndex: number, beatIndex: number): void => {
    if (progression.locked || isGenerating || !onChordChange) return;
    const samePick = openPickerBar === barIndex && openPickerBeat === beatIndex;
    setOpenPickerBar(samePick ? null : barIndex);
    setOpenPickerBeat(samePick ? null : beatIndex);
  }, [progression.locked, isGenerating, onChordChange, openPickerBar, openPickerBeat]);

  // The picker goes with the button that was pressed in it: the keyboard's place goes back to the beat.
  const closePicker = useCallback((): void => {
    gridRef.current?.querySelector<HTMLElement>('[data-testid^="chord-beat-"][aria-expanded="true"]')?.focus();
    setOpenPickerBar(null);
    setOpenPickerBeat(null);
  }, []);

  const handleChordSelect = useCallback((barIndex: number, chord: string): void => {
    if (openPickerBeat !== null) {
      onChordChange?.(barIndex, chord, [openPickerBeat, openPickerBeat + 1]);
    }
    closePicker();
  }, [onChordChange, openPickerBeat, closePicker]);

  // Derive the collapsed chord segments the preview will play. The chord
  // array is stored one entry PER SLOT (denominator beat) — collapsing
  // adjacent equal slots yields the heard progression, and a sub-bar change
  // (a slot that differs from its neighbor) becomes its own segment attacking
  // at its exact slot. Previously this sampled only chords[bar * 4], silently
  // dropping any mid-bar harmony from the audition.
  const previewSegments = useMemo((): ChordPreviewSegment[] => {
    const totalBeats = Math.min(progression.chords?.length ?? 0, bars * cellsPerBar);
    return collapseSlotRuns(totalBeats, (beat) => chordSlotToString(progression.chords[beat]))
      .filter((run) => typeof run.value === 'string' && run.value.length > 0)
      .map((run) => ({ symbol: run.value, startQn: run.startQn, endQn: run.endQn }));
  }, [progression.chords, bars, cellsPerBar]);

  const handlePreviewToggle = useCallback((): void => {
    const player = getPreviewPlayer();
    if (player.isPlaying()) {
      player.stop();
      return;
    }
    setPreviewError(null);
    recordDiagnostic('preview_click');
    const unsubscribe = player.addListener((event: ChordPreviewEvent): void => {
      if (event.type === 'start' || event.type === 'advance') {
        setPlayingBarIndex(event.barIndex);
      } else if (event.type === 'stop') {
        setPlayingBarIndex(null);
        unsubscribe();
      } else if (event.type === 'error') {
        recordDiagnostic('preview_error');
        setPlayingBarIndex(null);
        setPreviewError(event.message);
        unsubscribe();
      }
    });
    player.play({
      segments: previewSegments,
      bpm: tempo ?? 120,
      timeSignature,
    }).catch((err: unknown) => {
      recordDiagnostic('preview_error');
      const msg = err instanceof Error ? err.message : String(err);
      setPreviewError(msg);
      setPlayingBarIndex(null);
      unsubscribe();
    });
  }, [previewSegments, getPreviewPlayer, tempo, timeSignature]);

  // Stop playback if chords/tempo/meter change mid-preview — the running
  // schedule would no longer match what the user sees. Compared by what the segments say, not by which array holds
  // them: a re-read of the project (500 ms after every edit) hands over an equal progression in a new array, and
  // that must not stop a preview started just after the contract was written.
  const previewContent = useMemo(
    (): string => previewSegments.map(({ symbol, startQn, endQn }) => `${symbol}@${startQn}-${endQn}`).join('|'),
    [previewSegments]
  );
  useEffect(() => {
    previewPlayerRef.current?.stop();
  }, [previewContent, tempo, timeSignature]);

  const isPreviewPlaying = playingBarIndex !== null;

  // Which bar to highlight: the chord preview's own playhead wins while it runs;
  // otherwise fall back to the live deck-playback bar (null when nothing plays).
  const highlightBarIndex = playingBarIndex !== null ? playingBarIndex : livePlaybackBarIndex;
  const previewDisabled = previewSegments.length === 0 || !(tempo && tempo > 0);

  // BPM editing state
  const [isEditingBpm, setIsEditingBpm] = useState(false);
  const [bpmEditValue, setBpmEditValue] = useState(String(tempo ?? 120));
  const [isUpdatingBpm, setIsUpdatingBpm] = useState(false);
  const bpmInputRef = useRef<HTMLInputElement>(null);

  const bpmEdit = useRef<{ submitted: boolean } | null>(null);
  React.useLayoutEffect(() => {
    setIsEditingBpm(false);
    setIsUpdatingBpm(false);
    return () => { bpmEdit.current = null; };
  }, [tempoOwner, canEditTempo]);

  // Sync editValue when tempo changes externally
  useEffect(() => {
    if (!isEditingBpm && tempo !== undefined) {
      setBpmEditValue(String(tempo));
    }
  }, [tempo, isEditingBpm]);

  // Focus input when editing starts
  useEffect(() => {
    if (isEditingBpm && bpmInputRef.current) {
      bpmInputRef.current.focus();
      bpmInputRef.current.select();
    }
  }, [isEditingBpm]);

  const handleStartBpmEdit = (): void => {
    if (canEditTempo && !isUpdatingBpm && onTempoChange) {
      bpmEdit.current = { submitted: false };
      setIsEditingBpm(true);
      setBpmEditValue(String(tempo ?? 120));
    }
  };

  const handleBpmSubmit = async (): Promise<void> => {
    const edit = bpmEdit.current;
    if (!edit || edit.submitted) return;
    edit.submitted = true;
    if (!canEditTempo || !onTempoChange || tempo === undefined) {
      setIsEditingBpm(false);
      return;
    }

    const newBpm = parseInt(bpmEditValue, 10);

    // Validate BPM range
    if (isNaN(newBpm) || newBpm < MIN_BPM || newBpm > MAX_BPM) {
      setBpmEditValue(String(tempo));
      setIsEditingBpm(false);
      return;
    }

    // No change
    if (newBpm === tempo) {
      setIsEditingBpm(false);
      return;
    }

    setIsUpdatingBpm(true);
    try {
      await onTempoChange(newBpm);
    } catch (error) {
      if (bpmEdit.current !== edit) return;
      console.error('[ChordProgressionBar] Failed to update tempo:', error);
      setBpmEditValue(String(tempo));
    } finally {
      if (bpmEdit.current === edit) {
        bpmEdit.current = null;
        setIsUpdatingBpm(false);
        setIsEditingBpm(false);
      }
    }
  };

  const handleBpmKeyDown = (e: React.KeyboardEvent): void => {
    if (isComposingKey(e.nativeEvent)) return;
    if (e.key === 'Enter') {
      handleBpmSubmit();
    } else if (e.key === 'Escape') {
      bpmEdit.current = null;
      setBpmEditValue(String(tempo ?? 120));
      setIsEditingBpm(false);
    }
  };

  const handleBpmBlur = (): void => {
    handleBpmSubmit();
  };

  const handleBpmLockedClick = (): void => {
    if (typeof window !== 'undefined' && window.toast) {
      window.toast.warning('BPM Locked', tempoHeldBy ?? 'Delete audio tracks to change BPM');
    }
  };

  // Show toast when user clicks during generation
  const handleGeneratingClick = (): void => {
    if (typeof window !== 'undefined' && window.toast) {
      window.toast.warning(
        'Generation In Progress',
        'Wait for track generation to complete before changing chords.',
        5000
      );
    }
  };

  // Show toast when user clicks on a locked button
  const handleLockedClick = (): void => {
    if (typeof window !== 'undefined' && window.toast) {
      window.toast.warning(
        'Key & Chords Locked',
        'Tracks were generated with the current key and chord progression. Delete all tracks in this scene to unlock.',
        5000
      );
    }
  };

  return (
    <div
      data-testid="musical-context"
      data-key-tonic={progression.key.tonic}
      data-key-mode={progression.key.mode}
      className="p-2 bg-sas-panel-alt rounded-sm border border-sas-border"
    >
      {/* Key and Chords header row */}
      <div className="flex items-center justify-between mb-2 min-w-0">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 min-w-0">
          {/* Key section with its own refresh */}
          <div className="flex items-center gap-2">
            <span className="text-sas-muted text-xs uppercase tracking-wide">Key:</span>
            <span className="text-sas-text text-xs font-semibold">
              {progression.key.tonic} {progression.key.mode}
            </span>
            {!hideRefreshButtons && (
              <button
                data-testid="key-shuffle-button"
                onClick={isGenerating ? handleGeneratingClick : (progression.locked ? handleLockedClick : onRefreshKey)}
                className={`p-1 rounded-sm border transition-colors ${
                  progression.locked || isGenerating
                    ? 'bg-sas-panel border-sas-border text-sas-muted/50 cursor-not-allowed'
                    : 'bg-sas-panel-alt border-sas-border text-sas-muted hover:border-sas-accent hover:text-sas-accent'
                }`}
                title={isGenerating ? 'Wait for generation to complete' : (progression.locked ? 'Remove all tracks to unlock' : 'Generate new key and chords')}
                aria-label={isGenerating ? 'Wait for generation to complete' : (progression.locked ? 'Key locked — remove all tracks to unlock' : 'Generate new key and chords')}
              >
                <RefreshIcon className="w-3 h-3" />
              </button>
            )}
          </div>

          {/* Chords label with its own refresh */}
          <div className="flex items-center gap-2">
            <span className="text-sas-muted text-xs uppercase tracking-wide">Chords:</span>
            {!hideRefreshButtons && (
              <button
                data-testid="chord-shuffle-button"
                onClick={isGenerating ? handleGeneratingClick : (progression.locked ? handleLockedClick : onRefreshChords)}
                className={`p-1 rounded-sm border transition-colors ${
                  progression.locked || isGenerating
                    ? 'bg-sas-panel border-sas-border text-sas-muted/50 cursor-not-allowed'
                    : 'bg-sas-panel-alt border-sas-border text-sas-muted hover:border-sas-accent hover:text-sas-accent'
                }`}
                title={isGenerating ? 'Wait for generation to complete' : (progression.locked ? 'Remove all tracks to unlock' : 'Generate new chords (keep key)')}
                aria-label={isGenerating ? 'Wait for generation to complete' : (progression.locked ? 'Chords locked — remove all tracks to unlock' : 'Generate new chords (keep key)')}
              >
                <RefreshIcon className="w-3 h-3" />
              </button>
            )}
          </div>

          {/* BPM display/editor (only shown when tempo prop is provided) */}
          {tempo !== undefined && (
            <div data-testid="bpm-display" data-bpm={tempo} className="flex items-center gap-1">
              <span className="text-sas-muted text-xs uppercase tracking-wide">BPM:</span>
              {isEditingBpm ? (
                <input
                  ref={bpmInputRef}
                  type="number"
                  aria-label="Tempo in BPM"
                  min={MIN_BPM}
                  max={MAX_BPM}
                  value={bpmEditValue}
                  onChange={(e) => setBpmEditValue(e.target.value)}
                  onKeyDown={handleBpmKeyDown}
                  onBlur={handleBpmBlur}
                  className="w-12 px-1 py-0.5 text-xs bg-sas-panel border border-sas-accent rounded-sm text-sas-text text-center focus:outline-none"
                  disabled={isUpdatingBpm}
                />
              ) : canEditTempo && onTempoChange ? (
                <button
                  onClick={handleStartBpmEdit}
                  className="text-sas-text text-xs font-semibold hover:text-sas-accent hover:underline cursor-pointer transition-colors"
                  title="Click to edit BPM"
                  disabled={isUpdatingBpm}
                >
                  {isUpdatingBpm ? '...' : tempo}
                </button>
              ) : (
                <button
                  onClick={handleBpmLockedClick}
                  className="text-sas-text text-xs font-semibold flex items-center gap-1 hover:text-sas-accent cursor-pointer transition-colors"
                  title={tempoHeldBy ?? 'BPM locked - delete audio tracks to edit'}
                >
                  {tempo}
                  <span className="text-sas-brass text-[10px]">🔒</span>
                </button>
              )}
              {tempo !== undefined && isExtractedBpmDifferent(extractedBpm, tempo) && (
                <span className="text-[10px] text-sas-muted italic opacity-60" title="Scene's original extracted BPM">
                  ({parseExtractedBpm(extractedBpm)} BPM)
                </span>
              )}
            </div>
          )}

          {/* Scene length (bars) — read-only mirror of the active scene's
              length. The editable control is the Bars selector in
              LoopWorkstation; this just reflects the real value so the contract
              panel never disagrees with it (previously a hardcoded "4" stub). */}
          {!hideBarsReadout && tempo !== undefined && (
            <div className="flex items-center gap-1">
              <span className="text-sas-muted text-xs uppercase tracking-wide">Bars:</span>
              <span className="text-xs text-sas-text" data-testid="contract-bars-display">{bars}</span>
            </div>
          )}

          {progression.locked && (
            <span className="text-sas-brass text-xs" title="Progression locked">
              🔒
            </span>
          )}
        </div>
      </div>

      {/* Genre input row - below header */}
      {tempo !== undefined && (
        <div className="flex items-center gap-2 mb-2 min-w-0">
          <span className="text-sas-muted text-xs uppercase tracking-wide shrink-0">Genre:</span>
          <input
            type="text"
            value={genre || ''}
            readOnly
            placeholder="Set by the scene's description"
            data-testid="genre-input"
            aria-label="Genre"
            className="flex-1 min-w-0 px-1 py-0.5 text-xs bg-sas-panel border border-sas-border rounded-sm text-sas-text placeholder-sas-muted/60 cursor-default opacity-75"
          />
        </div>
      )}

      {/* Chords grid - one row per bar in the scene (cellsPerBar slots per bar —
          the meter's numerator, 4 for 4/4). Row count is max(bars, chords/cellsPerBar)
          as a defensive measure: if `bars` is ever momentarily stale relative to the
          chord array (e.g. a renderer state desync right after a bar-length regen),
          we still render every generated bar rather than truncating an N-bar
          progression to the stale bar count. */}
      <div
        ref={gridRef}
        data-testid="chord-display"
        className="space-y-1"
        onKeyDown={(e): void => {
          if (e.key !== 'Escape' || openPickerBar === null) return;
          e.stopPropagation();
          closePicker();
        }}
      >
        {Array.from({ length: Math.max(bars, Math.floor((progression.chords?.length ?? 0) / cellsPerBar)) }, (_, barIndex) => {
          // Get this bar's slot chords (one stored entry per denominator beat)
          const startIdx = barIndex * cellsPerBar;
          const barChords = progression.chords.slice(startIdx, startIdx + cellsPerBar);
          const isPickerOpen = openPickerBar === barIndex;
          const isBarPlaying = highlightBarIndex === barIndex;
          const canClick = !progression.locked && !isGenerating && !!onChordChange;

          // Convert ChordSymbol to string for display
          const getChordString = (chord: unknown): string => {
            if (typeof chord === 'string') return chord;
            if (chord && typeof chord === 'object' && 'root' in chord) {
              const chordObj = chord as { root: string; quality?: string };
              return `${chordObj.root}:${chordObj.quality || 'maj'}`;
            }
            return '';
          };

          return (
            <div key={barIndex} className="relative">
              <div
                className="flex gap-0.5 min-w-0"
                data-testid={`chord-bar-${barIndex}`}
                data-bar-playing={isBarPlaying ? 'true' : undefined}
              >
                {/* Bar number */}
                <span className="text-sas-muted text-xs w-4 shrink-0">{barIndex + 1}:</span>

                {/* cellsPerBar beat cells — each renders AND edits its own
                    slot's chord (the grid's resolution IS the storage
                    resolution). Click a cell to change that slot; a full-bar
                    change is cellsPerBar clicks. Multi-group meters mark each
                    accent-group start (after slot 0) with a slightly wider gap
                    (`ml-1` vs the grid's gap-0.5) so e.g. 6/8 reads as 3+3. */}
                <div className="flex-1 min-w-0 flex gap-0.5">
                  {barChords.map((chord, beatIndex) => {
                    const chordStr = getChordString(chord);
                    const isBeatPickTarget = isPickerOpen && openPickerBeat === beatIndex;
                    const isGroupStart = groupStartSlots.has(beatIndex);
                    const Cell = canClick ? 'button' : 'div';
                    return (
                      <Cell
                        key={startIdx + beatIndex}
                        data-testid={`chord-beat-${barIndex}-${beatIndex}`}
                        data-group-start={isGroupStart ? 'true' : undefined}
                        title={canClick ? `Change the chord on beat ${beatIndex + 1} of bar ${barIndex + 1}` : undefined}
                        {...(canClick && {
                          type: 'button' as const,
                          onClick: (): void => handleBeatClick(barIndex, beatIndex),
                          'aria-label': `Bar ${barIndex + 1}, beat ${beatIndex + 1}: ${chordStr}`,
                          'aria-expanded': isBeatPickTarget,
                        })}
                        className={`flex-1 text-center border rounded-sm ${cellPadClass} py-0.5 text-xs min-w-0 transition-colors${
                          isGroupStart ? ' ml-1' : ''
                        } ${
                          canClick ? 'cursor-pointer hover:border-sas-accent' : ''
                        } ${
                          isBarPlaying
                            ? 'bg-sas-accent text-sas-bg border-sas-accent shadow-[0_0_8px_rgba(255,255,255,0.2)]'
                            : isBeatPickTarget
                              ? 'bg-sas-accent/40 border-sas-accent text-sas-text'
                              : 'bg-sas-panel border-sas-border text-sas-text'
                        }`}
                      >
                        {chordStr}
                      </Cell>
                    );
                  })}

                  {/* Fill empty slots if fewer than cellsPerBar chords */}
                  {barChords.length < cellsPerBar && Array(cellsPerBar - barChords.length).fill(null).map((_, i) => {
                    const beatIndex = barChords.length + i;
                    return (
                      <div
                        key={`empty-${barIndex}-${i}`}
                        data-group-start={groupStartSlots.has(beatIndex) ? 'true' : undefined}
                        className={`flex-1 text-center bg-sas-bg border border-sas-border rounded-sm ${cellPadClass} py-0.5 text-xs text-sas-muted/75 min-w-0${
                          groupStartSlots.has(beatIndex) ? ' ml-1' : ''
                        }`}
                      >
                        -
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Chord picker dropdown — always scoped to the clicked beat */}
              {isPickerOpen && openPickerBeat !== null && diatonicChordOptions.length > 0 && (
                <div
                  ref={pickerRef}
                  data-testid={`chord-picker-${barIndex}`}
                  className="absolute left-4 right-0 z-10 mt-0.5 flex max-sm:flex-wrap items-center gap-0.5 bg-sas-panel-alt border border-sas-border rounded-sm p-1"
                >
                  <span
                    data-testid={`chord-picker-beat-scope-${barIndex}`}
                    className="text-[10px] text-sas-accent whitespace-nowrap px-0.5"
                    title={`Sets beat ${openPickerBeat + 1} of bar ${barIndex + 1}`}
                  >
                    beat {openPickerBeat + 1}
                  </span>
                  {diatonicChordOptions.map((chord: string) => {
                    const pickTargetStr = getChordString(barChords[openPickerBeat]);
                    return (
                      <button
                        key={chord}
                        data-testid={`chord-option-${chord}`}
                        onClick={() => handleChordSelect(barIndex, chord)}
                        className={`flex-1 max-sm:basis-auto text-center rounded-sm px-1 py-0.5 text-xs transition-colors ${
                          isSameChord(chord, pickTargetStr)
                            ? 'bg-sas-accent text-sas-bg font-semibold'
                            : 'bg-sas-panel border border-sas-border text-sas-text hover:border-sas-accent hover:text-sas-accent'
                        }`}
                      >
                        {chord}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Preview playback row — whole-note-per-bar preview of the progression
          before any tracks/MIDI are generated. Runs entirely in the renderer
          via Web Audio, independent of the engine. */}
      <div
        data-testid="chord-preview-row"
        className="mt-2 flex flex-wrap items-center justify-center gap-2"
      >
        <button
          type="button"
          data-testid="chord-preview-button"
          onClick={handlePreviewToggle}
          disabled={previewDisabled}
          title={
            previewDisabled
              ? 'No chords to preview'
              : isPreviewPlaying
                ? 'Stop preview'
                : `Preview progression at ${tempo ?? 120} BPM`
          }
          className={`flex items-center gap-1.5 px-3 py-1 rounded-sm border text-xs transition-colors ${
            previewDisabled
              ? 'bg-sas-panel border-sas-border text-sas-muted/50 cursor-not-allowed'
              : isPreviewPlaying
                ? 'bg-sas-accent border-sas-accent text-sas-bg'
                : 'bg-sas-panel-alt border-sas-border text-sas-muted hover:border-sas-accent hover:text-sas-accent'
          }`}
          aria-label={isPreviewPlaying ? 'Stop chord preview' : 'Play chord preview'}
        >
          {isPreviewPlaying ? <StopIcon className="w-3 h-3" /> : <PlayIcon className="w-3 h-3" />}
          <span>{isPreviewPlaying ? 'Stop' : 'Preview'}</span>
        </button>
        {previewError && (
          <span
            data-testid="chord-preview-error"
            className="text-[10px] text-sas-brass italic"
            title={previewError}
          >
            preview unavailable
          </span>
        )}
      </div>
    </div>
  );
};

export default ChordProgressionBar;
