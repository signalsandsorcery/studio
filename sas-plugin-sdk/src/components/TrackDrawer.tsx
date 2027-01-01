/**
 * TrackDrawer — the unified per-track drawer body.
 *
 * ONE drawer with a flat contextual tab strip. Which tabs appear is computed
 * from which callbacks the host panel provides:
 *   - FX      (externalFxHost) — 3rd-party FX chips + picker (TrackExternalFxSection)
 *   - Synth   (onSelect)       — instrument-plugin picker (+ native editor stage);
 *                                the tab KEY is still `pick`
 *   - History (onRestoreSound) — sounds this track has had (restore / favorite)
 *   - Import  (onImportPick / onImportSound)
 *                              — copy a sound from a matching track in another
 *                                scene; the chooser renders INLINE when the
 *                                panel wires onImportPick. The sounds the user
 *                                saved by name stand above it (mySounds)
 *
 * The active tab is CONTROLLED by the host (activeTab / onTabChange) so the
 * track row's FX button and ▾ button can open the SAME drawer to a chosen tab.
 * When only one tab is enabled (e.g. loops = FX only) the strip is hidden and
 * that single view renders directly.
 *
 * (Was `InstrumentDrawer` — renamed once it grew an FX tab + Import tab. A
 * `TrackDrawer as InstrumentDrawer` alias is exported from the barrel for
 * backwards compatibility.)
 */

import React, { useState, useMemo, useEffect } from 'react';
import type { InstrumentDescriptor, PluginHost, SoundHistoryEntry, PluginMidiNote } from '../types/plugin-sdk.types';
import { PianoRollEditor } from './PianoRollEditor';
import { TrackExternalFxSection } from './TrackExternalFxSection';
import {
  ImportTrackBrowser,
  type ImportTrackBrowserSelection,
} from './ImportTrackBrowser';
import { MySoundsList, SaveSoundAs, useMySounds, type MySoundsPort } from './MySounds';
import {
  TrackAlternativesSection,
  type TrackAlternativesSectionProps,
} from './TrackAlternativesSection';
import { TrackFreezeSection } from './TrackFreezeSection';
import { useTrackFreeze, type UseTrackFreezeResult } from '../hooks/useTrackFreeze';

// ============================================================================
// Tabs
// ============================================================================

/** The contextual tabs a track drawer can show, in display order. */
export type DrawerTab = 'fx' | 'pick' | 'history' | 'import' | 'edit' | 'freeze';

// The `pick` tab is only ever enabled by the Surge XT panels (synth, bass,
// pad, ensemble, arpeggiator, livecode — `features.instrumentPicker`), so its
// label names what it picks. Drum/instrument deliberately omit `onSelect` and
// never grow the tab. The KEY stays `pick` (and so does its test id).
const TAB_LABELS: Record<DrawerTab, string> = {
  fx: 'FX',
  pick: 'Synth',
  history: 'History',
  import: 'Import',
  edit: 'Edit',
  freeze: '❄ Freeze',
};

// ============================================================================
// Props
// ============================================================================

export interface TrackDrawerProps {
  /** Which tab is active (controlled by the host TrackRow). */
  activeTab: DrawerTab;
  /** Switch tabs (strip clicks). */
  onTabChange?: (tab: DrawerTab) => void;
  /** Close the enclosing track drawer (renders a sticky close button, essential on mobile). */
  onClose?: () => void;

  // --- FX tab (enabled when externalFxHost supports the external-FX surface) ---
  trackId: string;
  /** Disable FX controls (e.g. while the track is generating). */
  fxDisabled?: boolean;
  /**
   * 3rd-party FX section — the whole FX tab (@since SDK 3.0.0; built-in
   * FX were removed). Pass the panel's host and the section manages
   * its own state (TrackExternalFxSection). The tab appears only when the
   * host implements the surface, so panels can pass this unconditionally.
   */
  externalFxHost?: PluginHost;

  /**
   * Alt-track grouping controls under the FX section (@since SDK 2.66.0):
   * make this track one of n interchangeable ALTERNATIVES that rotate
   * one-per-loop instead of playing together. Omit to hide the section — the
   * panel-core supplies it only when the panel opts in via
   * `features.altTracks` AND the host implements the surface.
   */
  altTracks?: Omit<TrackAlternativesSectionProps, 'trackId' | 'disabled'>;

