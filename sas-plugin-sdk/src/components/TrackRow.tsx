/**
 * SDK TrackRow — Reusable track row component for generator plugins.
 *
 * Renders a complete track UI with prompt input, generation controls,
 * shuffle/copy, volume/pan, mute/solo, FX drawer, and visual states
 * (amber pulse for "needs generation", progress overlay, error indicator).
 *
 * Layout matches TrackInput (main branch) for visual parity.
 *
 * Depends only on PluginHost types + existing shared renderer components.
 */

import React from 'react';
import { CREATION_WAITS } from '../hooks/useOneCreation';
import { AlertCircle, ChevronDown, Dices, GripVertical, X } from 'lucide-react';
import { TrackDrawer, type DrawerTab, type TrackDrawerProps } from './TrackDrawer';
import { ConfirmDialog } from './ConfirmDialog';
import { StopGeneratingButton } from './StopGeneratingButton';
import { TrackMeterStrip } from './TrackMeterStrip';
import type { TrackLevelsHandle } from '../hooks/useTrackLevels';
import type { InstrumentDescriptor, PluginHost, SoundHistoryEntry, PluginMidiNote, TrackSoundNotice } from '../types/plugin-sdk.types';
import type { TrackRowDragProps } from '../hooks/useTrackReorder';
import { usePhoneWidth } from '../hooks/usePhoneWidth';
import { useTrackFreeze } from '../hooks/useTrackFreeze';
import { useRegenerateGuard } from '../hooks/useRegenerateGuard';
import { VolumeSlider } from './VolumeSlider';
import { PanSlider, toCompactPanLabel } from './PanSlider';
import { transposeNotes } from './PianoRollEditor';
import { SorceryProgressBar } from './SorceryProgressBar';
import { promptEnterToGenerate } from '../panel-core/panel-helpers';
import { stepStatusText, type GenerationStep } from '../panel-core/generation-progress';

function CreateProgressSpinner({ className = 'w-3.5 h-3.5' }: { className?: string }): React.ReactElement {
  return (
    <svg
      data-testid="sdk-create-progress-icon"
      className={`${className} animate-spin shrink-0`}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="2.5" strokeOpacity="0.3" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
    </svg>
  );
}

// ============================================================================
// Props
// ============================================================================

export interface SDKTrackRowProps {
  /** Track identity. `id` is the engine track id; `dbId` (the DB row id,
   *  @since SDK 3.20.0) is optional. Both are rendered as `data-track-id` /
   *  `data-track-db-id` on the row wrapper so the host can find the row to
   *  reveal it (agent auto-reveal). */
  track: { id: string; name: string; role?: string; dbId?: string };
  /** Current prompt text (optional — omit when using contentSlot). Without `onPromptChange` it is shown as the part's name. */
  prompt?: string;
  /** Playback state */
  runtimeState: { muted: boolean; solo: boolean; volume: number; pan: number; soundNotice?: TrackSoundNotice };
  /** True when ANOTHER track is soloed, so this (non-soloed) track is currently
   *  silenced. Renders the row dimmed while leaving its Mute button UNLIT — the
   *  engine's effective-mute model silences it without touching user-mute. Purely
   *  visual; does not change mute/solo state. */
  soloedOut?: boolean;
  /** Whether the unified track drawer is open. */
  drawerOpen: boolean;
  /** Which tab the drawer is showing. */
  drawerTab: DrawerTab;
  /** Switch the active drawer tab (tab-strip clicks). Omit for single-tab panels (e.g. loops = FX only). */
  onTabChange?: (tab: DrawerTab) => void;
  /** Generation in progress */
  isGenerating?: boolean;
  /** Auth state */
  isAuthenticated?: boolean;
  /** Error from last generation */
  error?: string | null;
  /** Enables shuffle/copy buttons */
  hasMidi?: boolean;
  /** Progress % (for persistence across scene switches) */
  generationProgress?: number;
  /** Live generation step (dynamic label + honest bar floor). @since SDK 3.11.0 */
  generationStep?: GenerationStep | null;
  /** For progress bar pacing */
  estimatedGenerationMs?: number;
  /** Prompt edit (optional — omit to hide prompt input) */
  onPromptChange?: (prompt: string) => void;
  /** "Create" button / Enter key (optional — omit to hide Create button) */
  onGenerate?: () => void;
  /** Create waits, because something else is being made (`useCreationWaits`). @since SDK 3.25.0 */
  createWaits?: boolean;
  /** While the track generates, "Stop" stands where "Create" does (optional). @since SDK 3.25.0 */
  onStopGenerating?: () => void;
  /** Shuffle preset (optional — omit to hide Shuffle button) */
  onShuffle?: () => void;
  /** Shuffle to the next closest acoustic cousin of the pinned anchor preset (optional). */
  onShuffleSimilar?: () => void;
  /** Duplicate track (optional — omit to hide Copy button) */
  onCopy?: () => void;
  /** Delete track. Optional — omit to hide the delete button (e.g. a composite
   *  like CrossfadeTrackRow owns a single delete for the whole pair). */
  onDelete?: () => void;
  /** Copy for the delete confirmation. Supply it when `onDelete` removes MORE
   *  than this one row (a group anchor whose ✕ takes its members with it) so
   *  the dialog says what actually goes. Omit for the stock single-track text.
   *  @since SDK 3.12.0 */
  deleteConfirm?: { title?: string; message?: React.ReactNode };
  /** Custom content replacing the prompt input (e.g., sample info display) */
  contentSlot?: React.ReactNode;
  /** Toggle mute */
  onMuteToggle: () => void;
  /** Toggle solo */
  onSoloToggle: () => void;
  /** Volume slider */
  onVolumeChange: (vol: number) => void;
  /** Pan slider */
  onPanChange: (pan: number) => void;
  /** Third-party FX section in the drawer's FX tab — pass the panel's host
   *  (self-contained; renders nothing on hosts without the surface).
   *  @since SDK 2.39.0 */
  externalFxHost?: PluginHost;
  /** Alt-track grouping controls in the drawer's FX tab (@since SDK 2.66.0) —
   *  supplied by panel-core when the panel opts into `features.altTracks`. */
  altTracks?: TrackDrawerProps['altTracks'];
  /** Open/close FX (optional — omit to hide FX button) */
  onToggleFxDrawer?: () => void;
  /** Explicitly close the drawer from any active tab (used by the drawer's close button and Escape). */
  onCloseDrawer?: () => void;
  /** Progress persistence callback */
  onProgressChange?: (pct: number) => void;
  /** Left border accent color */
  accentColor?: string;
  // --- Instrument Plugin Selection ---
  /** Current instrument display name (null/undefined = Surge XT default) */
  instrumentName?: string | null;
  /** Whether the current instrument plugin is missing from the system */
  instrumentMissing?: boolean;
  /** Open/close the drawer to a non-FX tab (the ▾ button). Omit to hide it. */
  onToggleDrawer?: () => void;
  /** Available instrument plugins for the drawer */
  availableInstruments?: InstrumentDescriptor[];
  /** Currently loaded instrument plugin ID */
  currentInstrumentPluginId?: string | null;
  /** Called when user selects an instrument from the drawer */
  onInstrumentSelect?: (pluginId: string) => void;
  /** Whether instrument scan is loading */
  instrumentsLoading?: boolean;
  /** Re-scan for instruments */
  onRefreshInstruments?: () => void;
  // --- Instrument Editor (Stage 2) ---
  /** Synth-tab sub-view: native plugin editor instead of the instrument grid. */
  editorStage?: boolean;
  /** Called when user clicks "Open Editor" */
  onShowEditor?: () => void;
  /** Called when user wants to go back from editor view */
  onBackToInstruments?: () => void;
  // --- Sound History (drawer "History" tab) ---
  /** Ordered list of sounds this track has had this session. */
  soundHistory?: readonly SoundHistoryEntry[];
  /** Index into soundHistory of the currently-applied sound. */
  soundHistoryCursor?: number;
  /** Restore a sound from the History tab by index. */
  onRestoreSound?: (index: number) => void;
  retryCurrentSound?: TrackDrawerProps['retryCurrentSound'];
  /** Toggle the favorite (⭐) flag on a history entry. */
  onToggleFavorite?: (index: number) => void;
  /** Open the drawer's sound-import picker; omit to hide the button. */
  onImportSound?: () => void;
  /** Sound-import button label ("Import Sample" / "Import Preset"). */
  importSoundLabel?: string;
  /**
   * Apply a picked source sound to this track (@since SDK 3.1.0). Wiring it
   * turns the drawer's Import tab into an inline scene → track browser instead
   * of a button that opens a modal. See TrackDrawerProps.onImportPick.
   */
  onImportPick?: TrackDrawerProps['onImportPick'];
  /** The sounds the user saved by name. See TrackDrawerProps.mySounds. */
  mySounds?: TrackDrawerProps['mySounds'];
  /**
   * Linked-group hint (@since SDK 2.48.0): when set, the drawer shows this
   * info line on every tab and the Shuffle button gains a small 🔗 marker +
   * a title suffix. Undefined (all single-track panels) renders nothing.
   */
  linkedSoundHint?: string;
  /**
   * One-shot linked sync (@since SDK 2.48.0): presence renders a "→ All"
   * button next to Shuffle that pushes THIS row's current sound to every
   * linked sibling. The affordance for patch changes made inside a custom
   * plugin's own editor (Kontakt / Diva…), which fire no change event —
   * and the only sound-propagation control that works on such tracks,
   * since Shuffle is Surge-only.
   */
  onSyncSoundToGroup?: () => void;
  // --- Edit tab (piano-roll MIDI editor) ---
  /** Current MIDI notes for the piano-roll editor (the 'edit' tab). */
  editNotes?: readonly PluginMidiNote[];
  /** Persist edited notes; PRESENCE of this callback enables the Edit tab. */
  onNotesChange?: (notes: PluginMidiNote[]) => void;
  /** Scene length in bars (piano-roll grid width). */
  editBars?: number;
  /** Scene BPM (piano-roll audition timing). */
  editBpm?: number;
  /**
   * QUARTER notes per bar for the piano-roll grid (the scene meter's
   * `parseTimeSignature(ts).quarterNotesPerBar`; fractional for odd /8
   * meters). Default 4 (4/4). @since SDK 2.50.0
   */
  editBeatsPerBar?: number;
  /** Snap step in quarter notes for the piano roll (default 0.25). */
  editSnap?: number;
  /** Optional single-note preview when the user adds a note. */
  onAuditionNote?: (pitch: number, velocity: number, durationMs: number) => void;
  // --- Drag-to-reorder ---
  /** Drag props from {@link useTrackReorder}. When present, renders the grip
   *  handle and makes the row a drop target. Omit for non-reorderable lists. */
  drag?: TrackRowDragProps;
  // --- Per-track peak meter (cosmetic) ---
  /** Shared meter handle from `useTrackLevels(host, isPlaying)`. When present,
   *  a thin peak meter welds to the bottom of the row. Omit to hide it. */
  levels?: TrackLevelsHandle;
}

