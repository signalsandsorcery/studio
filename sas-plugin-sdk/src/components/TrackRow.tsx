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
import { AlertCircle, ChevronDown, GripVertical } from 'lucide-react';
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
import { PanSlider } from './PanSlider';
import { SorceryProgressBar } from './SorceryProgressBar';
import { promptEnterToGenerate } from '../panel-core/panel-helpers';
import { stepStatusText, type GenerationStep } from '../panel-core/generation-progress';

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
  /** While the track generates, "Stop" stands where "Create" does (optional). @since SDK 3.25.0 */
  onStopGenerating?: () => void;
  /** Shuffle preset (optional — omit to hide Shuffle button) */
  onShuffle?: () => void;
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

  const handleKeyDown = promptEnterToGenerate(regenerate.request, !onGenerate);

  // Amber for "needs generation": it pulses three times and then stands still.
  const borderColorStyle = needsGeneration
    ? undefined // handled by className animation
    : accentColor;

  const borderClass = needsGeneration
    ? 'border-amber-400 animate-notice'
    : 'border-sas-border';

  // The buttons, named: a phone has them in another order than a wide window.
  const createButton = onGenerate && isGenerating && onStopGenerating ? (
      <StopGeneratingButton onStop={onStopGenerating} className="w-14 py-0.5 text-xs" />
    ) : onGenerate && (
      <button
        data-testid="sdk-generate-button"
        onClick={regenerate.request}
        disabled={!isAuthenticated || isGenerating || !prompt?.trim()}
        className={`w-14 py-0.5 rounded-sm text-xs font-medium transition-colors border ${
          !isAuthenticated || isGenerating
            ? 'bg-sas-panel border-sas-border text-sas-muted/50 cursor-not-allowed'
            : needsGeneration
              ? 'bg-amber-500/30 border-amber-500 text-amber-400 hover:bg-amber-500 hover:text-sas-bg animate-notice'
              : prompt?.trim()
                ? 'bg-sas-accent/20 border-sas-accent text-sas-accent hover:bg-sas-accent hover:text-sas-bg'
                : 'bg-sas-panel border-sas-border text-sas-muted/50 cursor-not-allowed'
        }`}
        title={
          !isAuthenticated
            ? 'Please log in'
            : isGenerating
              ? 'Generating...'
              : hasMidi
                ? 'Regenerate MIDI — replaces the current pattern'
                : 'Generate MIDI'
        }
      >
        Create
      </button>
    );
  const copyButton = onCopy && (
      <button
        data-testid="sdk-copy-button"
        onClick={onCopy}
        disabled={!hasMidi || isGenerating}
        className={`w-14 py-0.5 rounded-sm text-xs font-medium transition-colors border ${
          !hasMidi || isGenerating
            ? 'bg-sas-panel border-sas-border text-sas-muted/30 cursor-not-allowed'
            : 'bg-sas-panel-alt border-sas-border text-sas-muted hover:border-sas-accent hover:text-sas-accent'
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
        data-testid="sdk-mute-button"
        onClick={onMuteToggle}
        className={`px-1.5 py-0.5 text-xs font-bold rounded transition-colors ${
          isMuted
            ? 'bg-red-600 text-white'
            : 'bg-sas-panel-alt text-sas-muted hover:bg-sas-border'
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
        data-testid="sdk-delete-button"
        onClick={() => setConfirmDelete(true)}
        className="text-sas-danger/70 hover:text-sas-danger px-1 py-0.5 transition-colors text-sm"
        title="Delete track"
        aria-label={`Delete ${spokenName}`}
      >
        x
      </button>
    );
  const shuffleButton = onShuffle && (
      <button
        data-testid="sdk-shuffle-button"
        onClick={onShuffle}
        disabled={!hasMidi || isGenerating || !!currentInstrumentPluginId}
        className={`relative w-14 py-0.5 rounded-sm text-xs font-medium transition-colors border ${
          !hasMidi || isGenerating || !!currentInstrumentPluginId
            ? 'bg-sas-panel border-sas-border text-sas-muted/30 cursor-not-allowed'
            : 'bg-sas-panel-alt border-sas-border text-sas-muted hover:border-sas-accent hover:text-sas-accent'
        }`}
        title={
          currentInstrumentPluginId
            ? 'Shuffle only works with default Surge XT'
            : hasMidi
              ? linkedSoundHint
                ? `Re-roll sound (keep MIDI) — ${linkedSoundHint}`
                : 'Re-roll sound (keep MIDI)'
              : 'Generate MIDI first'
        }
      >
        Shuffle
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
    );
  const syncButton = onSyncSoundToGroup && (
      <button
        data-testid="sdk-sync-sound-button"
        onClick={onSyncSoundToGroup}
        disabled={isGenerating}
        className={`px-1.5 py-0.5 rounded-sm text-xs font-medium transition-colors border whitespace-nowrap ${
          isGenerating
            ? 'bg-sas-panel border-sas-border text-sas-muted/30 cursor-not-allowed'
            : 'bg-sas-panel-alt border-sas-border text-sas-muted hover:border-sas-accent hover:text-sas-accent'
        }`}
        title="Apply THIS part's current sound to all linked parts — use after picking a patch inside the plugin's own editor"
      >
        → All
      </button>
    );
  const freezeButton = showFreeze && freezeBadge && (
      <button
        data-testid="sdk-track-freeze-badge"
        aria-label={freezeLabel}
        disabled={freezeBusy || freezeBlocked || isGenerating}
        onClick={() => {
          void (freezeState?.frozen ? freeze.unfreeze() : freeze.freeze());
        }}
        className={`px-1 py-0.5 text-xs leading-none rounded-sm self-center transition-colors ${
          freezeBusy
            ? 'text-sas-muted/40 cursor-wait animate-pulse'
            : freeze.error
              ? 'text-red-400'
              : freezeBadge === 'frozen'
                ? 'text-sas-accent hover:bg-sas-accent/10'
                : freezeBadge === 'live'
                  ? 'text-sas-muted/50 hover:text-sas-accent hover:bg-sas-accent/10'
                  : freezeBlocked
                    ? 'text-amber-400 cursor-not-allowed'
                    : 'text-amber-400 hover:bg-amber-400/10'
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
        data-testid="sdk-fx-button"
        onClick={onToggleFxDrawer}
        disabled={isGenerating}
        className={`w-14 py-0.5 rounded-sm text-xs font-medium transition-colors border ${
          isGenerating
            ? 'bg-sas-panel border-sas-border text-sas-muted/50 cursor-not-allowed'
            : fxTabOpen
              ? 'bg-sas-accent border-sas-accent text-sas-bg'
              : 'bg-sas-panel-alt border-sas-border text-sas-muted hover:border-sas-accent hover:text-sas-accent'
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
        data-testid="sdk-solo-button"
        onClick={onSoloToggle}
        disabled={isGenerating}
        className={`px-1.5 py-0.5 text-xs font-bold rounded transition-colors ${
          isGenerating
            ? 'bg-sas-panel text-sas-muted/50 cursor-not-allowed'
            : isSoloed
              ? 'bg-yellow-500 text-black'
              : 'bg-sas-panel-alt text-sas-muted hover:bg-sas-border'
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
        data-testid="sdk-plugin-button"
        onClick={onToggleDrawer}
        disabled={isGenerating}
        className={`px-1.5 py-0.5 text-xs font-bold rounded transition-colors ${
          isGenerating
            ? 'bg-sas-panel text-sas-muted/50 cursor-not-allowed'
            : soundTabOpen
              ? 'bg-sas-accent border-sas-accent text-sas-bg'
              : instrumentMissing
                ? 'bg-amber-500/20 text-amber-400 hover:bg-amber-500/40'
                : 'bg-sas-panel-alt text-sas-muted hover:bg-sas-border'
        }`}
        title={`Sound — presets & history${instrumentMissing ? ' (instrument missing)' : ''}`}
        aria-label={`Sound of ${spokenName}${instrumentMissing ? ' (instrument missing)' : ''}`}
        aria-expanded={soundTabOpen}
      >
        {phone ? 'Sound' : <ChevronDown className="w-3 h-3" strokeWidth={2.5} />}
      </button>
    );

  return (
    <div
      data-testid="sdk-track-row-wrapper"
      data-track-id={track.id}
      data-track-db-id={track.dbId}
      data-track-role={track.role}
      className="w-full"
      {...(drag?.rowProps ?? {})}
    >
      <div
        data-testid="sdk-track-row"
        data-grip={drag ? '' : undefined}
        ref={rowRef}
        className={`relative flex flex-wrap sm:flex-nowrap items-stretch gap-1 p-2 ${levels ? 'rounded-t-sm' : 'rounded-sm'} border w-full overflow-hidden ${borderClass} bg-sas-panel-alt ${drag?.isDragging ? 'opacity-40' : ''} ${drag?.isDragTarget ? 'ring-2 ring-sas-accent ring-inset' : ''}`}
        style={{
          borderLeftColor: needsGeneration ? '#f59e0b' : borderColorStyle,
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
            className="flex-shrink-0 self-stretch flex items-center -ml-0.5 pr-0.5 text-sas-muted/40 hover:text-sas-muted cursor-grab active:cursor-grabbing relative z-30"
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
              className="sas-input w-full px-2 py-1 text-xs disabled:opacity-50 disabled:cursor-not-allowed"
            />
          ) : prompt ? (
            <div className="px-2 py-0.5 text-xs text-sas-text truncate" data-testid="sdk-part-label" title={prompt}>
              {prompt}
            </div>
          ) : null}
          {/* Track name, active preset/category badge, volume slider, and pan slider in horizontal row */}
          <div data-testid="sdk-track-mix" className="flex flex-wrap sm:flex-nowrap items-center gap-2 mt-1">
            {track.name && (
              <span className={`text-[10px] text-sas-muted/60 truncate pl-2 flex-shrink-0 max-w-[80px] ${/^[a-z]+-\d{10,}/.test(track.name) ? 'hidden sm:inline' : ''}`} title={track.name}>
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
                  className="text-[10px] px-1.5 py-0.5 rounded bg-purple-500/15 border border-purple-400/30 text-purple-200 truncate max-w-[230px] flex-shrink-0"
                >
                  {activeSound}
                </span>
              ) : null;
            })()}
            <span className="text-[9px] text-sas-muted/50 flex-shrink-0">vol:</span>
            <VolumeSlider
              label={`Volume of ${spokenName}`}
              value={currentVolume}
              onChange={onVolumeChange}
              disabled={isGenerating}
              className="flex-1 min-w-[40px]"
            />
            <span className="text-[9px] text-sas-muted/50 flex-shrink-0">pan:</span>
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
                className="w-5 h-5 text-red-500 animate-notice"
                strokeWidth={2.5}
              />
              {/* Tooltip - appears on hover */}
              <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 px-2 py-1 bg-red-900/95 text-red-100 text-xs rounded shadow-lg whitespace-nowrap opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none z-50 max-w-[200px] truncate">
                {error}
              </div>
            </div>
          </div>
        )}

        {/* Right: Button grid (2 rows) - z-30 to stay above generating overlay */}
        <div ref={controlsRef} data-testid="sdk-track-buttons" className="flex flex-col gap-0.5 flex-shrink-0 relative z-30 justify-center ml-auto sm:ml-0">
          {phone ? (
            <>
              <div>{createButton}{muteButton}{soloButton}{fxButton}{shuffleButton}</div>
              {/* Delete stands last and at the edge, away from what one taps while playing */}
              <div>{copyButton}{syncButton}{freezeButton}{soundButton}{deleteButton}</div>
            </>
          ) : (
            <>
              <div className="flex gap-1 items-center">{createButton}{copyButton}{muteButton}{deleteButton}</div>
              <div className="flex gap-1 items-center">{shuffleButton}{syncButton}{freezeButton}{fxButton}{soloButton}{soundButton}</div>
            </>
          )}
        </div>
      </div>

      {soundNotice && (
        <div
          data-testid="sdk-track-sound-notice"
          role="status"
          title={soundNotice.message}
          className="px-2 py-0.5 text-[10px] truncate border-x border-sas-border bg-sas-panel-alt text-amber-400"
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
          className="border border-t-0 border-sas-border bg-sas-bg rounded-b-sm px-3 py-2 max-h-[260px] overflow-y-auto"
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