  /**
   * Lifted freeze state (@since SDK 2.47.0) — TrackRow owns useTrackFreeze
   * so its ❄ badge and this drawer share one state. When omitted, the drawer
   * runs its own hook off `externalFxHost` (direct-use backward compat).
   */
  freeze?: UseTrackFreezeResult;

  // --- Synth tab (enabled when onSelect is provided) ---
  /** Available instrument plugins from engine scan. */
  instruments?: InstrumentDescriptor[];
  /** Currently loaded instrument plugin ID (null = default Surge XT). */
  currentPluginId?: string | null;
  /** Whether the instrument scan is still in progress. */
  isLoading?: boolean;
  /** Called when user selects an instrument (presence enables the Synth tab). */
  onSelect?: (pluginId: string) => void;
  /** Re-scan plugins. */
  onRefresh?: () => void;
  /** Pick-tab sub-view: show the native plugin editor instead of the grid. */
  editorStage?: boolean;
  /** Called when user clicks "Open Plugin Editor". */
  onShowEditor?: () => void;
  /** Called when user goes back from the editor to the instrument grid. */
  onBackToInstruments?: () => void;
  /** Name of the selected instrument (shown in the editor header). */
  selectedInstrumentName?: string | null;

  // --- History tab (enabled when onRestoreSound is provided) ---
  soundHistory?: readonly SoundHistoryEntry[];
  soundHistoryCursor?: number;
  /** Restore a sound by index; presence enables the History tab. */
  onRestoreSound?: (index: number) => void;
  /** Let a synth preset be applied again even when its History row is selected. */
  retryCurrentSound?: boolean;
  /** Toggle the favorite (⭐) flag on a history entry; omit to hide the star. */
  onToggleFavorite?: (index: number) => void;
  /** Step through the closest acoustic cousins of the current/pinned sound (keeps MIDI). */
  onShuffleSimilar?: () => void;

  // --- Import tab (enabled when onImportSound is provided) ---
  /** Open the sound-import picker; presence enables the Import tab. */
  onImportSound?: () => void;
  /** Button label, e.g. "Import Sample" (drums/instruments) or "Import Preset" (synths). */
  importSoundLabel?: string;
  /**
   * Apply the chosen source sound to THIS track (@since SDK 3.1.0). When
   * provided — together with a host that can list candidates — the Import tab
   * renders the scene → track browser INLINE instead of a button that opens a
   * modal, so the tab shows its options the moment you select it. Panels that
   * only pass `onImportSound` keep the button.
   */
  onImportPick?: (sel: ImportTrackBrowserSelection) => void | Promise<void>;
  /**
   * The sounds the user saved by name (@since SDK 3.25.0): "Save sound as…" on
   * the sound tabs and the list at the top of Import. Nothing shows on a host
   * that keeps no presets, so panels can pass it unconditionally.
   */
  mySounds?: MySoundsPort;

  /**
   * Linked-group hint (@since SDK 2.48.0): shown in the drawer header on
   * every tab, e.g. "🔗 Sound changes apply to all 4 parts". Undefined
   * renders nothing (all single-track panels).
   */
  linkedSoundHint?: string;

  // --- Edit tab (enabled when onNotesChange is provided) ---
  /** Current MIDI notes for the piano-roll editor. */
  editNotes?: readonly PluginMidiNote[];
  /** Persist edited notes; PRESENCE of this callback enables the Edit tab. */
  onNotesChange?: (notes: PluginMidiNote[]) => void;
  /** Scene length in bars (piano-roll grid width). Default 4. */
  editBars?: number;
  /** Scene BPM (piano-roll audition timing). Default 120. */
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
}

// ============================================================================
// Component
// ============================================================================