// ============================================================================
// Component
// ============================================================================

export function TrackRow({
  track,
  prompt,
  runtimeState,
  soloedOut = false,
  drawerOpen,
  drawerTab,
  onTabChange,
  isGenerating = false,
  createWaits = false,
  isAuthenticated = false,
  error,
  hasMidi = false,
  generationProgress = 0,
  generationStep = null,
  estimatedGenerationMs = 15000,
  onPromptChange,
  onGenerate,
  onStopGenerating,
  onShuffle,
  onShuffleSimilar,
  onCopy,
  onDelete,
  deleteConfirm,
  contentSlot,
  onMuteToggle,
  onSoloToggle,
  onVolumeChange,
  onPanChange,
  externalFxHost,
  altTracks,
  onToggleFxDrawer,
  onCloseDrawer,
  onProgressChange,
  accentColor = '#A78BFA',
  instrumentName,
  instrumentMissing,
  onToggleDrawer,
  availableInstruments,
  currentInstrumentPluginId,
  onInstrumentSelect,
  instrumentsLoading,
  onRefreshInstruments,
  editorStage,
  onShowEditor,
  onBackToInstruments,
  soundHistory,
  soundHistoryCursor,
  onRestoreSound,
  retryCurrentSound,
  onToggleFavorite,
  onImportSound,
  importSoundLabel,
  onImportPick,
  mySounds,
  linkedSoundHint,
  onSyncSoundToGroup,
  editNotes,
  onNotesChange,
  editBars,
  editBpm,
  editBeatsPerBar,
  editSnap,
  onAuditionNote,
  drag,
  levels,
}: SDKTrackRowProps): React.ReactElement {
  const { muted: isMuted, solo: isSoloed, volume: currentVolume, pan: currentPan, soundNotice } = runtimeState;

  // Guard the (irreversible) delete behind a confirmation modal — the bare "x"
  // was one stray click away from losing a track's MIDI + sound.
  const [confirmDelete, setConfirmDelete] = React.useState(false);

  // The generating overlay must stop where the right-hand button grid starts,
  // but the grid's width varies per panel (optional Create/Copy/Shuffle/→ All/
  // freeze badge/FX/▾), so no fixed reservation fits every panel. Measure the
  // grid's left edge inside the row and size the overlay to it; until measured
  // (first paint, jsdom) fall back to the legacy fixed right-44 reservation.
  // Only while the overlay shows: the first read lays out the whole page, and a
  // scene switch mounts every row at once.
  const rowRef = React.useRef<HTMLDivElement | null>(null);
  const controlsRef = React.useRef<HTMLDivElement | null>(null);
  const [controlsLeft, setControlsLeft] = React.useState<number | null>(null);

  React.useLayoutEffect(() => {
    const controls = controlsRef.current;
    if (!isGenerating || !controls) return undefined;
    const measure = (): void => {
      const left = controls.offsetLeft;
      setControlsLeft(left > 0 ? left : null);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(controls);
    if (rowRef.current) observer.observe(rowRef.current);
    return () => observer.disconnect();
  }, [isGenerating]);

  // Freeze state lives HERE (the row never unmounts while its drawer does) —
  // shared by the ❄ button below and the drawer's Freeze tab (@since 2.47.0).
  // Inert on hosts without the freeze surface.
  const phone = usePhoneWidth();
  const freeze = useTrackFreeze(externalFxHost, track.id);
  const promptInputRef = React.useRef<HTMLInputElement | null>(null);

  // Mobile single-operation focus state (<640px):
  // - New/empty tracks (!hasMidi) or actively generating tracks take center stage as a Hero Focus Card.
  // - The moment generation completes (isGenerating: true -> false with hasMidi && !error), the card
  //   automatically blurs the mobile keyboard and reverts out of focus into a compact playing strip.
  // - Tapping any compact strip focuses THAT single track and folds all sibling tracks.
  const MOBILE_FOCUS_EVENT = 'sas:mobile-track-focus';
  const [mobileFocused, setMobileFocused] = React.useState<boolean>(() => !hasMidi || isGenerating);
  const [anotherTrackFocused, setAnotherTrackFocused] = React.useState<boolean>(false);
  const prevGeneratingRef = React.useRef<boolean>(isGenerating);
  const foldOnceMadeRef = React.useRef<boolean>(false);
  const autoFocusedNewRef = React.useRef<boolean>(false);

  const broadcastMobileFocus = React.useCallback(
    (focusedId: string | null): void => {
      if (typeof window === 'undefined') return;
      window.dispatchEvent(new CustomEvent(MOBILE_FOCUS_EVENT, { detail: { trackId: focusedId } }));
    },
    [],
  );

  const claimMobileFocus = React.useCallback((): void => {
    setMobileFocused(true);
    setAnotherTrackFocused(false);
    broadcastMobileFocus(track.id);
  }, [broadcastMobileFocus, track.id]);

  const releaseMobileFocus = React.useCallback((): void => {
    if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    setMobileFocused(false);
    broadcastMobileFocus(null);
  }, [broadcastMobileFocus]);

  React.useEffect(() => {
    if (!phone || typeof window === 'undefined') return undefined;
    const onFocusChanged = (event: Event): void => {
      const focusedId = (event as CustomEvent<{ trackId: string | null }>).detail?.trackId ?? null;
      if (focusedId === null) {
        setAnotherTrackFocused(false);
      } else if (focusedId === track.id) {
        setMobileFocused(true);
        setAnotherTrackFocused(false);
      } else {
        setMobileFocused(false);
        setAnotherTrackFocused(true);
      }
    };
    window.addEventListener(MOBILE_FOCUS_EVENT, onFocusChanged);
    return () => window.removeEventListener(MOBILE_FOCUS_EVENT, onFocusChanged);
  }, [phone, track.id]);

  // Auto-focus newly added empty track on mobile and claim single-operation stage
  React.useEffect(() => {
    if (!phone) return;
    if (!hasMidi || isGenerating || drawerOpen) {
      setMobileFocused(true);
      broadcastMobileFocus(track.id);
    }
    if (!hasMidi && !isGenerating && !autoFocusedNewRef.current) {
      autoFocusedNewRef.current = true;
      window.requestAnimationFrame(() => {
        rowRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        promptInputRef.current?.focus();
      });
    }
  }, [phone, hasMidi, isGenerating, drawerOpen, broadcastMobileFocus, track.id]);

  // Auto-revert out of focus as soon as MIDI generation succeeds! On a slow phone the notes come a moment after its end.
  React.useEffect(() => {
    const wasGenerating = prevGeneratingRef.current;
    prevGeneratingRef.current = isGenerating;
    if (isGenerating || error) foldOnceMadeRef.current = false;
    else if (wasGenerating) foldOnceMadeRef.current = true;
    if (!phone) return;
    if (foldOnceMadeRef.current && hasMidi) {
      foldOnceMadeRef.current = false;
      if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
      setMobileFocused(false);
      broadcastMobileFocus(null);
    }
  }, [phone, isGenerating, hasMidi, error, broadcastMobileFocus]);

  // ❄ is a TOGGLE, not an ornament (@since 3.3.0). It renders on every
  // freezable track — live ones included, dimmed — so freezing is one click
  // from the row instead of three through the drawer. Deliberately NO
  // confirmation: freeze is fully reversible (unfreeze restores the chain,
  // and the stem is kept for an instant re-freeze), so a modal would only
  // tax the common case. `state === null` means the host has no freeze
  // surface, or the read was refused (sample/audio rows) — nothing renders.
  // `freezable === false` is the host saying "this track can never freeze"
  // (transition scenes); older hosts omit the field and keep the old
  // always-offer behaviour.
  const freezeState = freeze.state;
  const showFreeze = freeze.enabled && !!freezeState && freezeState.freezable !== false;
  const freezeBadge = !freezeState
    ? null
    : freezeState.frozen
      ? freezeState.missingDeps.length > 0
        ? ('missing' as const)
        : freezeState.stale
          ? ('stale' as const)
          : ('frozen' as const)
      : ('live' as const);
  // Unfreeze REBUILDS the plugin chain, so it cannot run while the plugins it
  // recorded are provably missing — the only state where the toggle is inert.
  const freezeBlocked = freezeBadge === 'missing';
  const freezeBusy = freeze.busy !== null;

  // "Needs generation" = has prompt, no MIDI yet, not currently generating
  const needsGeneration = !!(prompt?.trim() && !hasMidi && !isGenerating);

  // Generating over existing MIDI is an unrecoverable overwrite (pattern +
  // piano-roll edits), and "Create" looks identical either way — so the second
  // press asks first. A track with no MIDI yet still generates on one click.
  const regenerate = useRegenerateGuard({
    hasMidi,
    onGenerate,
    subject: track.name?.trim() || 'This track',
    testIdPrefix: 'track-regenerate-confirm',
  });

  // The two row buttons open the SAME unified drawer to different tabs:
  // FX → the 'fx' tab; ▾ → a non-FX tab (History/Pick/Import).
  const fxTabOpen = drawerOpen && drawerTab === 'fx';
  const soundTabOpen = drawerOpen && drawerTab !== 'fx';
  const closeDrawer = onCloseDrawer ?? (drawerTab === 'fx' ? onToggleFxDrawer : onToggleDrawer) ?? onToggleFxDrawer ?? onToggleDrawer;

  // What a screen reader calls this row's controls, which show one letter or a sign.
  const spokenName = track.name?.trim() || 'track';
  const freezeLabel = freezeState?.frozen ? `Unfreeze ${spokenName}` : `Freeze ${spokenName}`;

  // Immediate synchronous latch on Create tap so rapid double-taps on mobile touchscreens
  // never fire twice before async generation state flips `isGenerating` to true.
  const [pendingGenerate, setPendingGenerate] = React.useState(false);
  React.useEffect(() => {
    if (isGenerating || createWaits || error) {
      setPendingGenerate(false);
    }
  }, [isGenerating, createWaits, error, hasMidi]);

  const busyCreating = isGenerating || pendingGenerate;
  const createOff = !isAuthenticated || busyCreating || createWaits || !prompt?.trim();

  const handleGenerateClick = React.useCallback((): void => {
    if (createOff) return;
    if (!hasMidi) {
      setPendingGenerate(true);
      if (typeof window !== 'undefined') {
        window.setTimeout(() => setPendingGenerate(false), 1500);
      }
    }
    regenerate.request();
  }, [createOff, hasMidi, regenerate]);

  const handleKeyDown = promptEnterToGenerate(handleGenerateClick, !onGenerate || busyCreating || createWaits);

  // Mobile 1-tap Octave Down / Up (-12 / +12 semitones) for pitched MIDI tracks (Synths/Bass/Pads/Arps).
  // Uses live `editNotes` when already hydrated, or lazy-reads from `externalFxHost.readMidiNotes` after reload.
  const [octaveBusy, setOctaveBusy] = React.useState(false);
  const canOctaveDown =
    !editNotes || editNotes.length === 0 || editNotes.every((n) => n.pitch - 12 >= 0);
  const canOctaveUp =
    !editNotes || editNotes.length === 0 || editNotes.every((n) => n.pitch + 12 <= 127);

  const handleMobileOctaveShift = React.useCallback(
    async (deltaSemitones: -12 | 12): Promise<void> => {
      if (!onNotesChange || !hasMidi || busyCreating || octaveBusy) return;
      let sourceNotes: readonly PluginMidiNote[] = editNotes ?? [];
      if (sourceNotes.length === 0 && typeof externalFxHost?.readMidiNotes === 'function') {
        setOctaveBusy(true);
        try {
          const res = await externalFxHost.readMidiNotes(track.id);
          sourceNotes = res.clips[0]?.notes ?? [];
        } catch {
          sourceNotes = [];
        } finally {
          setOctaveBusy(false);
        }
      }
      if (sourceNotes.length === 0) return;
      const inBounds = sourceNotes.every(
        (n) => n.pitch + deltaSemitones >= 0 && n.pitch + deltaSemitones <= 127,
      );
      if (!inBounds) {
        externalFxHost?.showToast?.(
          'info',
          'Octave limit reached',
          deltaSemitones < 0
            ? 'Notes cannot shift another octave lower without clipping.'
            : 'Notes cannot shift another octave higher without clipping.',
        );
        return;
      }
      onNotesChange(transposeNotes(sourceNotes, deltaSemitones));
    },
    [onNotesChange, hasMidi, busyCreating, octaveBusy, editNotes, externalFxHost, track.id],
  );

  // Brass for "needs generation": it pulses three times and then stands still.
  const borderColorStyle = needsGeneration
    ? undefined // handled by className animation
    : accentColor;

  const borderClass = needsGeneration
    ? 'border-sas-brass animate-notice'
    : 'border-sas-border';

  // Shared 24px (h-6) desktop cell geometry so every button across Row 1 & Row 2 snaps to an exact hardware grid.
  const CELL_BASE =
    'h-6 rounded-sm text-[11px] leading-none font-medium inline-flex items-center justify-center transition-colors border select-none';

  // The buttons, named: a phone has them in another order than a wide window.
  const createButton = onGenerate && isGenerating && onStopGenerating ? (
      <StopGeneratingButton onStop={onStopGenerating} className="w-full h-6 text-[11px] leading-none inline-flex items-center justify-center" />
    ) : onGenerate && (
      <button
        type="button"
        data-testid="sdk-generate-button"
        onClick={handleGenerateClick}
        disabled={createOff}
        aria-busy={busyCreating || createWaits || undefined}
        className={`w-full gap-1 ${CELL_BASE} ${
          createOff
            ? 'bg-sas-panel border-sas-border text-sas-muted/40 cursor-not-allowed'
            : needsGeneration
              ? 'bg-sas-brass/25 border-sas-brass text-sas-brass hover:bg-sas-brass hover:text-sas-bg animate-notice font-semibold'
              : hasMidi
                ? 'bg-sas-panel border-sas-accent/55 text-sas-accent hover:bg-sas-accent hover:border-sas-accent hover:text-sas-bg'
                : 'bg-sas-accent/20 border-sas-accent text-sas-accent hover:bg-sas-accent hover:text-sas-bg font-semibold'
        }`}
        title={
          !isAuthenticated
            ? 'Please log in'
            : busyCreating
              ? 'Generating...'
              : createWaits
                ? CREATION_WAITS
              : hasMidi
                ? 'Regenerate MIDI — replaces the current pattern (keeps sound)'
                : 'Generate MIDI'
        }
      >
        {(busyCreating || createWaits) && <CreateProgressSpinner className="w-3 h-3" />}
        <span>{busyCreating ? 'Creating' : hasMidi ? 'Re-gen' : 'Create'}</span>
      </button>
    );
  const copyButton = onCopy && (
      <button
        type="button"
        data-testid="sdk-copy-button"
        onClick={onCopy}
        disabled={!hasMidi || isGenerating}
        className={`w-full ${CELL_BASE} ${
          !hasMidi || isGenerating
            ? 'bg-sas-panel border-sas-border text-sas-muted/35 cursor-not-allowed'
            : 'bg-sas-panel border-sas-border text-sas-muted hover:border-sas-accent hover:text-sas-accent'
        }`}
        title={hasMidi ? 'Duplicate track with different preset' : 'Generate MIDI first'}
      >
        Copy
      </button>
    );
  // Mute stays interactive during generation: users often regenerate
  // because they dislike the current sound and want to silence the
  // track while the new MIDI conjures. Solo + the rest stay disabled.
  const muteButton = (
      <button
        type="button"
        data-testid="sdk-mute-button"
        onClick={onMuteToggle}
        className={`w-7 ${CELL_BASE} font-bold ${
          isMuted
            ? 'bg-sas-danger border-sas-danger text-sas-bg'
            : 'bg-sas-panel border-sas-border text-sas-muted hover:border-sas-danger/70 hover:text-sas-text'
        }`}
        title={isMuted ? 'Unmute track' : 'Mute track'}
        aria-label={`Mute ${spokenName}`}
        aria-pressed={isMuted}
      >
        M
      </button>
  );
  const deleteButton = onDelete && (
      <button
        type="button"
        data-testid="sdk-delete-button"
        onClick={() => setConfirmDelete(true)}
        className={`w-7 ${CELL_BASE} bg-sas-panel border-sas-border text-sas-muted/70 hover:border-sas-danger/70 hover:bg-sas-danger/15 hover:text-sas-danger`}
        title="Delete track"
        aria-label={`Delete ${spokenName}`}
      >
        <X className="w-3.5 h-3.5" strokeWidth={2.25} />
      </button>
    );
  const shuffleDisabled = !hasMidi || isGenerating || !!currentInstrumentPluginId;
  const shuffleButton = onShuffle && (
    onShuffleSimilar ? (
      <div className="grid grid-cols-2 gap-1 w-full h-6" role="group" aria-label="Sound shuffle">
        <button
          type="button"
          data-testid="sdk-shuffle-button"
          onClick={onShuffle}
          disabled={shuffleDisabled}
          aria-label={`Shuffle sound for ${spokenName}`}
          className={`relative w-full ${CELL_BASE} ${
            shuffleDisabled
              ? 'bg-sas-panel border-sas-border text-sas-muted/35 cursor-not-allowed'
              : 'bg-sas-panel border-sas-border text-sas-muted hover:border-sas-accent hover:text-sas-accent'
          }`}
          title={
            currentInstrumentPluginId
              ? 'Shuffle only works with default instrument'
              : hasMidi
                ? linkedSoundHint
                  ? `Random sound (keep MIDI) — ${linkedSoundHint}`
                  : 'Random sound (keep MIDI)'
                : 'Generate MIDI first'
          }
        >
          <Dices className="w-3.5 h-3.5" strokeWidth={2} />
          {linkedSoundHint && (
            <span
              aria-hidden
              data-testid="sdk-shuffle-linked-marker"
              className="absolute -top-1 -right-1 text-[8px] leading-none"
            >
              🔗
            </span>
          )}
        </button>
        <button
          type="button"
          data-testid="sdk-shuffle-similar-button"
          onClick={onShuffleSimilar}
          disabled={shuffleDisabled}
          aria-label={`Similar sound for ${spokenName}`}
          title={
            currentInstrumentPluginId
              ? 'Similar shuffle only works with default instrument'
              : hasMidi
                ? 'Try a similar sound — walk acoustic neighbors of current patch (keep MIDI)'
                : 'Generate MIDI first'
          }
          className={`w-full ${CELL_BASE} text-xs font-bold ${
            shuffleDisabled
              ? 'bg-sas-panel border-sas-border text-sas-muted/35 cursor-not-allowed'
              : 'bg-sas-panel border-sas-border text-sas-accent/90 hover:border-sas-accent hover:bg-sas-accent/15 hover:text-sas-accent'
          }`}
        >
          ≈
        </button>
      </div>
    ) : (
      <button
        type="button"
        data-testid="sdk-shuffle-button"
        onClick={onShuffle}
        disabled={shuffleDisabled}
        aria-label={`Shuffle sound for ${spokenName}`}
        className={`relative w-full ${CELL_BASE} ${
          shuffleDisabled
            ? 'bg-sas-panel border-sas-border text-sas-muted/35 cursor-not-allowed'
            : 'bg-sas-panel border-sas-border text-sas-muted hover:border-sas-accent hover:text-sas-accent'
        }`}
        title={
          currentInstrumentPluginId
            ? 'Shuffle only works with default instrument'
            : hasMidi
              ? linkedSoundHint
                ? `Random sound (keep MIDI) — ${linkedSoundHint}`
                : 'Random sound (keep MIDI)'
              : 'Generate MIDI first'
        }
      >
        <Dices className="w-3.5 h-3.5" strokeWidth={2} />
        {linkedSoundHint && (
          <span
            aria-hidden
            data-testid="sdk-shuffle-linked-marker"
            className="absolute -top-1 -right-1 text-[8px] leading-none"
          >
            🔗
          </span>
        )}
      </button>
    )
  );
  const syncButton = onSyncSoundToGroup && (
      <button
        type="button"
        data-testid="sdk-sync-sound-button"
        onClick={onSyncSoundToGroup}
        disabled={isGenerating}
        className={`px-2 ${CELL_BASE} whitespace-nowrap ${
          isGenerating
            ? 'bg-sas-panel border-sas-border text-sas-muted/35 cursor-not-allowed'
            : 'bg-sas-panel border-sas-border text-sas-muted hover:border-sas-accent hover:text-sas-accent'
        }`}
        title="Apply THIS part's current sound to all linked parts — use after picking a patch inside the plugin's own editor"
      >
        → All
      </button>
    );
  const freezeButton = showFreeze && freezeBadge && (
      <button
        type="button"
        data-testid="sdk-track-freeze-badge"
        aria-label={freezeLabel}
        disabled={freezeBusy || freezeBlocked || isGenerating}
        onClick={() => {
          void (freezeState?.frozen ? freeze.unfreeze() : freeze.freeze());
        }}
        className={`w-full ${CELL_BASE} bg-sas-panel border-sas-border ${
          freezeBusy
            ? 'text-sas-muted/40 cursor-wait animate-pulse'
            : freeze.error
              ? 'text-sas-danger border-sas-danger/50'
              : freezeBadge === 'frozen'
                ? 'text-sas-accent border-sas-accent/60 bg-sas-accent/10 hover:bg-sas-accent/20'
                : freezeBadge === 'live'
                  ? 'text-sas-muted/75 hover:text-sas-accent hover:border-sas-accent'
                  : freezeBlocked
                    ? 'text-sas-brass cursor-not-allowed'
                    : 'text-sas-brass border-sas-brass/50 hover:bg-sas-brass/10'
        }`}
        title={
          freezeBusy
            ? freeze.busy === 'freeze'
              ? 'Rendering stem… (playback stops while it renders)'
              : 'Unfreezing…'
            : freeze.error
              ? `Freeze failed: ${freeze.error} (click to retry)`
              : freezeBadge === 'frozen'
                ? 'Frozen — playing the rendered stem (mixer stays live). Click to unfreeze.'
                : freezeBadge === 'stale'
                  ? 'Frozen (stale) — sound edited since the stem rendered. Click to unfreeze, or re-freeze from the drawer.'
                  : freezeBadge === 'missing'
                    ? `Frozen — cannot unfreeze: plugin(s) missing on this machine: ${freezeState?.missingDeps.map((d) => d.name).join(', ')}`
                    : 'Freeze track — renders its sound to a stem so it costs no CPU (playback stops while it renders)'
        }
      >
        {freezeBadge === 'stale' ? '⚠❄' : freezeBadge === 'missing' ? '❄!' : !phone ? '❄' : freezeBadge === 'frozen' ? 'Frozen' : 'Freeze'}
      </button>
    );
  const fxButton = onToggleFxDrawer && (
      <button
        type="button"
        data-testid="sdk-fx-button"
        onClick={onToggleFxDrawer}
        disabled={isGenerating}
        className={`w-full ${CELL_BASE} ${
          isGenerating
            ? 'bg-sas-panel border-sas-border text-sas-muted/40 cursor-not-allowed'
            : fxTabOpen
              ? 'bg-sas-accent border-sas-accent text-sas-bg font-semibold'
              : 'bg-sas-panel border-sas-border text-sas-muted hover:border-sas-accent hover:text-sas-accent'
        }`}
        title={fxTabOpen ? 'Hide FX controls' : 'Show FX controls'}
        aria-label={`FX of ${spokenName}`}
        aria-expanded={fxTabOpen}
      >
        FX
      </button>
    );
  const soloButton = (
      <button
        type="button"
        data-testid="sdk-solo-button"
        onClick={onSoloToggle}
        disabled={isGenerating}
        className={`w-7 ${CELL_BASE} font-bold ${
          isGenerating
            ? 'bg-sas-panel border-sas-border text-sas-muted/40 cursor-not-allowed'
            : isSoloed
              ? 'bg-sas-brass border-sas-brass text-sas-bg'
              : 'bg-sas-panel border-sas-border text-sas-muted hover:border-sas-brass/70 hover:text-sas-text'
        }`}
        title={isSoloed ? 'Unsolo track' : 'Solo track'}
        aria-label={`Solo ${spokenName}`}
        aria-pressed={isSoloed}
      >
        S
      </button>
  );
  const soundButton = onToggleDrawer && (
      <button
        type="button"
        data-testid="sdk-plugin-button"
        onClick={onToggleDrawer}
        disabled={isGenerating}
        className={`w-7 ${CELL_BASE} ${
          isGenerating
            ? 'bg-sas-panel border-sas-border text-sas-muted/40 cursor-not-allowed'
            : soundTabOpen
              ? 'bg-sas-accent border-sas-accent text-sas-bg'
              : instrumentMissing
                ? 'bg-sas-brass/20 border-sas-brass/50 text-sas-brass hover:bg-sas-brass/40'
                : 'bg-sas-panel border-sas-border text-sas-muted hover:border-sas-accent hover:text-sas-accent'
        }`}
        title={`Sound — presets & history${instrumentMissing ? ' (instrument missing)' : ''}`}
        aria-label={`Sound of ${spokenName}${instrumentMissing ? ' (instrument missing)' : ''}`}
        aria-expanded={soundTabOpen}
      >
        {phone ? 'Sound' : <ChevronDown className="w-3.5 h-3.5" strokeWidth={2.5} />}
      </button>
    );

  const activeSoundLabel =
    soundHistory && typeof soundHistoryCursor === 'number' && soundHistoryCursor >= 0
      ? soundHistory[soundHistoryCursor]?.label ?? null
      : soundHistory && soundHistory.length > 0
        ? soundHistory[soundHistory.length - 1]?.label ?? null
        : instrumentName ?? null;

  const isDrumFamily = importSoundLabel === 'Import Sample' || accentColor === '#F59E0B' || accentColor === '#FB923C';
  const starterIdeas = isDrumFamily
    ? ['Punchy techno kick', 'Crispy 16th high hats', 'Tight backbeat clap', 'Syncopated perc']
    : ['Driving techno bass', 'Dark lush pad', 'Hypnotic acid lead', 'Plucky chord arp'];
  const effectiveMobileFocused = mobileFocused || !hasMidi || isGenerating || Boolean(drawerOpen) || Boolean(error);

  return (
    <div
      data-testid="sdk-track-row-wrapper"
      data-track-id={track.id}
      data-track-db-id={track.dbId}
      data-track-role={track.role}
      className="w-full"
      {...(drag?.rowProps ?? {})}
    >
      {phone && !contentSlot && onGenerate && onPromptChange ? (
        effectiveMobileFocused ? (
          <div
            data-testid="sdk-track-row"
            data-mobile-card="focused"
            ref={rowRef}
            className={`relative ${drawerOpen ? 'rounded-t-xl border-b-0' : 'rounded-xl'} border-2 p-3.5 w-full bg-sas-panel shadow-[0_10px_28px_rgba(0,0,0,0.55)] space-y-3 transition-colors duration-150 ${
              needsGeneration ? 'border-sas-brass/90' : 'border-sas-accent/60'
            }`}
            style={
              !needsGeneration && borderColorStyle
                ? { borderColor: borderColorStyle }
                : undefined
            }
          >
            {/* Header: focused operation label + active sound pill + Back / Done / Cancel */}
            <div className="flex items-center justify-between gap-2 min-w-0">
              <div className="flex items-center gap-1.5 min-w-0">
                <span
                  className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider shrink-0 bg-sas-accent/15 text-sas-accent border border-sas-accent/30"
                  style={
                    borderColorStyle && !isGenerating
                      ? { color: borderColorStyle, borderColor: `${borderColorStyle}55`, backgroundColor: `${borderColorStyle}1A` }
                      : undefined
                  }
                >
                  {isGenerating
                    ? 'Conjuring'
                    : drawerOpen
                      ? drawerTab === 'fx'
                        ? 'Track FX'
                        : 'Sound & MIDI'
                      : !hasMidi
                        ? isDrumFamily
                          ? 'New Drum'
                          : 'New Synth'
                        : track.role || (isDrumFamily ? 'Drum Layer' : 'Synth Layer')}
                </span>
                {activeSoundLabel && (
                  <span
                    data-testid="sdk-active-preset-badge"
                    title={activeSoundLabel}
                    className="text-[11px] px-2 py-0.5 rounded-full bg-sas-brass/10 border border-sas-brass/35 text-sas-brass truncate"
                  >
                    {activeSoundLabel}
                  </span>
                )}
              </div>
              {drawerOpen ? (
                <button
                  type="button"
                  data-testid={drawerTab === 'fx' ? 'sdk-fx-button' : 'sdk-plugin-button'}
                  onClick={() => closeDrawer?.()}
                  aria-expanded={true}
                  className="min-h-[36px] px-3.5 rounded-full bg-sas-accent text-sas-bg text-xs font-semibold active:scale-95 transition-transform shrink-0"
                >
                  ← Back
                </button>
              ) : hasMidi && !isGenerating ? (
                <button
                  type="button"
                  data-testid="sdk-mobile-done-button"
                  onClick={() => releaseMobileFocus()}
                  className="min-h-[36px] px-3.5 rounded-full bg-sas-panel-alt border border-sas-border text-xs font-semibold text-sas-accent active:scale-95 transition-transform shrink-0"
                >
                  Done
                </button>
              ) : !hasMidi && !isGenerating && onDelete ? (
                <button
                  type="button"
                  data-testid="sdk-delete-button"
                  onClick={() => setConfirmDelete(true)}
                  aria-label={`Delete ${spokenName}`}
                  className="min-h-[36px] min-w-[36px] px-2.5 rounded-full bg-sas-panel-alt border border-sas-border text-xs text-sas-muted hover:text-sas-danger shrink-0"
                >
                  Cancel
                </button>
              ) : null}
            </div>

            {/* Error banner when generation failed */}
            {error && (
              <div
                data-testid="sdk-error-indicator"
                role="alert"
                className="flex items-start gap-2 rounded-lg border border-sas-danger/50 bg-sas-danger/10 px-3 py-2 text-xs text-sas-danger"
              >
                <AlertCircle className="w-4 h-4 text-sas-danger shrink-0 mt-0.5" strokeWidth={2.5} />
                <span className="break-words">{error}</span>
              </div>
            )}

            {/* Focused Single-Operation Body: folded away when TrackDrawer (Presets / Piano Roll / FX) owns the stage! */}
            {!drawerOpen && (
              <>
            {busyCreating ? (
              <div className="space-y-2.5 py-1">
                {prompt?.trim() && (
                  <div className="text-xs text-sas-muted truncate px-0.5">
                    “{prompt.trim()}”
                  </div>
                )}
                <div data-testid="sdk-generating-overlay" className="w-full h-11 rounded-lg overflow-hidden">
                  <SorceryProgressBar
                    isLoading={true}
                    statusText={stepStatusText(generationStep) ?? 'CONJURING MIDI...'}
                    minProgress={generationStep?.percentFloor}
                    heightClass="h-full"
                    initialProgress={generationProgress}
                    onProgressChange={onProgressChange}
                    estimatedDurationMs={estimatedGenerationMs}
                  />
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    data-testid="sdk-generate-button"
                    disabled={true}
                    aria-busy="true"
                    className="flex-1 h-11 px-3 rounded-xl text-xs font-semibold border bg-sas-panel-alt border-sas-border text-sas-brass cursor-not-allowed inline-flex items-center justify-center gap-2"
                    title="Generating..."
                  >
                    <CreateProgressSpinner className="w-4 h-4 text-sas-brass" />
                    <span className="truncate">{stepStatusText(generationStep) ?? 'Creating…'}</span>
                  </button>
                  {isGenerating && onStopGenerating && (
                    <StopGeneratingButton
                      onStop={onStopGenerating}
                      className="h-11 px-4 text-xs font-semibold rounded-xl shrink-0"
                    />
                  )}
                </div>
              </div>
            ) : (
              <div className="space-y-2.5">
                <div className="relative">
                  <input
                    ref={promptInputRef}
                    type="text"
                    data-testid="sdk-prompt-input"
                    value={prompt ?? ''}
                    onChange={(e: React.ChangeEvent<HTMLInputElement>) => onPromptChange(e.target.value)}
                    onKeyDown={handleKeyDown}
                    placeholder={isDrumFamily ? 'e.g. crispy 16th high hats...' : 'e.g. driving techno bassline...'}
                    enterKeyHint="go"
                    aria-label={`Describe ${spokenName}`}
                    className="sas-input w-full h-12 pl-3.5 pr-10 text-base rounded-lg bg-sas-bg border border-sas-border focus:border-sas-accent"
                  />
                  {prompt && prompt.length > 0 && (
                    <button
                      type="button"
                      data-testid="sdk-mobile-clear-prompt"
                      aria-label="Clear prompt"
                      onClick={() => {
                        onPromptChange('');
                        promptInputRef.current?.focus();
                      }}
                      className="absolute right-1.5 top-1.5 w-9 h-9 rounded-md flex items-center justify-center text-sas-muted hover:text-sas-text"
                    >
                      ×
                    </button>
                  )}
                </div>

                {!hasMidi && (
                  <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 -mx-0.5 px-0.5">
                    {starterIdeas.map((idea) => (
                      <button
                        key={idea}
                        type="button"
                        onClick={() => onPromptChange(idea)}
                        className="min-h-[36px] px-2.5 py-1 rounded-full bg-sas-panel-alt border border-sas-border text-[11px] text-sas-muted hover:text-sas-accent hover:border-sas-accent/50 whitespace-nowrap shrink-0"
                      >
                        {idea}
                      </button>
                    ))}
                  </div>
                )}

                <button
                  type="button"
                  data-testid="sdk-generate-button"
                  onClick={handleGenerateClick}
                  disabled={createOff}
                  aria-busy={createWaits || undefined}
                  className={`w-full h-12 rounded-xl text-sm font-semibold transition-all border shadow-sm inline-flex items-center justify-center gap-2 ${
                    createOff
                      ? 'bg-sas-panel-alt border-sas-border text-sas-muted/50 cursor-not-allowed'
                      : !hasMidi
                        ? 'bg-sas-accent border-sas-accent text-sas-bg active:scale-[0.99]'
                        : 'bg-sas-accent/15 border-sas-accent text-sas-accent active:bg-sas-accent/25'
                  }`}
                  title={
                    !isAuthenticated
                      ? 'Please log in'
                      : createWaits
                        ? CREATION_WAITS
                      : hasMidi
                        ? 'Regenerate MIDI — writes a new MIDI pattern and keeps your current sound'
                        : 'Generate MIDI'
                  }
                >
                  {createWaits ? (
                    <>
                      <CreateProgressSpinner className="w-4 h-4 text-sas-brass" />
                      <span>Waiting for current track…</span>
                    </>
                  ) : (
                    <span>{hasMidi ? '↻ Regenerate MIDI' : '✨ Create Track'}</span>
                  )}
                </button>
                {hasMidi && (
                  <div className="text-[11px] text-sas-muted/75 text-center -mt-1">
                    Writes a fresh MIDI pattern · keeps your current sound
                  </div>
                )}
              </div>
            )}

            {/* Sound & Mix Controls (shown only when track already has MIDI and is not conjuring) */}
            {hasMidi && !isGenerating && (
              <div className="pt-2 border-t border-sas-border/70 space-y-2.5">
                <div className="grid grid-cols-2 gap-2">
                  {onShuffle && (
                    <button
                      type="button"
                      data-testid="sdk-shuffle-button"
                      onClick={onShuffle}
                      disabled={!!currentInstrumentPluginId}
                      className={`relative h-11 px-3 rounded-lg text-xs font-semibold border flex items-center justify-center gap-1.5 transition-colors ${
                        currentInstrumentPluginId
                          ? 'bg-sas-panel border-sas-border text-sas-muted/30 cursor-not-allowed'
                          : 'bg-sas-panel-alt border-sas-border text-sas-text active:border-sas-accent active:text-sas-accent'
                      }`}
                    >
                      <span>🎲 New Sound</span>
                      {linkedSoundHint && (
                        <span aria-hidden data-testid="sdk-shuffle-linked-marker" className="text-[10px]">
                          🔗
                        </span>
                      )}
                    </button>
                  )}
                  {onToggleDrawer && (
                    <button
                      type="button"
                      data-testid="sdk-plugin-button"
                      onClick={onToggleDrawer}
                      aria-expanded={soundTabOpen}
                      className={`h-11 px-3 rounded-lg text-xs font-semibold border flex items-center justify-center gap-1.5 transition-colors ${
                        soundTabOpen
                          ? 'bg-sas-accent border-sas-accent text-sas-bg'
                          : 'bg-sas-panel-alt border-sas-border text-sas-text active:border-sas-accent'
                      }`}
                    >
                      🎛 Presets
                    </button>
                  )}
                </div>

                {/* Volume + Mute + Solo */}
                <div data-testid="sdk-track-mix" className="flex items-center gap-2 bg-sas-panel-alt/70 rounded-lg px-2.5 py-1.5 border border-sas-border/60">
                  <span className="text-[11px] text-sas-muted shrink-0">Vol</span>
                  <VolumeSlider
                    label={`Volume of ${spokenName}`}
                    value={currentVolume}
                    onChange={onVolumeChange}
                    disabled={isGenerating}
                    className="flex-1 min-w-[60px]"
                  />
                  <button
                    type="button"
                    data-testid="sdk-mute-button"
                    onClick={onMuteToggle}
                    aria-label={`Mute ${spokenName}`}
                    aria-pressed={isMuted}
                    className={`w-10 h-10 rounded-md text-xs font-bold border transition-colors ${
                      isMuted
                        ? 'bg-sas-danger border-sas-danger text-sas-bg'
                        : 'bg-sas-panel border-sas-border text-sas-muted'
                    }`}
                  >
                    M
                  </button>
                  <button
                    type="button"
                    data-testid="sdk-solo-button"
                    onClick={onSoloToggle}
                    aria-label={`Solo ${spokenName}`}
                    aria-pressed={isSoloed}
                    className={`w-10 h-10 rounded-md text-xs font-bold border transition-colors ${
                      isSoloed
                        ? 'bg-sas-brass border-sas-brass text-sas-bg'
                        : 'bg-sas-panel border-sas-border text-sas-muted'
                    }`}
                  >
                    S
                  </button>
                </div>

                {/* Panning (50% on Synths, 100% on Drums) + Octave Down/Up (50% on Synths) directly under Volume */}
                {!isDrumFamily && Boolean(onNotesChange) ? (
                  <div
                    data-testid="sdk-mobile-pan-octave-bar"
                    className="grid grid-cols-1 min-[340px]:grid-cols-2 gap-2"
                  >
                    <div
                      data-testid="sdk-mobile-pan-row"
                      className="flex items-center gap-2 bg-sas-panel-alt/70 rounded-lg px-2.5 h-10 border border-sas-border/60 min-w-0"
                    >
                      <span className="text-[11px] text-sas-muted shrink-0">Pan</span>
                      <PanSlider
                        label={`Pan of ${spokenName}`}
                        value={currentPan}
                        onChange={onPanChange}
                        disabled={busyCreating}
                        className="flex-1 min-w-[48px]"
                      />
                      <button
                        type="button"
                        data-testid="sdk-mobile-pan-readout"
                        onClick={() => onPanChange(0)}
                        disabled={busyCreating}
                        title="Tap to center pan"
                        aria-label={`Reset pan of ${spokenName} to center`}
                        className="text-[10px] font-mono text-sas-brass shrink-0 min-h-[36px] min-w-[36px] inline-flex items-center justify-end text-right"
                      >
                        {toCompactPanLabel(currentPan)}
                      </button>
                    </div>
                    <div
                      data-testid="sdk-mobile-octave-row"
                      className="flex items-center gap-1.5 bg-sas-panel-alt/70 rounded-lg px-2 h-10 border border-sas-border/60 min-w-0"
                    >
                      <span className="text-[11px] text-sas-muted shrink-0">Oct</span>
                      <button
                        type="button"
                        data-testid="sdk-octave-down-button"
                        onClick={() => {
                          void handleMobileOctaveShift(-12);
                        }}
                        disabled={busyCreating || octaveBusy || !canOctaveDown}
                        aria-label={`Octave down for ${spokenName}`}
                        title="Shift notes down one octave (-12 semitones)"
                        className="flex-1 h-7 rounded-md text-xs font-bold border bg-sas-panel border-sas-border text-sas-text active:border-sas-accent active:text-sas-accent disabled:opacity-40 transition-colors"
                      >
                        −1
                      </button>
                      <button
                        type="button"
                        data-testid="sdk-octave-up-button"
                        onClick={() => {
                          void handleMobileOctaveShift(12);
                        }}
                        disabled={busyCreating || octaveBusy || !canOctaveUp}
                        aria-label={`Octave up for ${spokenName}`}
                        title="Shift notes up one octave (+12 semitones)"
                        className="flex-1 h-7 rounded-md text-xs font-bold border bg-sas-panel border-sas-border text-sas-text active:border-sas-accent active:text-sas-accent disabled:opacity-40 transition-colors"
                      >
                        +1
                      </button>
                    </div>
                  </div>
                ) : (
                  <div
                    data-testid="sdk-mobile-pan-row"
                    className="flex items-center gap-2 bg-sas-panel-alt/70 rounded-lg px-2.5 h-10 border border-sas-border/60"
                  >
                    <span className="text-[11px] text-sas-muted shrink-0">Pan</span>
                    <PanSlider
                      label={`Pan of ${spokenName}`}
                      value={currentPan}
                      onChange={onPanChange}
                      disabled={busyCreating}
                      className="flex-1 min-w-[60px]"
                    />
                    <button
                      type="button"
                      data-testid="sdk-mobile-pan-readout"
                      onClick={() => onPanChange(0)}
                      disabled={busyCreating}
                      title="Tap to center pan"
                      aria-label={`Reset pan of ${spokenName} to center`}
                      className="text-[10px] font-mono text-sas-brass shrink-0 min-h-[36px] min-w-[36px] inline-flex items-center justify-end text-right"
                    >
                      {toCompactPanLabel(currentPan)}
                    </button>
                  </div>
                )}

                {/* Secondary actions: FX, Copy, Sync, Freeze, Delete */}
                <div className="flex items-center gap-2">
                  {onToggleFxDrawer && (
                    <button
                      type="button"
                      data-testid="sdk-fx-button"
                      onClick={onToggleFxDrawer}
                      aria-expanded={fxTabOpen}
                      className={`flex-1 h-10 rounded-lg text-xs font-medium border transition-colors ${
                        fxTabOpen
                          ? 'bg-sas-accent border-sas-accent text-sas-bg'
                          : 'bg-sas-panel-alt border-sas-border text-sas-muted'
                      }`}
                    >
                      FX
                    </button>
                  )}
                  {onCopy && (
                    <button
                      type="button"
                      data-testid="sdk-copy-button"
                      onClick={onCopy}
                      className="flex-1 h-10 rounded-lg text-xs font-medium border bg-sas-panel-alt border-sas-border text-sas-muted"
                    >
                      Copy
                    </button>
                  )}
                  {onSyncSoundToGroup && (
                    <button
                      type="button"
                      data-testid="sdk-sync-sound-button"
                      onClick={onSyncSoundToGroup}
                      className="flex-1 h-10 rounded-lg text-xs font-medium border bg-sas-panel-alt border-sas-border text-sas-muted"
                    >
                      → All
                    </button>
                  )}
                  {showFreeze && freezeBadge && (
                    <button
                      type="button"
                      data-testid="sdk-track-freeze-badge"
                      aria-label={freezeLabel}
                      disabled={freezeBusy || freezeBlocked}
                      onClick={() => {
                        void (freezeState?.frozen ? freeze.unfreeze() : freeze.freeze());
                      }}
                      className="flex-1 h-10 rounded-lg text-xs font-medium border bg-sas-panel-alt border-sas-border text-sas-muted disabled:opacity-40"
                    >
                      {freezeBadge === 'frozen' ? 'Frozen' : 'Freeze'}
                    </button>
                  )}
                  {onDelete && (
                    <button
                      type="button"
                      data-testid="sdk-delete-button"
                      onClick={() => setConfirmDelete(true)}
                      aria-label={`Delete ${spokenName}`}
                      className="h-10 px-3.5 rounded-lg text-xs font-medium border border-sas-danger/30 bg-sas-danger/10 text-sas-danger"
                    >
                      Delete
                    </button>
                  )}
                </div>
              </div>
            )}
              </>
            )}
          </div>
        ) : (
          /* Compact Playing Strip: sleek 1-row card once generated, 1-tap Shuffle / M / S, tap text to focus! */
          <div
            data-testid="sdk-track-row"
            data-mobile-card="compact"
            ref={rowRef}
            className={`relative flex items-center gap-2 px-2.5 py-2 ${levels ? 'rounded-t-lg' : 'rounded-lg'} border border-sas-border bg-sas-panel-alt/95 w-full transition-opacity duration-200 ${
              anotherTrackFocused ? 'opacity-55' : soloedOut ? 'opacity-45' : ''
            }`}
            style={{
              borderLeftColor: borderColorStyle ?? '#E0A958',
              borderLeftWidth: '3px',
            }}
          >
            <button
              type="button"
              data-testid="sdk-mobile-expand-track"
              onClick={claimMobileFocus}
              className="flex-1 min-w-0 min-h-[42px] flex flex-col justify-center text-left pr-1"
            >
              <span className="text-[13px] font-semibold text-sas-text truncate w-full">
                {prompt?.trim() || track.name || 'Track'}
              </span>
              <span
                data-testid={activeSoundLabel ? 'sdk-active-preset-badge' : undefined}
                className="text-[11px] text-sas-brass truncate w-full mt-0.5"
              >
                {activeSoundLabel || (track.role ? `${track.role} · tap to edit` : 'Tap to edit MIDI or sound')}
              </span>
            </button>

            <div className="flex items-center gap-1.5 shrink-0">
              {onShuffle && (
                <button
                  type="button"
                  data-testid="sdk-shuffle-button"
                  onClick={onShuffle}
                  disabled={!!currentInstrumentPluginId}
                  title="New sound (keep MIDI)"
                  aria-label={`New sound for ${spokenName}`}
                  className={`w-10 h-10 rounded-lg border text-sm flex items-center justify-center transition-colors ${
                    currentInstrumentPluginId
                      ? 'bg-sas-panel border-sas-border text-sas-muted/30 cursor-not-allowed'
                      : 'bg-sas-panel border-sas-border text-sas-text active:border-sas-accent active:bg-sas-accent/15'
                  }`}
                >
                  🎲
                </button>
              )}
              <button
                type="button"
                data-testid="sdk-mute-button"
                onClick={onMuteToggle}
                aria-label={`Mute ${spokenName}`}
                aria-pressed={isMuted}
                className={`w-10 h-10 rounded-lg text-xs font-bold border transition-colors ${
                  isMuted
                    ? 'bg-sas-danger border-sas-danger text-sas-bg'
                    : 'bg-sas-panel border-sas-border text-sas-muted'
                }`}
              >
                M
              </button>
              <button
                type="button"
                data-testid="sdk-solo-button"
                onClick={onSoloToggle}
                aria-label={`Solo ${spokenName}`}
                aria-pressed={isSoloed}
                className={`w-10 h-10 rounded-lg text-xs font-bold border transition-colors ${
                  isSoloed
                    ? 'bg-sas-brass border-sas-brass text-sas-bg'
                    : 'bg-sas-panel border-sas-border text-sas-muted'
                }`}
              >
                S
              </button>
            </div>
          </div>
        )
      ) : (
      <div
        data-testid="sdk-track-row"
        data-grip={drag ? '' : undefined}
        ref={rowRef}
        className={`relative flex flex-wrap sm:flex-nowrap items-center gap-2 p-2 ${levels ? 'rounded-t-sm' : 'rounded-sm'} border w-full overflow-hidden ${borderClass} bg-sas-panel-alt ${drag?.isDragging ? 'opacity-40' : ''} ${drag?.isDragTarget ? 'ring-2 ring-sas-accent ring-inset' : ''}`}
        style={{
          borderLeftColor: needsGeneration ? '#E0A958' : borderColorStyle,
          borderLeftWidth: '3px',
        }}
      >
        {/* Drag-to-reorder grip — only when reorder is enabled. z-30 keeps it
            above the generating overlay; only the grip is draggable, so the
            row's inputs and sliders stay interactive. */}
        {drag && (
          <div
            data-testid="sdk-drag-handle"
            {...drag.handleProps}
            className="flex-shrink-0 self-stretch flex items-center -ml-0.5 pr-0.5 text-sas-muted/75 hover:text-sas-muted cursor-grab active:cursor-grabbing relative z-30"
            title={drag.handleProps.onKeyDown ? 'Drag to reorder, or press the up and down arrow keys' : 'Drag to reorder'}
            {...(drag.handleProps.onKeyDown ? { role: 'button', tabIndex: 0 } : {})}
            aria-label={drag.handleProps.onKeyDown ? `Move ${spokenName}: up and down arrow keys` : 'Drag to reorder track'}
          >
            <GripVertical className="w-3.5 h-3.5" strokeWidth={2} />
          </div>
        )}

        {/* Generating progress overlay — runs up to the measured start of the
            button grid, so it never slides under the controls regardless of
            which buttons this panel renders */}
        {isGenerating && (
          <div
            data-testid="sdk-generating-overlay"
            className={`absolute left-0 top-0 bottom-0 z-20 ${controlsLeft === null ? 'right-44' : ''}`}
            style={controlsLeft === null ? undefined : { width: controlsLeft }}
          >
            <SorceryProgressBar
              isLoading={true}
              statusText={stepStatusText(generationStep) ?? 'CONJURING MIDI...'}
              minProgress={generationStep?.percentFloor}
              heightClass="h-full"
              initialProgress={generationProgress}
              onProgressChange={onProgressChange}
              estimatedDurationMs={estimatedGenerationMs}
            />
          </div>
        )}

        {/* Left: Content area (prompt input or custom content slot) with track name, volume, and pan underneath.
            Dimmed when soloed-out (silenced by another track's solo); the Mute/Solo
            buttons below stay full-opacity and interactive so the user can un-solo. */}
        <div
          data-testid="sdk-track-content"
          data-create={onGenerate && !contentSlot && onPromptChange ? '' : undefined}
          className={`flex flex-col flex-1 min-w-[200px] sm:min-w-0 relative z-10 transition-opacity ${soloedOut ? 'opacity-40' : ''}`}
          title={soloedOut ? 'Silenced — another track is soloed' : undefined}
        >
          {contentSlot ? contentSlot : onPromptChange ? (
            <input
              type="text"
              data-testid="sdk-prompt-input"
              value={prompt ?? ''}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => onPromptChange(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder="Describe your part..."
              enterKeyHint="go"
              aria-label={`Describe ${spokenName}`}
              disabled={isGenerating}
              className="sas-input w-full h-6 px-2 text-xs leading-none disabled:opacity-50 disabled:cursor-not-allowed"
            />
          ) : prompt ? (
            <div className="h-6 flex items-center px-2 text-xs text-sas-text truncate" data-testid="sdk-part-label" title={prompt}>
              {prompt}
            </div>
          ) : null}
          {/* Track name, active preset/category badge, volume slider, and pan slider in horizontal row */}
          <div data-testid="sdk-track-mix" className="flex flex-wrap sm:flex-nowrap items-center gap-2 mt-1 min-h-[24px]">
            {track.name && (
              <span className={`text-[10px] text-sas-muted/75 truncate pl-2 flex-shrink-0 max-w-[80px] ${/^[a-z]+-\d{10,}/.test(track.name) ? 'hidden sm:inline' : ''}`} title={track.name}>
                {track.name}
              </span>
            )}
            {(() => {
              const activeSound =
                soundHistory && typeof soundHistoryCursor === 'number' && soundHistoryCursor >= 0
                  ? soundHistory[soundHistoryCursor]?.label
                  : soundHistory && soundHistory.length > 0
                    ? soundHistory[soundHistory.length - 1]?.label
                    : null;
              return activeSound ? (
                <span
                  data-testid="sdk-active-preset-badge"
                  title={activeSound}
                  className="text-[10px] px-1.5 py-0.5 rounded bg-sas-brass/10 border border-sas-brass/35 text-sas-brass truncate max-w-[230px] flex-shrink-0"
                >
                  {activeSound}
                </span>
              ) : null;
            })()}
            <span className="text-[9px] text-sas-muted/75 flex-shrink-0">vol:</span>
            <VolumeSlider
              label={`Volume of ${spokenName}`}
              value={currentVolume}
              onChange={onVolumeChange}
              disabled={isGenerating}
              className="flex-1 min-w-[40px]"
            />
            <span className="text-[9px] text-sas-muted/75 flex-shrink-0">pan:</span>
            <PanSlider
              label={`Pan of ${spokenName}`}
              value={currentPan}
              onChange={onPanChange}
              disabled={isGenerating}
              className="w-10 flex-shrink-0"
            />
          </div>
        </div>

        {/* Error indicator - shows when generation failed */}
        {error && (
          <div
            data-testid="sdk-error-indicator"
            className="flex-shrink-0 relative z-10 self-stretch flex items-center px-1 group cursor-help"
            title={error}
          >
            <div className="relative">
              <AlertCircle
                className="w-5 h-5 text-sas-danger animate-notice"
                strokeWidth={2.5}
              />
              {/* Tooltip - appears on hover */}
              <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 px-2 py-1 bg-sas-panel border border-sas-danger text-sas-danger text-xs rounded shadow-lg whitespace-nowrap opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none z-50 max-w-[200px] truncate">
                {error}
              </div>
            </div>
          </div>
        )}

        {/* Right: Locked Hardware Button Grid - z-30 to stay above generating overlay */}
        <div ref={controlsRef} data-testid="sdk-track-buttons" className="flex flex-col gap-1 flex-shrink-0 relative z-30 justify-center ml-auto sm:ml-0">
          {phone ? (
            <>
              <div>{createButton}{muteButton}{soloButton}{fxButton}{shuffleButton}</div>
              {/* Delete stands last and at the edge, away from what one taps while playing */}
              <div>{copyButton}{syncButton}{freezeButton}{soundButton}{deleteButton}</div>
            </>
          ) : !createButton && !shuffleButton && !copyButton && !soundButton ? (
            /* Single-row compact audio/loop strip (FX · Freeze · M · S · Delete) */
            <div className="flex items-center gap-1">
              {fxButton && <div className="w-11">{fxButton}</div>}
              {freezeButton && <div className="w-7">{freezeButton}</div>}
              {muteButton}
              {soloButton}
              {deleteButton}
            </div>
          ) : (
            /* Locked 2-Row Hardware Matrix (28px x 24px unit module, 4px gap):
               Col 1 (60px): [ Create / Re-gen ] over [ 🎲 (28) | ≈ (28) ] (or full [ 🎲 ] on Drums)
               Col 2 (opt):  [ → All ] when desktop linked-sync is active
               Col 3 (60px): [ Copy ] over [ FX (28) | ❄ (28) ] (or full [ FX ])
               Col 4 (28px): [ M ] over [ S ]
               Col 5 (28px): [ × ] over [ ▾ ] */
            <div className="flex items-center gap-1">
              {(createButton || shuffleButton) && (
                <div className="flex flex-col gap-1 w-[60px]">
                  {createButton ?? <span className="h-6" aria-hidden />}
                  {shuffleButton ?? <span className="h-6" aria-hidden />}
                </div>
              )}
              {syncButton && (
                <div className="flex flex-col gap-1 items-stretch justify-center">
                  {syncButton}
                </div>
              )}
              {(copyButton || fxButton || freezeButton) && (
                <div className="flex flex-col gap-1 w-[60px]">
                  {copyButton ?? <span className="h-6" aria-hidden />}
                  {fxButton && freezeButton ? (
                    <div className="grid grid-cols-2 gap-1 w-full h-6">
                      {fxButton}
                      {freezeButton}
                    </div>
                  ) : (
                    fxButton ?? freezeButton ?? <span className="h-6" aria-hidden />
                  )}
                </div>
              )}
              <div className="flex flex-col gap-1 w-7">
                {muteButton}
                {soloButton}
              </div>
              {(deleteButton || soundButton) && (
                <div className="flex flex-col gap-1 w-7">
                  {deleteButton ?? <span className="h-6" aria-hidden />}
                  {soundButton ?? <span className="h-6" aria-hidden />}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
      )}

      {soundNotice && (
        <div
          data-testid="sdk-track-sound-notice"
          role="status"
          title={soundNotice.message}
          className="px-2 py-0.5 text-[10px] truncate border-x border-sas-border bg-sas-panel-alt text-sas-brass"
        >
          {soundNotice.title}: {soundNotice.message}
        </div>
      )}

      {/* Thin per-track peak meter, welded to the bottom of the row (cosmetic).
          Isolated in TrackMeterStrip so its ~30Hz updates re-render only the
          strip, never this whole row. Squared bottom when a drawer welds below. */}
      {levels && (
        <TrackMeterStrip levels={levels} trackId={track.id} roundBottom={!drawerOpen} />
      )}

      {/* Unified track drawer — one drawer, contextual tabs (FX / Pick / History / Import).
          The FX button opens it to 'fx'; the ▾ button to a non-FX tab. Which tabs
          appear is computed inside TrackDrawer from the callbacks provided. */}
      {drawerOpen && (
        <div
          data-testid="sdk-track-drawer"
          onKeyDown={(e: React.KeyboardEvent<HTMLDivElement>) => {
            if (e.key === 'Escape' && closeDrawer) {
              e.stopPropagation();
              closeDrawer();
            }
          }}
          className={`border border-t-0 ${
            phone ? 'border-2 border-sas-accent/60 rounded-b-xl bg-sas-panel max-h-[calc(100dvh-250px)]' : 'border-sas-border bg-sas-bg rounded-b-sm max-h-[260px]'
          } px-3 py-2 overflow-y-auto`}
          style={
            phone && borderColorStyle
              ? { borderColor: borderColorStyle }
              : undefined
          }
        >
          <TrackDrawer
            activeTab={drawerTab}
            onTabChange={onTabChange}
            onClose={closeDrawer}
            trackId={track.id}
            externalFxHost={externalFxHost}
            altTracks={altTracks}
            freeze={freeze}
            fxDisabled={isGenerating}
            instruments={availableInstruments}
            currentPluginId={currentInstrumentPluginId ?? null}
            isLoading={instrumentsLoading ?? false}
            onSelect={onInstrumentSelect}
            onRefresh={onRefreshInstruments}
            editorStage={editorStage}
            onShowEditor={onShowEditor}
            onBackToInstruments={onBackToInstruments}
            selectedInstrumentName={instrumentName}
            soundHistory={soundHistory}
            soundHistoryCursor={soundHistoryCursor}
            onRestoreSound={onRestoreSound}
            retryCurrentSound={retryCurrentSound}
            onToggleFavorite={onToggleFavorite}
            onShuffleSimilar={onShuffleSimilar}
            onImportSound={onImportSound}
            importSoundLabel={importSoundLabel}
            onImportPick={onImportPick}
            mySounds={mySounds}
            linkedSoundHint={linkedSoundHint}
            editNotes={editNotes}
            onNotesChange={onNotesChange}
            editBars={editBars}
            editBpm={editBpm}
            editBeatsPerBar={editBeatsPerBar}
            editSnap={editSnap}
            onAuditionNote={onAuditionNote}
          />
        </div>
      )}

      <ConfirmDialog
        open={confirmDelete}
        title={deleteConfirm?.title ?? 'Delete track?'}
        message={
          deleteConfirm?.message ?? (
            <>
              <span className="text-sas-text">{track.name?.trim() || 'This track'}</span> will be
              deleted from this scene. Undo brings it back.
            </>
          )
        }
        confirmLabel="Delete"
        onConfirm={() => {
          setConfirmDelete(false);
          onDelete?.();
        }}
        onCancel={() => setConfirmDelete(false)}
        testIdPrefix="track-delete-confirm"
      />

      {/* Overwrite guard for Create-over-existing-MIDI (@since SDK 2.69.0). */}
      {regenerate.dialog}
    </div>
  );
}

export default TrackRow;