export function TrackDrawer({
  activeTab,
  onTabChange,
  onClose,
  trackId,
  fxDisabled = false,
  externalFxHost,
  altTracks,
  freeze,
  instruments = [],
  currentPluginId = null,
  isLoading = false,
  onSelect,
  onRefresh,
  editorStage = false,
  onShowEditor,
  onBackToInstruments,
  selectedInstrumentName,
  soundHistory,
  soundHistoryCursor = -1,
  onRestoreSound,
  retryCurrentSound = false,
  onToggleFavorite,
  onShuffleSimilar,
  onImportSound,
  onImportPick,
  mySounds,
  importSoundLabel,
  linkedSoundHint,
  editNotes,
  onNotesChange,
  editBars,
  editBpm,
  editBeatsPerBar,
  editSnap,
  onAuditionNote,
}: TrackDrawerProps): React.ReactElement {
  // --- Hooks (MUST stay above every early return) ---
  const [search, setSearch] = useState('');
  const [soundSearch, setSoundSearch] = useState('');
  const [, setPrefsVersion] = useState(0);
  const my = useMySounds(externalFxHost, mySounds, activeTab === 'import');

  type PresetPrefsBridge = {
    extractPresetId(descriptor: unknown): string | null;
    isFavoriteDescriptor(descriptor: unknown): boolean;
    toggleFavoriteDescriptor(descriptor: unknown): boolean | null;
    setFavoriteDescriptor(descriptor: unknown, fav: boolean): void;
    isHiddenDescriptor(descriptor: unknown): boolean;
    toggleHiddenDescriptor(descriptor: unknown): boolean | null;
    hiddenCount(): number;
    resetHidden(): void;
    listFavorites(): Array<{
      presetId: string;
      label: string;
      category: string;
      role: string;
      descriptor: { state: string; stateType: 'raw' };
    }>;
    unfavoriteById(presetId: string): void;
    subscribe(listener: () => void): () => void;
  };

  const presetPrefs =
    typeof globalThis !== 'undefined'
      ? ((globalThis as unknown as { __sasPresetPrefs?: PresetPrefsBridge }).__sasPresetPrefs ?? null)
      : null;

  useEffect(() => {
    if (!presetPrefs) return;
    return presetPrefs.subscribe(() => setPrefsVersion((v) => v + 1));
  }, [presetPrefs]);

  const fxEnabled =
    typeof externalFxHost?.getTrackExternalFx === 'function' || !!altTracks;
  const pickEnabled = !!onSelect;
  const historyEnabled = !!onRestoreSound;
  // The browser IS the tab when the panel can apply a pick itself AND the host
  // can enumerate candidates: selecting Import lands you on the scene list, no
  // button in between. Panels still on the modal flow (only `onImportSound`
  // wired) keep the button. Gating the TAB on the same pair is what keeps a
  // dead control off screen — an `onImportPick` the host can't feed would
  // otherwise fall through to a button with no handler.
  const inlineImport = !!onImportPick && !!externalFxHost?.listImportableTracks;
  const importEnabled = !!onImportSound || inlineImport || my !== null;
  const editEnabled = !!onNotesChange;
  // Freeze tab (@since SDK 2.46.0): rides the SAME host the FX tab already
  // receives from every panel, feature-detected — old hosts simply don't
  // grow the tab, so panels need no changes.
  //
  // @since SDK 2.47.0 the state normally lives in TrackRow (`freeze` prop —
  // the row's ❄ badge and this drawer share it, and it survives the drawer
  // unmounting on close). The internal hook remains for direct TrackDrawer
  // users; it is inert (no host passed) whenever the prop is provided, so
  // exactly one fetch path is live. Hooks run unconditionally.
  const internalFreeze = useTrackFreeze(freeze ? undefined : externalFxHost, trackId);
  const fz: UseTrackFreezeResult = freeze ?? internalFreeze;
  const freezeEnabled = fz.enabled;

  const enabledTabs = useMemo((): DrawerTab[] => {
    const tabs: DrawerTab[] = [];
    if (fxEnabled) tabs.push('fx');
    if (pickEnabled) tabs.push('pick');
    if (historyEnabled) tabs.push('history');
    if (importEnabled) tabs.push('import');
    if (editEnabled) tabs.push('edit');
    if (freezeEnabled) tabs.push('freeze');
    return tabs;
  }, [fxEnabled, pickEnabled, historyEnabled, importEnabled, editEnabled, freezeEnabled]);

  /** Sentinel pluginId for the built-in default Simulacrum entry */
  const DEFAULT_SYNTH_ID = 'Simulacrum';

  const defaultInstrument = instruments.find((i) => i.isDefault);
  const defaultName = defaultInstrument?.name ?? DEFAULT_SYNTH_ID;
  const defaultPluginId = defaultInstrument?.pluginId ?? DEFAULT_SYNTH_ID;

  // Filter instruments by search query, with selected instrument always first.
  // Computed unconditionally so the hook order is stable across tab switches.
  const filtered = useMemo((): InstrumentDescriptor[] => {
    let all = instruments.filter((i: InstrumentDescriptor) => i.name !== 'Simulacrum' && !i.isDefault);
    if (search.trim()) {
      const q = search.toLowerCase();
      all = all.filter(
        (i: InstrumentDescriptor) =>
          (i.name ?? '').toLowerCase().includes(q) || (i.manufacturer ?? '').toLowerCase().includes(q),
      );
    }
    if (currentPluginId) {
      const selectedIdx = all.findIndex((i: InstrumentDescriptor) => i.pluginId === currentPluginId);
      if (selectedIdx > 0) {
        const [selected] = all.splice(selectedIdx, 1);
        all.unshift(selected);
      }
    }
    return all;
  }, [instruments, search, currentPluginId]);

  // --- Derived (non-hook) values ---
  const history = soundHistory ?? [];
  const effectiveTab: DrawerTab = enabledTabs.includes(activeTab)
    ? activeTab
    : enabledTabs[0] ?? 'fx';

  const tabClass = (active: boolean): string =>
    `min-h-[36px] sm:min-h-0 px-2.5 sm:px-2 py-1 sm:py-0.5 text-xs rounded-sm transition-colors ${
      active ? 'bg-sas-accent/20 text-sas-accent font-medium' : 'text-sas-muted hover:text-sas-accent'
    }`;

  // Sticky top bar with tabs (or single-tab title) + close button so a drawer opened on
  // mobile can always be dismissed without hunting back to the row buttons.
  const strip =
    enabledTabs.length > 1 || onClose ? (
      <div
        className="sticky top-0 z-10 bg-sas-bg -mx-3 px-3 py-1.5 flex items-center justify-between gap-1.5 border-b border-sas-border"
        data-testid={enabledTabs.length > 1 ? 'sdk-drawer-tabs' : 'sdk-drawer-bar'}
      >
        <div
          className="flex items-center gap-1 min-w-0 overflow-x-auto flex-nowrap"
          style={{ scrollbarWidth: 'none' }}
        >
          {enabledTabs.length > 1 ? (
            enabledTabs.map((tab: DrawerTab) => (
              <button
                key={tab}
                type="button"
                data-testid={`sdk-drawer-tab-${tab}`}
                onClick={() => onTabChange?.(tab)}
                aria-pressed={effectiveTab === tab}
                className={`${tabClass(effectiveTab === tab)} flex-shrink-0 whitespace-nowrap`}
              >
                {tab === 'history' && history.length > 0
                  ? `History (${history.length})`
                  : TAB_LABELS[tab]}
              </button>
            ))
          ) : (
            <span className="text-[11px] font-semibold uppercase tracking-wide text-sas-muted px-0.5">
              {TAB_LABELS[effectiveTab]}
            </span>
          )}
        </div>
        {onClose && (
          <button
            type="button"
            data-testid="sdk-drawer-close"
            onClick={onClose}
            aria-label="Close track drawer"
            title="Close"
            className="min-h-[34px] min-w-[34px] sm:min-h-0 sm:min-w-0 px-2 py-1 text-xs rounded-sm border border-sas-border text-sas-muted hover:text-sas-text hover:border-sas-accent flex items-center justify-center flex-shrink-0"
          >
            ✕
          </button>
        )}
      </div>
    ) : null;

  // Subtle current-sound hint (the "Sound" title was removed in favour of tabs).
  const currentSound =
    soundHistoryCursor >= 0 && soundHistoryCursor < history.length
      ? history[soundHistoryCursor].label
      : null;

  const saveSoundAs =
    my && externalFxHost && ['pick', 'history', 'import'].includes(effectiveTab) ? (
      <SaveSoundAs key={trackId} my={my} host={externalFxHost} currentName={currentSound} />
    ) : null;

  const showDrawerSimilar =
    Boolean(onShuffleSimilar) && effectiveTab === 'history' && history.length > 0 && !currentPluginId;

  const header =
    strip || currentSound || linkedSoundHint || saveSoundAs || showDrawerSimilar ? (
      <div className="flex flex-col gap-1" data-testid="sdk-drawer-header">
        {strip}
        {currentSound && (
          <span
            className="text-[10px] text-sas-muted/60 truncate px-0.5"
            title={currentSound}
          >
            {currentSound}
          </span>
        )}
        {(saveSoundAs || showDrawerSimilar) && (
          <div className="flex items-center justify-between gap-2 flex-wrap">
            {saveSoundAs ? <div className="min-w-0 flex-1">{saveSoundAs}</div> : <span />}
            {showDrawerSimilar && (
              <button
                type="button"
                data-testid="sdk-drawer-similar-button"
                disabled={fxDisabled}
                onClick={onShuffleSimilar}
                title="Audition the next closest acoustic cousin of your pinned sound (keeps MIDI)"
                className="min-h-[32px] px-2.5 py-1 text-xs font-semibold rounded-md sm:rounded-sm border border-sas-accent/60 bg-sas-accent/15 text-sas-accent hover:bg-sas-accent/25 active:bg-sas-accent/30 transition-colors flex-shrink-0 disabled:opacity-40"
              >
                ≈ Try Similar
              </button>
            )}
          </div>
        )}
        {linkedSoundHint && (
          <span
            data-testid="sdk-drawer-linked-hint"
            className="text-[10px] text-sas-accent/80 px-0.5"
          >
            {linkedSoundHint}
          </span>
        )}
      </div>
    ) : null;

  // ---- Freeze tab (@since SDK 2.46.0) ----
  if (effectiveTab === 'freeze') {
    return (
      <div className="flex flex-col gap-2" data-testid="sdk-drawer-freeze">
        {header}
        <TrackFreezeSection
          state={fz.state}
          busy={fz.busy}
          error={fz.error}
          onFreeze={() => void fz.freeze()}
          onUnfreeze={() => void fz.unfreeze()}
          onForceRefreeze={fz.forceRefreeze ? () => void fz.forceRefreeze!() : undefined}
        />
      </div>
    );
  }

  // ---- Frozen lock: while frozen, the sound-editing tabs yield to a notice
  // (their controls would be inaudible — the plugin chain is disabled and the
  // stem plays). The mixer strip lives OUTSIDE the drawer and stays live.
  if (fz.state?.frozen === true) {
    return (
      <div className="flex flex-col gap-2" data-testid="sdk-drawer-frozen-lock">
        {header}
        <div className="text-[11px] text-sas-muted/80 leading-snug rounded-sm border border-sas-border bg-sas-panel-alt px-2 py-2">
          ❄ This track is frozen — it plays its rendered stem, so sound editing here would be
          inaudible. Volume, pan, mute and solo stay live.
        </div>
        <button
          type="button"
          data-testid="sdk-drawer-frozen-goto"
          onClick={() => onTabChange?.('freeze')}
          className="w-full py-2 text-xs font-medium rounded-sm border border-sas-accent bg-sas-accent/20 text-sas-accent hover:bg-sas-accent/40 transition-colors"
        >
          Open the Freeze tab to unfreeze
        </button>
      </div>
    );
  }

  // ---- Edit tab (piano-roll MIDI editor) ----
  if (effectiveTab === 'edit') {
    return (
      <div className="flex flex-col gap-2" data-testid="sdk-drawer-edit">
        {header}
        <PianoRollEditor
          notes={editNotes ?? []}
          onChange={onNotesChange ?? ((): void => {})}
          bars={editBars ?? 4}
          bpm={editBpm ?? 120}
          beatsPerBar={editBeatsPerBar}
          snap={editSnap}
          onAuditionNote={onAuditionNote}
        />
      </div>
    );
  }

  // ---- FX tab (3rd-party FX only @since SDK 3.0.0) ----
  if (effectiveTab === 'fx') {
    return (
      <div className="flex flex-col gap-2" data-testid="sdk-drawer-fx">
        {header}
        {externalFxHost && (
          <TrackExternalFxSection host={externalFxHost} trackId={trackId} disabled={fxDisabled} />
        )}
        {altTracks && (
          <TrackAlternativesSection {...altTracks} trackId={trackId} disabled={fxDisabled} />
        )}
      </div>
    );
  }

  // ---- Import tab ----
  if (effectiveTab === 'import') {
    const soundNoun = /preset/i.test(importSoundLabel ?? '')
      ? 'preset'
      : /sample/i.test(importSoundLabel ?? '')
        ? 'sample'
        : 'sound';
    return (
      <div className="flex flex-col gap-2" data-testid="sdk-drawer-import">
        {header}
        {my && externalFxHost && (
          <>
            <input
              type="search"
              value={soundSearch}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setSoundSearch(e.target.value)}
              placeholder={inlineImport ? 'Search my sounds, scenes and tracks…' : 'Search my sounds…'}
              aria-label="Search sounds"
              className="sas-input w-full min-w-0 px-2 py-1 text-base sm:text-xs"
              data-testid="sdk-sound-search"
            />
            <MySoundsList my={my} host={externalFxHost} query={soundSearch} />
          </>
        )}
        {(inlineImport || onImportSound) && (
        <p className="text-[11px] text-sas-muted/70 leading-snug">
          Copy the sound from a matching track in another scene — your MIDI stays, only the{' '}
          {soundNoun} changes.
        </p>
        )}
        {inlineImport && externalFxHost ? (
          <ImportTrackBrowser
            host={externalFxHost}
            mode="sound"
            onPick={onImportPick}
            variant="inline"
            testIdPrefix="sdk-drawer-import"
            filter={my ? soundSearch : ''}
          />
        ) : onImportSound ? (
          <button
            type="button"
            data-testid="sdk-drawer-import-sound"
            onClick={onImportSound}
            className="w-full px-2 py-1.5 text-[11px] rounded-sm border border-sas-border text-sas-muted hover:border-sas-accent hover:text-sas-accent transition-colors"
            title="Copy a sound from a track in another scene (whatever its chords)"
          >
            ⇪ {importSoundLabel ?? 'Import Sound'}
          </button>
        ) : null}
      </div>
    );
  }

  // ---- History tab ----
  if (effectiveTab === 'history') {
    const order = history.map((_, i) => i).reverse(); // newest first
    const canManageGlobalPrefs = Boolean(presetPrefs && history.some((e) => presetPrefs.extractPresetId(e.descriptor)));
    const hiddenCount = canManageGlobalPrefs && presetPrefs ? presetPrefs.hiddenCount() : 0;
    const globalFavorites =
      presetPrefs && mySounds && (canManageGlobalPrefs || pickEnabled)
        ? presetPrefs.listFavorites()
        : [];

    return (
      <div className="flex flex-col gap-2">
        {header}
        {history.length === 0 ? (
          <div
            className="text-xs text-sas-muted/60 text-center py-3"
            data-testid="sdk-history-empty"
          >
            No sounds yet — shuffle to build history.
          </div>
        ) : (
          <ul
            className="flex flex-col gap-1 max-h-[160px] overflow-y-auto"
            data-testid="sdk-history-list"
          >
            {order.map((i) => {
              const entry = history[i];
              const isCurrent = i === soundHistoryCursor;
              const entryPresetId = presetPrefs?.extractPresetId(entry.descriptor) ?? null;
              const isFav = Boolean(
                entry.favorite || (entryPresetId && presetPrefs?.isFavoriteDescriptor(entry.descriptor)),
              );
              const isHidden = Boolean(
                entryPresetId && presetPrefs?.isHiddenDescriptor(entry.descriptor),
              );
              return (
                <li key={i} className="flex items-center gap-1">
                  <button
                    type="button"
                    data-testid="sdk-history-entry"
                    aria-current={isCurrent ? true : undefined}
                    disabled={isCurrent && !retryCurrentSound}
                    onClick={() => onRestoreSound?.(i)}
                    className={`flex-1 min-w-0 flex items-center justify-between px-2 py-1.5 rounded-sm border text-left text-xs transition-colors ${
                      isCurrent
                        ? `border-sas-accent bg-sas-accent/20 text-sas-accent${retryCurrentSound ? '' : ' cursor-default'}`
                        : isHidden
                          ? 'border-sas-border/50 bg-sas-panel text-sas-muted/45 line-through hover:border-sas-border'
                          : 'border-sas-border bg-sas-panel-alt text-sas-muted hover:border-sas-accent hover:text-sas-accent'
                    }`}
                    title={isCurrent && !retryCurrentSound ? 'Current sound' : `Restore: ${entry.label}`}
                  >
                    <span className="truncate">{entry.label}</span>
                    <span className="text-[10px] text-sas-muted/60 flex-shrink-0 ml-2 no-underline">
                      {isCurrent ? (
                        retryCurrentSound ? (
                          <>
                            <span className="sm:hidden">● current</span>
                            <span className="hidden sm:inline">● current · restore again</span>
                          </>
                        ) : (
                          '● current'
                        )
                      ) : (
                        'restore'
                      )}
                    </span>
                  </button>
                  {onToggleFavorite && (
                    <button
                      type="button"
                      data-testid="sdk-history-favorite"
                      onClick={() => {
                        const nextFav = !isFav;
                        if (Boolean(entry.favorite) !== nextFav) {
                          onToggleFavorite(i);
                        }
                        if (entryPresetId && presetPrefs) {
                          presetPrefs.setFavoriteDescriptor(entry.descriptor, nextFav);
                        }
                      }}
                      className={`flex-shrink-0 px-1 py-0.5 text-sm leading-none transition-colors ${
                        isFav
                          ? 'text-sas-brass'
                          : 'text-sas-muted/40 hover:text-sas-brass'
                      }`}
                      aria-label={isFav ? 'Unfavorite' : 'Favorite'}
                      title={
                        isFav
                          ? 'Remove from ★ Favorites'
                          : 'Save to ★ Favorites (available across all projects)'
                      }
                    >
                      {isFav ? '★' : '☆'}
                    </button>
                  )}
                  {entryPresetId && presetPrefs && (
                    <button
                      type="button"
                      data-testid="sdk-history-hide-preset"
                      aria-pressed={isHidden}
                      aria-label={isHidden ? 'Unhide from shuffle' : 'Hide from shuffle'}
                      title={
                        isHidden
                          ? 'Hidden from future shuffles — tap to unhide'
                          : 'Hide this preset from future shuffles'
                      }
                      onClick={() => {
                        presetPrefs.toggleHiddenDescriptor(entry.descriptor);
                      }}
                      className={`flex-shrink-0 px-1 py-0.5 text-xs leading-none rounded-sm transition-colors ${
                        isHidden
                          ? 'text-sas-danger bg-sas-danger/15 border border-sas-danger/40'
                          : 'text-sas-muted/35 hover:text-sas-danger'
                      }`}
                    >
                      🚫
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        {hiddenCount > 0 && presetPrefs && (
          <div
            className="flex items-center justify-between px-2 py-1 rounded-sm bg-sas-panel-alt/60 border border-sas-border/60 text-[11px] text-sas-muted"
            data-testid="sdk-hidden-presets-bar"
          >
            <span>
              {hiddenCount} preset{hiddenCount === 1 ? '' : 's'} hidden from shuffle
            </span>
            <button
              type="button"
              data-testid="sdk-reset-hidden-presets"
              onClick={() => presetPrefs.resetHidden()}
              className="text-sas-accent hover:underline font-medium"
            >
              Reset
            </button>
          </div>
        )}

        {globalFavorites.length > 0 && mySounds && presetPrefs && (
          <div className="pt-1.5 border-t border-sas-border/60 flex flex-col gap-1" data-testid="sdk-global-favorites-section">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-sas-brass px-0.5">
              ★ Favorites ({globalFavorites.length})
            </span>
            <ul className="flex flex-col gap-1 max-h-[120px] overflow-y-auto" data-testid="sdk-global-favorites-list">
              {globalFavorites.map((fav) => (
                <li key={fav.presetId} className="flex items-center gap-1">
                  <button
                    type="button"
                    data-testid="sdk-global-favorite-apply"
                    onClick={() => void mySounds.apply(fav.descriptor, fav.label)}
                    className="flex-1 min-w-0 flex items-center justify-between px-2 py-1 rounded-sm border border-sas-border bg-sas-panel-alt text-left text-xs text-sas-text hover:border-sas-accent hover:text-sas-accent transition-colors"
                    title={`Apply favorite: ${fav.label}`}
                  >
                    <span className="truncate">{fav.label}</span>
                    <span className="text-[10px] text-sas-muted/70 flex-shrink-0 ml-2">apply</span>
                  </button>
                  <button
                    type="button"
                    data-testid="sdk-global-favorite-remove"
                    aria-label={`Remove ${fav.label} from favorites`}
                    title="Remove from ★ Favorites"
                    onClick={() => presetPrefs.unfavoriteById(fav.presetId)}
                    className="flex-shrink-0 px-1 py-0.5 text-sm leading-none text-sas-brass hover:text-sas-muted transition-colors"
                  >
                    ★
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    );
  }

  // ---- Synth tab: native editor stage ----
  if (effectiveTab === 'pick' && editorStage) {
    return (
      <div className="flex flex-col gap-2">
        {header}
        <div className="flex items-center gap-2">
          <button
            onClick={() => onBackToInstruments?.()}
            className="px-2 py-1 text-xs rounded-sm border border-sas-border text-sas-muted hover:text-sas-accent hover:border-sas-accent transition-colors"
          >
            &larr; Back
          </button>
          <span className="text-xs text-sas-muted font-medium truncate flex-1">
            {selectedInstrumentName ?? 'Plugin'}
          </span>
        </div>
        <button
          onClick={() => onShowEditor?.()}
          className="w-full py-2 text-xs font-medium rounded-sm border border-sas-accent bg-sas-accent/20 text-sas-accent hover:bg-sas-accent/40 transition-colors"
        >
          Open Plugin Editor
        </button>
      </div>
    );
  }

  // ---- Synth tab: instrument grid (default) ----
  const isDefaultSelected = currentPluginId === null;
  const isSelected = (pluginId: string): boolean => pluginId === currentPluginId;

  return (
    <div className="flex flex-col gap-2">
      {header}
      {/* Search + Refresh row */}
      <div className="flex items-center gap-2 min-w-0">
        <input
          type="text"
          value={search}
          onChange={(e: React.ChangeEvent<HTMLInputElement>) => setSearch(e.target.value)}
          placeholder="Search instruments..."
          aria-label="Search instruments"
          className="sas-input flex-1 min-w-0 px-2 py-1 text-base sm:text-xs"
        />
        <button
          onClick={() => onRefresh?.()}
          disabled={isLoading}
          className="px-2 py-1 text-xs rounded-sm border border-sas-border text-sas-muted hover:text-sas-accent hover:border-sas-accent transition-colors disabled:opacity-50"
          title="Re-scan plugins"
        >
          {isLoading ? '...' : 'Refresh'}
        </button>
      </div>

      {/* Instrument grid */}
      {isLoading && instruments.length === 0 ? (
        <div className="text-xs text-sas-muted/60 text-center py-3">Scanning plugins...</div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-1 max-h-[140px] overflow-y-auto">
          {/* Permanent entry of the default instrument — always available */}
          <button
            key="__surge-xt-default__"
            onClick={() => onSelect?.(defaultPluginId)}
            className={`flex flex-col items-start px-2 py-1.5 rounded-sm border text-left transition-colors ${
              isDefaultSelected
                ? 'border-sas-accent bg-sas-accent/20 text-sas-accent'
                : 'border-sas-border bg-sas-panel-alt text-sas-muted hover:border-sas-accent hover:text-sas-accent'
            }`}
            title={`${defaultName} — Default instrument`}
          >
            <span className="text-xs font-medium truncate w-full">
              {isDefaultSelected && '✓ '}{defaultName}
            </span>
            <span className="text-[9px] text-sas-muted/50 truncate w-full">Default</span>
          </button>
          {/* Scanned instruments */}
          {filtered.map((inst: InstrumentDescriptor) => {
            const selected = isSelected(inst.pluginId);
            return (
              <button
                key={inst.pluginId}
                onClick={() => onSelect?.(inst.pluginId)}
                className={`flex flex-col items-start px-2 py-1.5 rounded-sm border text-left transition-colors ${
                  selected
                    ? 'border-sas-accent bg-sas-accent/20 text-sas-accent'
                    : inst.missing
                      ? 'border-sas-brass/50 bg-sas-brass/10 text-sas-brass hover:border-sas-brass'
                      : 'border-sas-border bg-sas-panel-alt text-sas-muted hover:border-sas-accent hover:text-sas-accent'
                }`}
                title={`${inst.name ?? ''} by ${inst.manufacturer ?? ''} (${(inst.type ?? '').toUpperCase()})${inst.missing ? ' — MISSING' : ''}`}
              >
                <span className="text-xs font-medium truncate w-full">
                  {selected && '✓ '}
                  {inst.name}
                </span>
                <span className="text-[9px] text-sas-muted/50 truncate w-full">
                  {inst.manufacturer || (inst.type ?? '').toUpperCase()}
                </span>
              </button>
            );
          })}
          {filtered.length === 0 && (
            <div className="col-span-2 text-xs text-sas-muted/60 text-center py-2">
              {search.trim() ? 'No matches' : 'No other plugins found'}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Backwards-compatible alias — the drawer was named `InstrumentDrawer` before it grew FX/Import tabs. */
export { TrackDrawer as InstrumentDrawer };

export default TrackDrawer;
