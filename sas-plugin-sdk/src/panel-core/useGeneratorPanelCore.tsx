/**
 * useGeneratorPanelCore — the shared state/effects/handlers engine behind
 * generator panels (synth today; bass next; drum/instrument candidates).
 *
 * Verbatim extraction of the synth panel monolith's family-agnostic ~85%
 * (SynthGeneratorPanel.tsx), parameterized by a GeneratorPanelAdapter. Every
 * timing (500ms prompt debounce, 500ms agent-mutation coalesce, 300ms notes
 * save, 350ms add-focus), every scene-data key (`track:<dbId>:…`), every
 * toast string, and every host-call sequence is frozen by the Phase-0
 * behavior pin (sas-app/src/__tests__/synth-panel-behavior.test.tsx).
 *
 * The returned `core` object is consumed by GeneratorPanelShell (render) and
 * closed over by family adapters (generation strategies, group renderers).
 *
 * @since SDK 2.35.0
 */

import { storeSoon, type StoreSoon } from '../store-soon';
import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import type {
  PluginUIProps,
  PluginHost,
  PluginTrackHandle,
  PluginTrackRuntimeState,
  PluginMidiNote,
  BulkAddPlaceholderTrack,
  InstrumentDescriptor,
} from '../types/plugin-sdk.types';
import { useSceneState } from '../hooks/useSceneState';
import { useAnySolo } from '../hooks/useAnySolo';
import { useSoundHistory, type TrackSoundHistory } from '../hooks/useSoundHistory';
import { useTrackReorder, type UseTrackReorderResult } from '../hooks/useTrackReorder';
import { useTrackLevels, type TrackLevelsHandle } from '../hooks/useTrackLevels';
import { parseCrossfadePairs, type CrossfadePairMeta } from '../crossfade-meta';
import { parseFades, splitFadeEntries, type FadeEntry } from '../fade-meta';
import type { DrawerTab } from '../components/TrackDrawer';
import { type GeneratorTrackState, newTrackState, carryTrackViewState, friendlyTrackLabel, nextFriendlyTrackName, keepNewerEdits, keepNewerRows } from './track-state';
import { usePromptDrafts } from './prompt-drafts';
import { useSoundEdits } from './sound-edits';
import { useGenerationStops } from '../hooks/useGenerationStops';
import { CREATION_WAITS, creationWaits } from '../hooks/useOneCreation';
import { generationBlockedBy, trackDataKey } from './panel-helpers';
import { runLinkedBroadcast, LINKED_APPLY_VERDICT_TIMEOUT_MS, type GroupBroadcastProgress } from './linked-broadcast';
import { runGenerationTurn } from './generation-progress';
import { copyTrackFxBestEffort } from './fx-copy';
import { inOneEdit, LoadOrder } from './scene-record';
import { panelClipEndSeconds, panelQuarterNotesPerBar } from './meter';
import {
  parseTrackGroups,
  resolveTrackGroups,
  type TrackGroupMeta,
  type ResolvedGroupsResult,
  type ResolvedTrackGroup,
} from './group-meta';
import { altGroupsFromTracks, type AltTrackMeta } from './alt-tracks';
import { createTracksChangedChannel } from './tracks-changed';
import { EditBufferClock, editBuffersToRefresh, sameEditBuffer } from './edit-buffer';
import { whenScanned } from '../hooks/when-scanned';
import { findRevealTrackId } from './reveal';
import type {
  GeneratorPanelAdapter,
  GenerationServices,
  CoreTrackHandlers,
} from './adapter.types';
import {
  useTransitionOps,
  type TransitionOps,
  type ResolvedCrossfadePair,
  type ResolvedFade,
  type ResolvedGroupFade,
} from './useTransitionOps';

const EMPTY_PLACEHOLDERS: BulkAddPlaceholderTrack[] = [];

export interface UseGeneratorPanelCoreOptions {
  /** The panel's PluginUIProps, passed through whole. */
  ui: PluginUIProps;
  /** Family adapter — MUST be referentially stable (useMemo on [host]). */
  adapter: GeneratorPanelAdapter;
}

/** Everything GeneratorPanelShell + family extensions consume. */
export interface GeneratorPanelCore {
  ui: PluginUIProps;
  adapter: GeneratorPanelAdapter;

  // Track state
  tracks: GeneratorTrackState[];
  setTracks: React.Dispatch<React.SetStateAction<GeneratorTrackState[]>>;
  isLoadingTracks: boolean;
  loadTracks(incremental?: boolean): Promise<void>;
  engineToDbId(trackId: string): string;
  /**
   * Subscribe to "this panel's track set changed". Fires after every
   * successful, non-stale `loadTracks` (which every create path, agent
   * mutation, engine-ready re-adopt and bulk-compose completion ends in) and
   * after an Add Track that doesn't reload. `GeneratorPanelShell` forwards it
   * to `usePanelBus().notifyTracksChanged`, so a new track joins its scene
   * bus at once (S-027 gap G1). Stable identity; returns the unsubscribe.
   * @since SDK 3.19.0
   */
  onTracksChanged(listener: () => void): () => void;

  // Meters / solo / reorder / history
  supportsMeters: boolean;
  trackLevels: TrackLevelsHandle;
  anySolo: boolean;
  reorder: UseTrackReorderResult;
  soundHistory: ReturnType<typeof useSoundHistory>;

  // Bulk compose
  isComposing: boolean;
  placeholders: BulkAddPlaceholderTrack[];

  // Header-derived state
  isAddingTrack: boolean;
  isExportingMidi: boolean;
  designerView: boolean;
  canCrossfade: boolean;
  needsContract: boolean;
  xfFromId: string | null;
  xfToId: string | null;

  // Import: a modal for whole tracks, the drawer's inline browser for sounds
  importOpen: boolean;
  setImportOpen(open: boolean): void;
  /** Apply a picked source sound to `target` (the drawer Import tab's row). */
  handleSoundImportPickFor(
    target: GeneratorTrackState,
    sel: { sourceTrackDbId: string; trackName: string; sceneName: string },
  ): Promise<void>;
  handlePortTrack(sel: {
    sourceTrackDbId: string;
    trackName: string;
    role?: string;
  }): Promise<void>;
  /**
   * ImportTrackModal's `onImported` — the host already made the copy, so this
   * only runs the family's `onTrackCreated` stamp (origin 'import') and
   * reloads. Group families depend on it: the copied group meta still names
   * the SOURCE scene's anchor. @since SDK 2.68.0
   */
  handleImportedTrack(handle: PluginTrackHandle, edit?: PluginHost): Promise<void>;

  // Transition machinery
  transition: TransitionOps;
  crossfadePairsMeta: CrossfadePairMeta[];
  fadesMeta: FadeEntry[];
  resolvedCrossfadePairs: ResolvedCrossfadePair[];
  crossfadeMemberDbIds: Set<string>;
  resolvedFades: ResolvedFade[];
  fadeMemberDbIds: Set<string>;
  /** Classic single-track fades (resolvedFades minus group members). @since SDK 2.41.0 */
  resolvedSingleFades: ResolvedFade[];
  /** Verbatim group fades, memberIndex-ordered. @since SDK 2.41.0 */
  resolvedGroupFades: ResolvedGroupFade[];

  // Generic group extensions
  resolvedGenericGroups: Record<string, ResolvedGroupsResult<unknown, GeneratorTrackState>>;
  genericGroupMemberDbIds: Set<string>;

  /**
   * Alt-track groups (round-robin alternatives) resolved against live tracks,
   * empty unless `features.altTracks` and the host supports the surface.
   * @since SDK 2.66.0
   */
  resolvedAltGroups: ResolvedTrackGroup<AltTrackMeta, GeneratorTrackState>[];
  /** dbIds rendered inside an alt bracket — excluded from the normal rows. @since SDK 2.66.0 */
  altGroupMemberDbIds: Set<string>;
  /** groupId → rotation pinned (holds the current member). @since SDK 2.66.0 */
  altGroupPins: Record<string, boolean>;
  /** True when this panel + host both support alternatives. @since SDK 2.66.0 */
  altTracksEnabled: boolean;
  /** Group n owned tracks (engine ids) as alternatives, then reload. @since SDK 2.66.0 */
  groupAlternatives: (trackIds: readonly string[]) => Promise<void>;
  /** Remove one member from its alt group, then reload. @since SDK 2.66.0 */
  removeAlternative: (trackId: string) => Promise<void>;
  /** Pin/unpin a group's rotation. @since SDK 2.66.0 */
  setAltGroupPinned: (groupId: string, pinned: boolean) => Promise<void>;

  /**
   * Live progress of a linked-group broadcast (a sound or instrument being
   * applied serially across every linked sibling), or null when idle. The
   * shell renders a blocking overlay from this while the applies run; the
   * completion toast (all parts / some parts only) fires from the core.
   * @since SDK 2.49.0
   */
  groupBroadcast: GroupBroadcastProgress | null;

  // Instrument picker
  availableInstruments: InstrumentDescriptor[];
  instrumentsLoading: boolean;

  // Per-track handlers (bundled for group render contexts + shell rows)
  handlers: CoreTrackHandlers;
  handleGenerate(trackId: string): Promise<void>;
  handleShuffle(trackId: string): Promise<void>;
  handleShuffleSimilar(trackId: string): Promise<void>;
  /**
   * History-tab restore + linked-group broadcast (@since SDK 2.48.0) — the
   * shell wires this as every row's onRestoreSound. Identical to
   * soundHistory.restoreTo for panels without broadcastTargets.
   */
  handleRestoreSound(trackId: string, index: number): Promise<void>;
  /** Put a sound the user saved on a track, into its history and on its linked siblings. Throws why it can't. */
  applySavedSound(trackId: string, descriptor: unknown, label: string): Promise<void>;
  /**
   * One-shot linked sync (@since SDK 2.48.0): capture the track's CURRENT
   * sound and broadcast it to its linked siblings — for edits made inside a
   * plugin's own editor, which fire no change event.
   */
  handleSyncSoundToGroup(trackId: string): Promise<void>;
  handleAddTrack(): Promise<void>;
  handleDeleteTrack(trackId: string): Promise<void>;
  handleExportMidi(): Promise<void>;
  handlePromptChange(trackId: string, prompt: string): void;
  handleMuteToggle(trackId: string): void;
  handleSoloToggle(trackId: string): void;
  handleVolumeChange(trackId: string, volume: number): void;
  handlePanChange(trackId: string, pan: number): void;
  handleTabChange(trackId: string, tab: DrawerTab): void;
  handleToggleDrawer(trackId: string): void;
  toggleFxDrawer(trackId: string): void;
  closeDrawer(trackId: string): void;
  handleNotesChange(trackId: string, notes: PluginMidiNote[]): void;
  handleProgressChange(trackId: string, pct: number): void;
  handleCopy(trackId: string): Promise<void>;
  handleInstrumentSelect(trackId: string, pluginId: string): Promise<void>;
  handleShowEditor(trackId: string): Promise<void>;
  handleBackToInstruments(trackId: string): void;
  handleRefreshInstruments(): void;
  onAuditionNote(trackId: string, pitch: number, velocity: number, ms: number): void;

  // Services factory for strategies / group ops
  makeServices(): GenerationServices;
  setGroupMute(trackIds: string[], muted: boolean): void;
  setGroupSolo(trackIds: string[], solo: boolean): void;
  deleteGroup(
    members: Array<{ engineId: string; dbId: string }>,
    cleanupKeySuffixes: string[],
    edit?: PluginHost,
  ): Promise<void>;
}

export function useGeneratorPanelCore({
  ui,
  adapter,
}: UseGeneratorPanelCoreOptions): GeneratorPanelCore {
  const {
    host,
    activeSceneId,
    isAuthenticated,
    isConnected,
    onHeaderContent,
    onLoading,
    sceneContext,
    onOpenContract,
    onExpandSelf,
    isExpanded,
  } = ui;
  const { identity, features } = adapter;
  const logTag = identity.logTag;

  // Dev guard for the historical render-loop failure mode: an unstable
  // adapter identity re-creates loadTracks every render.
  const adapterRef = useRef(adapter);
  useEffect(() => {
    if (adapterRef.current !== adapter) {
      adapterRef.current = adapter;
      // eslint-disable-next-line no-console
      console.warn(
        `[${logTag}] GeneratorPanelAdapter identity changed between renders — ` +
          'wrap it in useMemo(() => createAdapter(host), [host]) to avoid load loops.',
      );
    }
  }, [adapter, logTag]);

  // Cosmetic per-track peak meters. Poll ONLY while this panel is expanded.
  // Older hosts (no getTrackLevels) degrade to no meter via `supportsMeters`.
  const supportsMeters = typeof host.getTrackLevels === 'function';
  const trackLevels = useTrackLevels(host, isExpanded);

  const [tracks, setTracks] = useState<GeneratorTrackState[]>([]);
  const [isLoadingTracks, setIsLoadingTracks] = useState(false);
  const [groupBroadcast, setGroupBroadcast] = useState<GroupBroadcastProgress | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [designerView, setDesignerView] = useState(false);
  const [transitionSourceTotal, setTransitionSourceTotal] = useState(0);
  const [crossfadePairsMeta, setCrossfadePairsMeta] = useState<CrossfadePairMeta[]>([]);
  const [fadesMeta, setFadesMeta] = useState<FadeEntry[]>([]);
  const [genericGroupMetas, setGenericGroupMetas] = useState<
    Record<string, TrackGroupMeta<unknown>[]>
  >({});
  // Scene-keyed compose state: preserved when switching scenes via SDK hook.
  const [isComposing, , setIsComposingForScene] = useSceneState(activeSceneId, false);
  const [placeholders, , setPlaceholdersForScene] = useSceneState<BulkAddPlaceholderTrack[]>(
    activeSceneId,
    EMPTY_PLACEHOLDERS,
  );
  /** Notes that were drawn but not saved yet, by track: each is saved a moment after the last change. */
  const unsavedNotes = useRef<Record<string, StoreSoon>>({});
  const promptDrafts = usePromptDrafts(host, activeSceneId);
  const generationStops = useGenerationStops(host);
  const soundEdits = useSoundEdits();
  const mixEdits = useSoundEdits();
  const orderEdits = useSoundEdits();
  // Tracks whose piano-roll notes have already been loaded (or seeded from a
  // fresh generation). Guards the Edit tab against re-fetching on every open
  // and against clobbering unsaved edits.
  const editLoadStartedRef = useRef<Set<string>>(new Set());
  // Which of those buffers hold an edit the document does not have yet (edit-buffer.ts).
  const editClockRef = useRef(new EditBufferClock());
  const [availableInstruments, setAvailableInstruments] = useState<InstrumentDescriptor[]>([]);
  const [instrumentsLoading, setInstrumentsLoading] = useState(false);
  /** Maps engine track ID → stable DB UUID for plugin_data key construction */
  const engineToDbIdRef = useRef<Map<string, string>>(new Map());

  // Stale-scene guard: clear on real scene transitions so the gap between
  // scene switch and load completion shows empty, not the prior scene's tracks.
  const tracksLoadedForSceneRef = useRef<string | null>(null);
  const loads = useRef(new LoadOrder()).current;

  // "The track set changed" → the shell's panel bus re-read (S-027 S8, gap
  // G1). One channel for the panel's lifetime: stable, so listing it in
  // loadTracks' deps never re-creates loadTracks.
  const [tracksChanged] = useState(createTracksChangedChannel);

  // --- Sound history ------------------------------------------------------
  // Persist per-track history to project scene-data so it survives reopen.
  const persistSoundHistory = useCallback(
    (trackId: string, state: TrackSoundHistory): void => {
      if (!activeSceneId) return;
      const dbId = engineToDbIdRef.current.get(trackId) ?? trackId;
      soundEdits.run(dbId, () => host.setSceneData(activeSceneId, trackDataKey(dbId, 'soundHistory'), state)).catch(() => {});
    },
    [host, activeSceneId, soundEdits],
  );
  const restoreHistorySound = adapter.sound.restoreHistorySound ?? adapter.sound.applySound;
  const soundHistory = useSoundHistory(restoreHistorySound, {
    max: adapter.sound.historyMax,
    onChange: persistSoundHistory,
  });
  // Cross-panel: dim non-soloed rows when ANY track (any panel) is soloed.
  const anySolo = useAnySolo(host);

  // Drag-to-reorder rows: optimistic local reorder + persist via
  // host.reorderTracks by the stable dbId so order survives project reopen.
  const orderHost = useMemo(
    () => ({ reorderTracks: (ids: string[]) => orderEdits.run('rows', () => host.reorderTracks(ids)) }),
    [host, orderEdits],
  );
  const reorder = useTrackReorder<GeneratorTrackState>({
    host: orderHost,
    items: tracks,
    setItems: setTracks,
    getId: (t) => t.handle.dbId,
  });

  /** The rows as they were when the scene went away. The same scene can be back a moment later; another one drops them. */
  const leftRowsRef = useRef<{ sceneId: string; rows: GeneratorTrackState[] } | null>(null);
  /** The rows on the screen now. Set while they are drawn: an effect would tell a load that starts right after of no row. */
  const rowsNowRef = useRef(tracks);
  rowsNowRef.current = tracks;

  // --- Load tracks when scene changes -------------------------------------
  const loadTracks = useCallback(
    async (incremental = false): Promise<void> => {
      // Snapshot the scene this load is for. Each await is a chance for
      // activeSceneId to change or a newer load to take over; when that
      // happens this load must NOT write state.
      const sceneAtStart = activeSceneId;
      if (!sceneAtStart) {
        if (tracksLoadedForSceneRef.current && rowsNowRef.current.length > 0) {
          leftRowsRef.current = { sceneId: tracksLoadedForSceneRef.current, rows: rowsNowRef.current };
        }
        setTracks([]);
        setCrossfadePairsMeta([]);
        setFadesMeta([]);
        setGenericGroupMetas({});
        tracksLoadedForSceneRef.current = null;
        // No scene → nothing to load → not loading (prevents a stuck spinner
        // when a load is superseded by a brief null effectiveSceneId).
        setIsLoadingTracks(false);
        return;
      }

      if (leftRowsRef.current?.sceneId !== sceneAtStart) leftRowsRef.current = null;
      const left = leftRowsRef.current?.rows ?? [];
      // Scene changed since the last load → clear immediately so the user
      // sees the new (empty) state, not the prior scene's tracks.
      const switched = tracksLoadedForSceneRef.current !== sceneAtStart;
      if (!incremental && switched) {
        setTracks([]);
        // A reload of this scene keeps the histories: a sound picked while it runs would else save a history that
        // holds only the new sound.
        if (left.length === 0) soundHistory.reset();
      }
      tracksLoadedForSceneRef.current = sceneAtStart;

      const load = loads.begin();
      const isStale = (): boolean => tracksLoadedForSceneRef.current !== sceneAtStart || load.overtaken();

      // Only show "Loading tracks..." when there are no tracks yet.
      if (!incremental) setIsLoadingTracks(true);
      const promptShown = promptDrafts.beginLoad();
      const soundChanged = soundEdits.beginLoad();
      const mixChanged = mixEdits.beginLoad();
      const orderChanged = orderEdits.beginLoad();
      const shownBefore = switched && !incremental ? new Set<string>() : new Set(rowsNowRef.current.map((track) => track.handle.dbId));
      try {
        await host.adoptSceneTracks();
        if (isStale()) return;
        const handles = await host.getPluginTracks();
        if (isStale()) return;
        const sceneData = (await host.getAllSceneData(sceneAtStart)) as Record<string, unknown>;
        if (isStale()) return;

        // Build engine→dbId lookup for callbacks that receive engine IDs
        const idMap = new Map<string, string>();
        for (const h of handles) {
          idMap.set(h.id, h.dbId);
        }
        engineToDbIdRef.current = idMap;

        const trackStates: GeneratorTrackState[] = [];
        const hasNativeEditorByDbId = new Map<string, boolean>();
        for (const handle of handles) {
          // Get runtime state
          let runtimeState: PluginTrackRuntimeState = {
            id: handle.id,
            muted: false,
            solo: false,
            volume: 0.75,
            pan: 0,
          };
          let hasMidi = false;
          try {
            const info = await host.getTrackInfo(handle.id);
            runtimeState = {
              id: handle.id,
              muted: info.muted,
              solo: info.soloed,
              volume: info.volume,
              pan: info.pan,
              ...(typeof info.waiting === 'boolean' ? { waiting: info.waiting } : {}),
              ...(info.soundNotice ? { soundNotice: info.soundNotice } : {}),
            };
            hasMidi = info.hasMidi;
          } catch {
            // Use defaults
          }

          // Use stable DB UUID for plugin_data keys (engine IDs change on reload)
          const promptKey = trackDataKey(handle.dbId, 'prompt');
          let prompt = typeof sceneData[promptKey] === 'string' ? (sceneData[promptKey] as string) : '';

          // Fallback: read prompt from tracks table (bulk-add saves there)
          if (!prompt && handle.prompt) {
            prompt = handle.prompt;
            // Backfill into plugin_data so future loads find it directly.
            host.setSceneData(sceneAtStart, promptKey, prompt).catch(() => {});
          }

          // Detect missing or non-default instrument plugins (Desktop VST3/AU + Web Wasm synths)
          let instrumentMissing = false;
          let hydratedInstrumentPluginId: string | null = handle.instrumentPluginId ?? null;
          let hydratedInstrumentName: string | null = handle.instrumentName ?? null;
          let hasNativeEditorOnHydrate = Boolean(handle.instrumentPluginId);
          try {
            const instrDescriptor = await host.getTrackInstrument(handle.id);
            if (instrDescriptor) {
              hydratedInstrumentPluginId = instrDescriptor.pluginId ?? hydratedInstrumentPluginId;
              hydratedInstrumentName = instrDescriptor.name ?? hydratedInstrumentName;
              if (instrDescriptor.missing) {
                instrumentMissing = true;
              }
              hasNativeEditorOnHydrate = instrDescriptor.format !== 'wasm' && instrDescriptor.format !== 'web-audio';
            } else if (!handle.instrumentPluginId) {
              hasNativeEditorOnHydrate = false;
            }
          } catch {
            // Non-fatal — assume available
          }

          const hydratedHandle =
            hydratedInstrumentPluginId !== (handle.instrumentPluginId ?? null) ||
            hydratedInstrumentName !== (handle.instrumentName ?? null)
              ? {
                  ...handle,
                  instrumentPluginId: hydratedInstrumentPluginId,
                  instrumentName: hydratedInstrumentName,
                }
              : handle;

          hasNativeEditorByDbId.set(handle.dbId, hasNativeEditorOnHydrate);
          trackStates.push(
            newTrackState(hydratedHandle, {
              prompt,
              role: handle.role ?? '',
              runtimeState,
              hasMidi,
              instrumentMissing,
            }),
          );
        }
        if (isStale()) return;
        load.shows();
        // Carry forward the in-memory piano-roll edit buffer AND the drawer's
        // view state for tracks that still exist (see carryTrackViewState):
        // a reload is a data refresh, not a UI reset.
        for (const ts of trackStates) ts.prompt = promptShown(ts.handle.dbId, ts.prompt);
        setTracks((prev) =>
          keepNewerEdits(
            prev,
            keepNewerRows(prev, carryTrackViewState([...left, ...prev], trackStates), shownBefore).map((t) => {
              if (hasNativeEditorByDbId.get(t.handle.dbId) === false && t.editorStage) {
                return { ...t, editorStage: false };
              }
              return t;
            }),
            mixChanged,
            orderChanged('rows'),
          ),
        );
        leftRowsRef.current = null;
        // Restore persisted history so it survives reopen.
        for (const ts of trackStates) {
          const persisted = sceneData[trackDataKey(ts.handle.dbId, 'soundHistory')];
          if (persisted && typeof persisted === 'object' && !soundChanged(ts.handle.dbId)) {
            soundHistory.restore(ts.handle.id, persisted as TrackSoundHistory);
          }
        }
        // Group crossfade members / fades (normal tracks linked via scene-data).
        if (!isStale()) {
          setCrossfadePairsMeta(parseCrossfadePairs(sceneData));
          setFadesMeta(parseFades(sceneData));
          // Generic group extensions (additive; families without extensions skip).
          if (adapter.groupExtensions && adapter.groupExtensions.length > 0) {
            const map: Record<string, TrackGroupMeta<unknown>[]> = {};
            for (const ext of adapter.groupExtensions) {
              map[ext.metaKey] = parseTrackGroups(sceneData, ext);
            }
            setGenericGroupMetas(map);
          }
          // Every create path (add, port, import, crossfade/fade, family
          // voices, bulk compose, agent tools) and every re-adopt ends in a
          // load: re-read the bus now so the host routes the new or adopted
          // tracks into it (S-027 G1). Coalesced on the bus side.
          tracksChanged.emit();
        }
      } catch (error: unknown) {
        // Closed meanwhile: there is nothing to load, and nothing went wrong.
        if ((error as { code?: unknown } | null)?.code !== 'NO_PROJECT') console.error(`[${logTag}] Failed to load tracks:`, error);
      } finally {
        // Only clear the loading indicator if no newer loadTracks took over.
        if (tracksLoadedForSceneRef.current === sceneAtStart) {
          setIsLoadingTracks(false);
        }
      }
    },
    [host, activeSceneId, soundHistory, adapter, logTag, tracksChanged, promptDrafts, soundEdits, mixEdits, orderEdits],
  );
  /** Saves a change of a track's mix, so that a load that is reading meanwhile leaves it alone. */
  const saveMix = useCallback(
    (trackId: string, save: () => Promise<void>): Promise<void> => mixEdits.run(engineToDbIdRef.current.get(trackId) ?? trackId, save),
    [mixEdits],
  );

  useEffect(() => {
    loadTracks();
  }, [loadTracks]);

  // Keep engine→dbId ref in sync with current tracks (for newly created
  // tracks that weren't present when loadTracks last ran)
  useEffect(() => {
    const map = new Map<string, string>();
    for (const t of tracks) {
      map.set(t.handle.id, t.handle.dbId);
    }
    engineToDbIdRef.current = map;
  }, [tracks]);

  // --- Reload tracks incrementally as individual bulk tracks complete ----
  const loadedCompletedIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (placeholders.length === 0) {
      loadedCompletedIdsRef.current.clear();
      return;
    }
    const newCompleted = placeholders.filter(
      (ph: BulkAddPlaceholderTrack) =>
        ph.status === 'completed' && !loadedCompletedIdsRef.current.has(ph.id),
    );
    if (newCompleted.length > 0) {
      for (const ph of newCompleted) {
        loadedCompletedIdsRef.current.add(ph.id);
      }
      console.log(
        `[${logTag}] ${newCompleted.length} track(s) completed, reloading. IDs:`,
        newCompleted.map((ph: BulkAddPlaceholderTrack) => ph.id),
      );
      loadTracks(true);
    }
  }, [placeholders, loadTracks, logTag]);

  // --- Re-adopt tracks after engine finishes full loading ---------------
  const adoptAndLoad = useCallback((): void => {
    loadTracks(true);
  }, [loadTracks]);

  useEffect(() => {
    const unsub = host.onEngineReady(() => {
      adoptAndLoad();
    });
    return unsub;
  }, [host, adoptAndLoad]);

  // Undo gives a track its sound back, but the list of the sounds it had is no part of a step: find the sound in it, so
  // that the row names what is heard.
  const followSounds = useCallback(async (): Promise<void> => {
    for (const { handle: { id, dbId } } of tracksRef.current) {
      if (soundHistory.list(id).entries.length < 2) continue;
      const soundChanged = soundEdits.beginLoad();
      const now = await adapter.sound.captureSoundDescriptor(id).catch(() => null);
      if (now && !soundChanged(dbId)) soundHistory.follow(id, now.descriptor);
    }
  }, [adapter, soundHistory, soundEdits]);

  // --- Re-adopt tracks after agent/CLI tool mutations --------------------
  // Debounced 500ms so a burst of tool calls coalesces into one reload.
  useEffect(() => {
    if (typeof host.onAfterAgentMutation !== 'function') return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let undone = false;
    const unsub = host.onAfterAgentMutation((change) => {
      undone ||= change?.undone === true;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        const follow = undone;
        undone = false;
        void loadTracks(true).then(() => (follow ? followSounds() : undefined));
      }, 500);
    });
    return () => {
      unsub?.();
      if (timer) clearTimeout(timer);
    };
  }, [host, loadTracks, followSounds]);

  // --- Subscribe to real-time track state changes -----------------------
  useEffect(() => {
    const unsub = host.onTrackStateChange((trackId: string, state: PluginTrackRuntimeState) => {
      setTracks((prev) => prev.map((t) => (t.handle.id === trackId ? { ...t, runtimeState: state } : t)));
    });
    return unsub;
  }, [host]);

  // --- Subscribe to compose progress events -----------------------------
  useEffect(() => {
    if (!features.bulkComposePlaceholders) return;
    console.log(`[${logTag}] Subscribing to composeProgress`);
    const unsub = host.onComposeProgress((event) => {
      const targetScene = event.sceneId;
      if (!targetScene) return;
      console.log(
        `[${logTag}] composeProgress event:`,
        event.phase,
        'sceneId:',
        targetScene,
        'placeholders:',
        event.placeholders?.length ?? 'none',
      );
      switch (event.phase) {
        case 'planning':
          setIsComposingForScene(targetScene, true);
          setPlaceholdersForScene(targetScene, []);
          break;
        case 'generating':
          setIsComposingForScene(targetScene, false);
          if (event.placeholders) {
            setPlaceholdersForScene(targetScene, event.placeholders);
          }
          break;
        case 'complete':
        case 'error':
          setIsComposingForScene(targetScene, false);
          setPlaceholdersForScene(targetScene, EMPTY_PLACEHOLDERS);
          break;
      }
    });
    return unsub;
  }, [host, setIsComposingForScene, setPlaceholdersForScene, features.bulkComposePlaceholders, logTag]);

  // Notes drawn just before the panel closes are saved, not dropped.
  useEffect(() => {
    const unsaved = unsavedNotes;
    return () => { for (const one of Object.values(unsaved.current)) one.now(); };
  }, []);

  // --- Add track --------------------------------------------------------
  // Re-entry guard: the ref is synchronous so rapid double-clicks can't both
  // pass the gate; the state mirrors it for the button's visual disable.
  const isAddingTrackRef = useRef(false);
  const [isAddingTrack, setIsAddingTrack] = useState(false);
  const handleAddTrack = useCallback(async (): Promise<void> => {
    if (isAddingTrackRef.current) return;
    if (!activeSceneId) {
      host.showToast('warning', 'Select SCENE');
      return;
    }
    if (!isConnected) {
      host.showToast('warning', 'Systems not connected');
      return;
    }
    if (!isAuthenticated) {
      host.showToast('warning', 'Sign In Required', 'Please sign in to add tracks');
      return;
    }
    if (tracks.length >= identity.maxTracks) return;

    isAddingTrackRef.current = true;
    setIsAddingTrack(true);
    const before = document.activeElement;
    try {
      const edit = host.asOneUndoStep?.() ?? host; // the track and its stamp are one Undo step
      const handle = await edit.createTrack({
        name: nextFriendlyTrackName(friendlyTrackLabel(identity.trackNamePrefix), tracks.map((t) => t.handle.name)),
        ...adapter.createTrackOptions(),
      });
      // A load that ran meanwhile may have read it already.
      setTracks((prev) => (prev.some((t) => t.handle.dbId === handle.dbId) ? prev : [...prev, newTrackState(handle)]));
      // Family stamping hook (e.g. arp: anchor-of-one voice-group) + reload so
      // stamped group metas resolve before the user interacts with the row.
      if (adapter.onTrackCreated) {
        try {
          await adapter.onTrackCreated(handle, { activeSceneId, trackDataKey, origin: 'add', host: edit });
        } catch (err: unknown) {
          console.warn(`[${logTag}] onTrackCreated failed (non-fatal):`, err);
        }
        await loadTracks(true); // its end tells the bus
      } else {
        // No reload follows, so tell the bus here: the new track joins the
        // scene bus now, and the first track of a fresh scene engages it.
        tracksChanged.emit();
      }
      onExpandSelf?.();
      // Auto-focus the prompt input of the newly created track after the
      // accordion animation. Not when the musician writes somewhere or has gone elsewhere since: the next key would
      // land in this field.
      setTimeout(() => {
        const now = document.activeElement;
        if (now && now !== document.body && (now !== before || now.matches('input, textarea, [contenteditable="true"]'))) return;
        const inputs = document.querySelectorAll<HTMLInputElement>(
          `[data-testid="${identity.familyKey}-section"] [data-testid="sdk-prompt-input"]`,
        );
        if (inputs.length > 0) {
          inputs[inputs.length - 1].focus();
        }
      }, 350);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Unknown error';
      host.showToast('error', 'Failed to create track', msg);
    } finally {
      isAddingTrackRef.current = false;
      setIsAddingTrack(false);
    }
  }, [host, adapter, identity, activeSceneId, isConnected, isAuthenticated, tracks.length, onExpandSelf, loadTracks, logTag, tracksChanged]);

  // --- Port track (cross-panel import) -----------------------------------
  // Pull a MIDI part out of a track owned by ANOTHER panel in THIS scene and
  // play it on a fresh family instrument. The core copies MIDI + role + the
  // source's FX chain (external inserts, best-effort) and hands the sound
  // step to `applyPortedTrackSound` along with the SOURCE selector — whether
  // the source's PATCH travels with the part is the family's call, not the
  // core's (see PortedTrackSource).
  const handlePortTrack = useCallback(
    async (sel: { sourceTrackDbId: string; trackName: string; role?: string }): Promise<void> => {
      if (!activeSceneId) {
        host.showToast('warning', 'Select SCENE');
        return;
      }
      if (!isConnected) {
        host.showToast('warning', 'Systems not connected');
        return;
      }
      if (tracks.length >= identity.maxTracks) {
        host.showToast('warning', 'Track limit reached');
        return;
      }
      if (!host.readImportableTrackMidi) return;
      // One action, one Undo: the track, its notes, its sound, its effects and its mark in a group.
      const ported = await inOneEdit(host, async (edit) => {
        let handle: PluginTrackHandle | null = null;
        try {
          handle = await edit.createTrack({
            name: nextFriendlyTrackName(friendlyTrackLabel(identity.trackNamePrefix), tracks.map((t) => t.handle.name)),
            ...adapter.createTrackOptions(),
          });
          if (sel.role) {
            try {
              await edit.setTrackRole(handle.id, sel.role);
            } catch {
              /* non-fatal: MIDI still ports */
            }
          }
          const midi = await edit.readImportableTrackMidi!(sel.sourceTrackDbId);
          const notes = midi.clips[0]?.notes ?? [];
          if (notes.length > 0) {
            const mc = await edit.getMusicalContext();
            await edit.writeMidiClip(handle.id, {
              startTime: 0,
              endTime: panelClipEndSeconds(mc),
              tempo: mc.bpm,
              notes,
            });
          }
          // Family sound step (adapter owns non-fatality). It gets the SOURCE
          // selector too, so a family whose instrument can host the source's
          // patch may inherit it rather than pick a fresh one.
          await adapter.applyPortedTrackSound(handle, sel.role, {
            trackDbId: sel.sourceTrackDbId,
            trackName: sel.trackName,
          }, edit);
          // The source's FX chain travels with the part too — external inserts
          // rebuilt with their states. Best-effort: a third-party plugin missing
          // from this machine warns instead of failing the port; hosts without
          // copyTrackFxFrom (pre-2.41) no-op.
          await copyTrackFxBestEffort(edit, handle.id, sel.sourceTrackDbId);
          // Same stamping hook as Add Track (loadTracks below resolves metas).
          if (adapter.onTrackCreated) {
            try {
              await adapter.onTrackCreated(handle, { activeSceneId, trackDataKey, origin: 'port', host: edit });
            } catch {
              /* non-fatal — the ported track lands as a plain row */
            }
          }
          host.showToast(
            'success',
            `Imported to ${identity.familyKey}`,
            notes.length ? `${sel.trackName} → ${identity.familyKey}` : `${sel.trackName} (no MIDI yet)`,
          );
          return true;
        } catch (err: unknown) {
          // Roll back the half-made track we created (we own it).
          if (handle) {
            try {
              await edit.deleteTrack(handle.id);
            } catch {
              /* best effort */
            }
          }
          host.showToast('error', 'Import failed', err instanceof Error ? err.message : String(err));
          return false;
        }
      });
      if (ported) await loadTracks(true);
    },
    [host, adapter, identity, activeSceneId, isConnected, tracks.length, loadTracks],
  );

  // --- Imported track (cross-scene faithful copy) -------------------------
  // The HOST did the copying (host.importTrack → import_track_from_scene):
  // MIDI, preset, FX and every `track:<sourceDbId>:*` scene-data key came
  // across, re-keyed to the new dbId but with the VALUES untouched. That last
  // part is why group families need the stamping hook here as much as on Add:
  // a copied group meta still names the SOURCE scene's anchor dbId, so the
  // newborn either joins a group that does not exist here or (as a non-anchor
  // voice) resolves to an incomplete one. Re-stamping in `onTrackCreated` is
  // what makes the copy a well-formed group of its own.
  const handleImportedTrack = useCallback(
    async (handle: PluginTrackHandle, edit: PluginHost = host): Promise<void> => {
      if (adapter.onTrackCreated && activeSceneId) {
        try {
          await adapter.onTrackCreated(handle, { activeSceneId, trackDataKey, origin: 'import', host: edit });
        } catch (err: unknown) {
          console.warn(`[${logTag}] onTrackCreated failed (non-fatal):`, err);
        }
      }
      await loadTracks(true);
    },
    [host, adapter, activeSceneId, loadTracks, logTag],
  );

  // NOTE: handleSoundImportPickFor lives BELOW makeServices — it broadcasts to
  // linked siblings via broadcastSoundFromTrack, whose deps include
  // makeServices (defining it here would read the binding before
  // initialization at render time).

  // --- Export tracks as MIDI bundle -------------------------------------
  const [isExportingMidi, setIsExportingMidi] = useState(false);
  const handleExportMidi = useCallback(async (): Promise<void> => {
    if (isExportingMidi) return;
    setIsExportingMidi(true);
    try {
      const result = await host.exportTracksAsMidiBundle({
        defaultName: identity.exportDefaultName ?? 'midi-tracks',
      });
      if (result.success) {
        // Both separators — the save-dialog path is native (backslashes on
        // Windows), unlike the posix-normalized library surfaces.
        const filename = result.filePath.split(/[\\/]/u).pop() || result.filePath;
        const skippedNote =
          result.skippedCount > 0
            ? ` (${result.skippedCount} empty track${result.skippedCount === 1 ? '' : 's'} skipped)`
            : '';
        host.showToast(
          'success',
          'MIDI exported',
          `${result.trackCount} track${result.trackCount === 1 ? '' : 's'} → ${filename}${skippedNote}`,
        );
      } else if (!('canceled' in result && result.canceled)) {
        const errMsg = 'error' in result ? result.error : 'Unknown error';
        host.showToast('error', 'Export failed', errMsg);
      }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      host.showToast('error', 'Export failed', msg);
    } finally {
      setIsExportingMidi(false);
    }
  }, [host, identity.exportDefaultName, isExportingMidi]);

  // --- Header content (Add / Import / designer toggle) --------------------
  const isBulkActive = !!(isComposing || placeholders.length > 0);
  const needsContract = !sceneContext?.hasContract;
  const xfFromId = sceneContext?.transitionFromSceneId ?? null;
  const xfToId = sceneContext?.transitionToSceneId ?? null;
  const canCrossfade =
    features.transitionDesigner &&
    sceneContext?.sceneType === 'transition' &&
    !!xfFromId &&
    !!xfToId &&
    !!host.listSceneFamilyTracks;
  // Leaving a transition scene drops back to the Tracks view.
  useEffect(() => {
    if (!canCrossfade) setDesignerView(false);
  }, [canCrossfade]);
  // Fetch the source-track total once per transition scene (stable denominator).
  useEffect(() => {
    if (!canCrossfade || !xfFromId || !xfToId || !host.listSceneFamilyTracks) {
      setTransitionSourceTotal(0);
      return;
    }
    let cancelled = false;
    void Promise.all([host.listSceneFamilyTracks(xfFromId), host.listSceneFamilyTracks(xfToId)])
      .then(([a, b]) => {
        if (!cancelled) setTransitionSourceTotal(a.length + b.length);
      })
      .catch(() => {
        if (!cancelled) setTransitionSourceTotal(0);
      });
    return () => {
      cancelled = true;
    };
  }, [canCrossfade, xfFromId, xfToId, host]);
  // Tracks already turned into transitions: 2 sources per pair, 1 per fade.
  const transitionDone = crossfadePairsMeta.length * 2 + fadesMeta.length;
  useEffect(() => {
    if (!onHeaderContent) return;
    const addDisabled =
      needsContract || !isConnected || !activeSceneId || tracks.length >= identity.maxTracks || isAddingTrack;

    onHeaderContent(
      <div className="flex gap-1 items-center">
        {tracks.length > 0 && (
          <span
            data-testid={`${identity.familyKey}-track-count-badge`}
            title={`${tracks.length} ${identity.familyLabel.toLowerCase()} ${tracks.length === 1 ? 'track' : 'tracks'}`}
            className="px-1.5 py-0.5 text-[10px] font-semibold leading-none rounded-full bg-sas-accent/20 text-sas-accent border border-sas-accent/40"
          >
            {tracks.length}
          </span>
        )}
        {features.importTracks && (!canCrossfade || !designerView) && host.listImportableTracks && (
          <button
            data-testid={`import-from-scene-${identity.familyKey}-button`}
            onClick={(e: React.MouseEvent) => {
              e.stopPropagation();
              onExpandSelf?.();
              setImportOpen(true);
            }}
            disabled={!activeSceneId || needsContract}
            className={`px-2 py-0.5 text-[10px] font-medium rounded-sm border transition-colors ${
              !activeSceneId || needsContract
                ? 'bg-sas-panel border-sas-border text-sas-muted/50 cursor-not-allowed'
                : 'bg-sas-panel-alt border-sas-border text-sas-muted hover:border-sas-accent hover:text-sas-accent'
            }`}
          >
            {identity.importTrackLabel ?? 'Import Track'}
          </button>
        )}
        {(!canCrossfade || !designerView) && (
          <button
            data-testid={`add-${identity.familyKey}-track-button`}
            onClick={(e: React.MouseEvent) => {
              e.stopPropagation();
              if (needsContract) {
                onOpenContract?.();
                return;
              }
              handleAddTrack();
            }}
            className={`px-2 py-0.5 text-[10px] font-medium rounded-sm border transition-colors ${
              addDisabled
                ? 'bg-sas-panel border-sas-border text-sas-muted/50 cursor-not-allowed'
                : 'bg-sas-accent/10 border-sas-accent/30 text-sas-accent hover:bg-sas-accent/20'
            }`}
          >
            {identity.addTrackLabel ?? 'Add Track'}
          </button>
        )}
        {canCrossfade && (
          <button
            data-testid={`${identity.familyKey}-view-toggle`}
            onClick={(e: React.MouseEvent) => {
              e.stopPropagation();
              if (!designerView) {
                if (needsContract) {
                  onOpenContract?.();
                  return;
                }
                onExpandSelf?.();
              }
              setDesignerView((v) => !v);
            }}
            disabled={!designerView && needsContract}
            title={designerView ? 'Back to the track list' : 'Open the transition designer'}
            className="relative overflow-hidden px-2 py-0.5 text-[10px] font-medium rounded-sm border border-sas-accent/40 text-sas-accent transition-colors hover:border-sas-accent disabled:opacity-50"
          >
            {transitionSourceTotal > 0 && (
              <span
                className="absolute inset-y-0 left-0 bg-sas-accent/25"
                style={{ width: `${Math.min(100, (transitionDone / transitionSourceTotal) * 100)}%` }}
                aria-hidden
              />
            )}
            <span className="relative">
              ⇄ {designerView ? 'Transition' : 'Tracks'}
              {transitionSourceTotal > 0 ? ` ${transitionDone}/${transitionSourceTotal}` : ''}
            </span>
          </button>
        )}
      </div>,
    );
    return () => {
      onHeaderContent(null);
    };
  }, [
    onHeaderContent,
    needsContract,
    isConnected,
    activeSceneId,
    tracks.length,
    isAddingTrack,
    handleAddTrack,
    onOpenContract,
    host,
    canCrossfade,
    designerView,
    transitionDone,
    transitionSourceTotal,
    onExpandSelf,
    identity,
    features.importTracks,
  ]);

  // --- Push loading state to accordion header ---------------------------
  useEffect(() => {
    if (!onLoading) return;
    const anyGenerating = tracks.some((t: GeneratorTrackState) => t.isGenerating);
    onLoading(isLoadingTracks || anyGenerating || isBulkActive);
    return () => {
      onLoading(false);
    };
  }, [onLoading, isLoadingTracks, tracks, isBulkActive]);

  // --- Delete track -----------------------------------------------------
  const handleDeleteTrack = useCallback(
    async (trackId: string): Promise<void> => {
      const edit = host.asOneUndoStep?.() ?? host; // one deletion is one Undo step
      generationStops.stop(trackId);
      try {
        await edit.deleteTrack(trackId);
        // Clean up prompt from scene data (stable DB UUID key)
        const dbId = engineToDbIdRef.current.get(trackId) ?? trackId;
        promptDrafts.forget(dbId);
        if (activeSceneId) {
          await edit.deleteSceneData(activeSceneId, trackDataKey(dbId, 'prompt'));
        }
        setTracks((prev) => prev.filter((t) => t.handle.id !== trackId));
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : 'Unknown error';
        host.showToast('error', 'Failed to delete track', msg);
      }
    },
    [host, activeSceneId, promptDrafts, generationStops],
  );

  // --- Update prompt (debounced save) -----------------------------------
  const handlePromptChange = useCallback(
    (trackId: string, prompt: string): void => {
      setTracks((prev) => prev.map((t) => (t.handle.id === trackId ? { ...t, prompt } : t)));

      if (activeSceneId) promptDrafts.type(activeSceneId, engineToDbIdRef.current.get(trackId) ?? trackId, prompt);
    },
    [activeSceneId, promptDrafts],
  );

  // --- Generic group resolution ------------------------------------------
  const resolvedGenericGroups = useMemo(() => {
    const out: Record<string, ResolvedGroupsResult<unknown, GeneratorTrackState>> = {};
    for (const ext of adapter.groupExtensions ?? []) {
      out[ext.metaKey] = resolveTrackGroups(
        genericGroupMetas[ext.metaKey] ?? [],
        tracks,
        (t) => t.handle.dbId,
        {
          isComplete: ext.isComplete as
            | ((g: ResolvedTrackGroup<unknown, GeneratorTrackState>, p: TrackGroupMeta<unknown>) => boolean)
            | undefined,
        },
      );
    }
    return out;
  }, [adapter, genericGroupMetas, tracks]);
  const genericGroupMemberDbIds = useMemo(() => {
    const s = new Set<string>();
    for (const r of Object.values(resolvedGenericGroups)) {
      for (const dbId of r.memberDbIds) s.add(dbId);
    }
    return s;
  }, [resolvedGenericGroups]);

  // --- Alt-track groups (round-robin alternatives) -------------------------
  // Membership rides the track handles (host columns), not scene-data, so
  // there is nothing to parse asynchronously — the metas are derived from the
  // same `tracks` array every render and flow through the shared resolver.
  const altTracksEnabled =
    adapter.features.altTracks === true && typeof host.groupTrackAlternatives === 'function';

  const resolvedAltGroupsResult = useMemo(() => {
    if (!altTracksEnabled) {
      return { resolved: [], memberDbIds: new Set<string>(), staleMemberDbIds: [] };
    }
    return resolveTrackGroups<AltTrackMeta, GeneratorTrackState>(
      altGroupsFromTracks(tracks),
      tracks,
      (t) => t.handle.dbId,
    );
  }, [altTracksEnabled, tracks]);
  const resolvedAltGroups = resolvedAltGroupsResult.resolved;
  const altGroupMemberDbIds = resolvedAltGroupsResult.memberDbIds;

  const [altGroupPins, setAltGroupPins] = useState<Record<string, boolean>>({});
  // Pins are transient host state (reset on relaunch) — re-read whenever the
  // resolved groups change so a scene switch or regroup can't show a stale 📌.
  const altGroupKey = resolvedAltGroups.map((g) => g.groupId).join('|');
  useEffect(() => {
    if (!altTracksEnabled || !activeSceneId || typeof host.getAltGroupPinStates !== 'function') {
      setAltGroupPins({});
      return undefined;
    }
    let cancelled = false;
    void host
      .getAltGroupPinStates()
      .then((pins) => {
        if (!cancelled) setAltGroupPins(pins ?? {});
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [host, activeSceneId, altTracksEnabled, altGroupKey]);

  const groupAlternatives = useCallback(
    async (trackIds: readonly string[]): Promise<void> => {
      if (typeof host.groupTrackAlternatives !== 'function') return;
      try {
        await host.groupTrackAlternatives(trackIds);
      } catch (err) {
        host.showToast('error', 'Could not group the tracks', err instanceof Error ? err.message : String(err));
        return;
      }
      await loadTracks();
    },
    [host, loadTracks],
  );

  const removeAlternative = useCallback(
    async (trackId: string): Promise<void> => {
      if (typeof host.removeTrackAlternative !== 'function') return;
      try {
        await host.removeTrackAlternative(trackId);
      } catch (err) {
        host.showToast('error', 'The track was not taken out of the group', err instanceof Error ? err.message : String(err));
        return;
      }
      await loadTracks();
    },
    [host, loadTracks],
  );

  const setAltGroupPinned = useCallback(
    async (groupId: string, pinned: boolean): Promise<void> => {
      if (typeof host.setAltGroupPinned !== 'function') return;
      // Optimistic: the pin is in-memory host state with no other observer,
      // so echoing it immediately keeps the toggle responsive.
      setAltGroupPins((prev) => ({ ...prev, [groupId]: pinned }));
      try {
        await host.setAltGroupPinned(groupId, pinned);
      } catch (err) {
        setAltGroupPins((prev) => ({ ...prev, [groupId]: !pinned }));
        host.showToast('error', pinned ? 'The alternative was not held' : 'The alternatives do not take turns again', err instanceof Error ? err.message : String(err));
      }
    },
    [host],
  );

  // --- Services factory ---------------------------------------------------
  const engineToDbId = useCallback(
    (trackId: string): string => engineToDbIdRef.current.get(trackId) ?? trackId,
    [],
  );
  const updateTrack = useCallback(
    (
      trackId: string,
      patch: Partial<GeneratorTrackState> | ((t: GeneratorTrackState) => GeneratorTrackState),
    ): void => {
      setTracks((prev) =>
        prev.map((t) =>
          t.handle.id === trackId ? (typeof patch === 'function' ? patch(t) : { ...t, ...patch }) : t,
        ),
      );
    },
    [],
  );
  const markEditLoaded = useCallback((trackId: string): void => {
    editLoadStartedRef.current.add(trackId);
  }, []);
  const tracksRef = useRef(tracks);
  useEffect(() => {
    tracksRef.current = tracks;
  }, [tracks]);
  const resolvedGenericGroupsRef = useRef(resolvedGenericGroups);
  useEffect(() => {
    resolvedGenericGroupsRef.current = resolvedGenericGroups;
  }, [resolvedGenericGroups]);
  const makeServices = useCallback((onHost: GenerationServices['host'] = host): GenerationServices => {
    // Voices made one after another come before the next load: each name counts at once.
    const named: string[] = [];
    return {
      host: onHost,
      activeSceneId,
      tracks: tracksRef.current,
      updateTrack,
      setTracks,
      reloadTracks: loadTracks,
      soundHistory,
      engineToDbId,
      trackDataKey,
      markEditLoaded,
      createFamilyTrack: () => {
        const name = nextFriendlyTrackName(friendlyTrackLabel(identity.trackNamePrefix), [...tracksRef.current.map((t) => t.handle.name), ...named]);
        named.push(name);
        return onHost.createTrack({ name, ...adapter.createTrackOptions() });
      },
      resolvedGroups: <M,>(metaKey: string) =>
        (resolvedGenericGroupsRef.current[metaKey]?.resolved ?? []) as ResolvedTrackGroup<
          M,
          GeneratorTrackState
        >[],
      sound: adapter.sound,
    };
  }, [host, activeSceneId, updateTrack, loadTracks, soundHistory, engineToDbId, markEditLoaded, identity, adapter]);

  // --- Linked-sound broadcast (@since SDK 2.48.0) --------------------------
  // After a successful preset-level change (shuffle / restore / import) on a
  // track whose family declares broadcastTargets, apply the SAME descriptor
  // to every linked sibling: lazy-seed its history, apply, persist durable
  // identity, record. Serial; per-target try/catch (a frozen sibling with
  // missing plugins REFUSES via the host's freeze gate — warn + continue).
  const broadcastSoundFromTrack = useCallback(
    async (
      sourceTrackId: string,
      descriptor: unknown,
      label: string,
      applySound = adapter.sound.applySound,
    ): Promise<void> => {
      const targetsOf = adapter.sound.broadcastTargets;
      if (!targetsOf) return;
      const source = tracksRef.current.find((t) => t.handle.id === sourceTrackId);
      if (!source) return;
      let targets: Array<{ engineId: string; dbId: string; label?: string }> | null;
      try {
        targets = await targetsOf(source, makeServices());
      } catch (err: unknown) {
        console.warn(`[${logTag}] broadcastTargets failed:`, err);
        return;
      }
      // Preset blobs only make sense on the SAME instrument the source has
      // (Surge ValueTree ↛ Kontakt; raw VST3 state ↛ a different plugin).
      // Siblings on a different instrument are skipped here — the instrument
      // broadcast below is what converges them.
      const sourceInstrument = source.instrumentPluginId ?? null;
      const others = (targets ?? []).filter((t) => {
        if (t.engineId === sourceTrackId) return false;
        const live = tracksRef.current.find((x) => x.handle.id === t.engineId);
        return (live?.instrumentPluginId ?? null) === sourceInstrument;
      });
      if (others.length === 0) return;
      // The SOURCE's durable identity too: restore/import apply live-only, so
      // the group's shared identity (getTrackSound) would read stale without
      // this. Idempotent after a shuffle (the host already persisted).
      try {
        await adapter.sound.persistDescriptor?.(sourceTrackId, descriptor, label);
      } catch {
        /* non-fatal */
      }
      // The runner owns progress (drives the shell's blocking overlay) and the
      // completion toast (all parts / some parts only). Serial by design.
      const { appliedIds } = await runLinkedBroadcast({
        kind: 'sound',
        label,
        targets: others,
        onProgress: setGroupBroadcast,
        showToast: (type, title, message) => host.showToast(type, title, message),
        onTargetError: (target, err) =>
          console.warn(`[${logTag}] Linked sound apply failed for ${target.engineId}:`, err),
        applyToTarget: async (target) => {
          if (soundHistory.list(target.engineId).entries.length === 0) {
            try {
              const cap = await adapter.sound.captureSoundDescriptor(target.engineId);
              if (cap) {
                soundHistory.record(target.engineId, cap.descriptor, adapter.sound.previousSoundLabel);
              }
            } catch {
              /* history just won't include the pre-change sound */
            }
          }
          await applySound(target.engineId, descriptor);
          try {
            await adapter.sound.persistDescriptor?.(target.engineId, descriptor, label);
          } catch {
            /* non-fatal */
          }
          soundHistory.record(target.engineId, descriptor, label);
        },
        // SDK 3.22.0: the engine's verdict per part ("→ All" of a Kontakt patch
        // could land on some parts and silently miss others). A part that
        // ignored it gets the state ONCE more — just the write, not history.
        verifyTarget: adapter.sound.awaitSoundApplied
          ? (target) =>
              adapter.sound.awaitSoundApplied!(target.engineId, { timeoutMs: LINKED_APPLY_VERDICT_TIMEOUT_MS })
          : undefined,
        reapplyTarget: (target) => applySound(target.engineId, descriptor),
      });
      // Shuffle-cycle coherence: these siblings now HAVE this sound — exclude
      // it from their own future shuffles this session.
      if (appliedIds.size > 0) {
        setTracks((prev) =>
          prev.map((t) =>
            appliedIds.has(t.handle.id)
              ? { ...t, shuffleHistory: new Set([...t.shuffleHistory, label]) }
              : t,
          ),
        );
      }
    },
    [adapter, makeServices, soundHistory, host, logTag],
  );

  // Instrument twin of the sound broadcast (@since SDK 2.48.0): a Synth-tab
  // instrument swap on a linked track loads the SAME plugin on every sibling
  // ("set the sound once" covers the instrument itself, not just Surge
  // patches). Siblings get the plugin's default state — later tweaks inside
  // the plugin's own editor have no change event and stay per-part. Only the
  // SOURCE row enters the editor stage.
  const broadcastInstrumentFromTrack = useCallback(
    async (sourceTrackId: string, pluginId: string): Promise<void> => {
      const targetsOf = adapter.sound.broadcastTargets;
      if (!targetsOf) return;
      const source = tracksRef.current.find((t) => t.handle.id === sourceTrackId);
      if (!source) return;
      let targets: Array<{ engineId: string; dbId: string; label?: string }> | null;
      try {
        targets = await targetsOf(source, makeServices());
      } catch (err: unknown) {
        console.warn(`[${logTag}] broadcastTargets failed:`, err);
        return;
      }
      const others = (targets ?? []).filter((t) => t.engineId !== sourceTrackId);
      if (others.length === 0) return;
      // Same runner as the sound broadcast: overlay progress + completion
      // toast. Instrument loads are the slowest applies of all (VST3
      // instantiation per sibling).
      await runLinkedBroadcast({
        kind: 'instrument',
        label: pluginId,
        targets: others,
        onProgress: setGroupBroadcast,
        showToast: (type, title, message) => host.showToast(type, title, message),
        onTargetError: (target, err) =>
          console.warn(`[${logTag}] Linked instrument apply failed for ${target.engineId}:`, err),
        applyToTarget: async (target) => {
          await host.setTrackInstrument(target.engineId, pluginId);
          const descriptor = await host.getTrackInstrument(target.engineId);
          setTracks((prev) =>
            prev.map((t) =>
              t.handle.id === target.engineId
                ? {
                    ...t,
                    instrumentPluginId: descriptor?.pluginId ?? null,
                    instrumentName: descriptor?.name ?? null,
                    instrumentMissing: descriptor?.missing ?? false,
                  }
                : t,
            ),
          );
        },
      });
    },
    [adapter, makeServices, host, logTag],
  );

  // One-shot "apply THIS part's current sound to all parts" (@since SDK
  // 2.48.0): the escape hatch for sound changes the host cannot observe —
  // a patch loaded inside a third-party plugin's own editor (Kontakt, Serum)
  // fires no change event, so the automatic linked broadcast never runs.
  // Captures the row's LIVE state (raw for custom instruments) and pushes it
  // through the normal broadcast (same-instrument siblings only).
  const handleSyncSoundToGroup = useCallback(
    async (trackId: string): Promise<void> => {
      const track = tracksRef.current.find((t) => t.handle.id === trackId);
      if (!track) return;
      let cap: { descriptor: unknown } | null = null;
      try {
        cap = await adapter.sound.captureSoundDescriptor(trackId);
      } catch {
        cap = null;
      }
      if (!cap) {
        host.showToast('warning', 'Nothing to sync', 'This track has no sound to copy yet.');
        return;
      }
      const hist = soundHistory.list(trackId);
      const label =
        (hist.cursor >= 0 ? hist.entries[hist.cursor]?.label : undefined) ??
        track.instrumentName ??
        'Current sound';
      await broadcastSoundFromTrack(trackId, cap.descriptor, label);
    },
    [adapter, soundHistory, host, broadcastSoundFromTrack],
  );

  // Restore wrapper (the shell's onRestoreSound): restoreTo + linked broadcast.
  // The entry is read BEFORE the cursor moves so the broadcast has its
  // descriptor + label. A retry of the current sound only reapplies it locally.
  const handleRestoreSound = useCallback(
    async (trackId: string, index: number): Promise<void> => {
      const history = soundHistory.list(trackId);
      const entry = history.entries[index];
      const retryCurrent = !!adapter.sound.restoreHistorySound && history.cursor === index;
      let applied: boolean;
      try {
        applied = await soundHistory.restoreTo(trackId, index, retryCurrent);
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        host.showToast('error', 'Preset restore failed', message);
        return;
      }
      if (applied && !retryCurrent && entry) {
        await broadcastSoundFromTrack(trackId, entry.descriptor, entry.label, restoreHistorySound);
      }
    },
    [adapter.sound, soundHistory, broadcastSoundFromTrack, host, restoreHistorySound],
  );

  const applySavedSound = useCallback(
    async (trackId: string, descriptor: unknown, label: string): Promise<void> => {
      await restoreHistorySound(trackId, descriptor);
      soundHistory.record(trackId, descriptor, label);
      await broadcastSoundFromTrack(trackId, descriptor, label, restoreHistorySound);
    },
    [soundHistory, broadcastSoundFromTrack, restoreHistorySound],
  );

  // --- Sound import (drawer Import tab) -----------------------------------
  // The destination arrives as an argument: the tab's inline browser lives on
  // the row that owns it, so there is no "which track did they click?" state
  // to carry (the modal it replaced needed one).
  const handleSoundImportPickFor = useCallback(
    async (
      target: GeneratorTrackState,
      sel: { sourceTrackDbId: string; trackName: string; sceneName: string },
    ): Promise<void> => {
      if (!host.getTrackSound) return;
      const noun = adapter.sound.importNoun;
      const nounTitle = noun.charAt(0).toUpperCase() + noun.slice(1);
      try {
        const snap = await host.getTrackSound(sel.sourceTrackDbId);
        if (!snap || snap.kind !== adapter.sound.acceptedSnapshotKind) {
          host.showToast(
            'error',
            `No ${noun} to import`,
            `${sel.trackName} has no ${identity.familyKey} ${noun}.`,
          );
          return;
        }
        const descriptor = adapter.sound.descriptorFromSnapshot(snap);
        await adapter.sound.applySound(target.handle.id, descriptor);
        soundHistory.record(target.handle.id, descriptor, snap.label);
        host.showToast('success', `${nounTitle} imported`, `${snap.label} → ${target.handle.name}`);
        // Linked groups: land the imported sound on every sibling too.
        await broadcastSoundFromTrack(target.handle.id, descriptor, snap.label);
      } catch (err: unknown) {
        host.showToast('error', 'Import failed', err instanceof Error ? err.message : String(err));
      }
    },
    [host, adapter, identity.familyKey, soundHistory, broadcastSoundFromTrack],
  );

  // --- Generate (core wrapper; adapter strategy owns the body) ------------
  const handleGenerate = useCallback(
    async (trackId: string): Promise<void> => {
      const track = tracks.find((t) => t.handle.id === trackId);
      if (!track) return;
      // Promptless families (timbre-graph) derive generation from track
      // state — no prompt to require, and no LLM call to gate behind auth.
      const blocked = generationBlockedBy(
        adapter.features, track.prompt, isAuthenticated,
      );
      if (blocked === 'prompt') return;
      if (blocked === 'auth') {
        host.showToast('warning', 'Sign In Required', 'Please sign in to generate MIDI');
        return;
      }
      if (creationWaits(host)) {
        host.showToast('info', CREATION_WAITS);
        return;
      }

      setTracks((prev) =>
        prev.map((t) =>
          t.handle.id === trackId
            ? { ...t, isGenerating: true, error: null, generationProgress: 0, generationStep: null }
            : t,
        ),
      );

      const run = generationStops.begin(trackId);
      try {
        // runGenerationTurn emits the started step, forwards every strategy
        // report into this track's generationStep, and null-clears in its
        // finally — a throwing strategy cannot leave a stale label.
        await runGenerationTurn({
          onStep: (step) =>
            setTracks((prev) =>
              prev.map((t) => (t.handle.id === trackId ? { ...t, generationStep: step } : t)),
            ),
          run: (reportStep) => adapter.generation.generate(track, { ...makeServices(run.host), reportStep }),
        });
        if (host.tellsMutedPart && (await run.host.getTrackInfo(trackId).catch(() => null))?.muted) {
          host.showToast('success', 'Made. Tap M to hear it.');
        }
      } catch (error: unknown) {
        if (run.wasStopped(error)) return; // the row clears below; the track keeps what it had
        const msg = error instanceof Error ? error.message : 'Generation failed';
        setTracks((prev) =>
          prev.map((t) =>
            t.handle.id === trackId ? { ...t, isGenerating: false, error: msg, generationProgress: 0 } : t,
          ),
        );
        host.showToast('error', 'Generation failed', msg);
      } finally {
        run.end();
        // Safety net alongside the strategies' own success patches (which
        // carry hasMidi/editNotes/etc.) — double-clearing is idempotent, and
        // no path can leave a stuck "generating" row.
        setTracks((prev) =>
          prev.map((t) =>
            t.handle.id === trackId ? { ...t, isGenerating: false, generationStep: null } : t,
          ),
        );
      }
    },
    [host, adapter, tracks, isAuthenticated, makeServices, generationStops],
  );

  // --- Mute/Solo/Volume/Pan -----------------------------------------------
  const handleMuteToggle = useCallback(
    (trackId: string): void => {
      const track = tracks.find((t) => t.handle.id === trackId);
      if (!track) return;
      const newMuted = !track.runtimeState.muted;
      // Optimistic update
      setTracks((prev) =>
        prev.map((t) =>
          t.handle.id === trackId ? { ...t, runtimeState: { ...t.runtimeState, muted: newMuted } } : t,
        ),
      );
      saveMix(trackId, () => host.setTrackMute(trackId, newMuted)).catch(() => {
        setTracks((prev) =>
          prev.map((t) =>
            t.handle.id === trackId ? { ...t, runtimeState: { ...t.runtimeState, muted: !newMuted } } : t,
          ),
        );
      });
    },
    [host, tracks, saveMix],
  );

  const handleSoloToggle = useCallback(
    (trackId: string): void => {
      const track = tracks.find((t) => t.handle.id === trackId);
      if (!track) return;
      const newSolo = !track.runtimeState.solo;
      setTracks((prev) =>
        prev.map((t) =>
          t.handle.id === trackId ? { ...t, runtimeState: { ...t.runtimeState, solo: newSolo } } : t,
        ),
      );
      saveMix(trackId, () => host.setTrackSolo(trackId, newSolo)).catch(() => {
        setTracks((prev) =>
          prev.map((t) =>
            t.handle.id === trackId ? { ...t, runtimeState: { ...t.runtimeState, solo: !newSolo } } : t,
          ),
        );
      });
    },
    [host, tracks, saveMix],
  );

  const handleVolumeChange = useCallback(
    (trackId: string, volume: number): void => {
      setTracks((prev) =>
        prev.map((t) => (t.handle.id === trackId ? { ...t, runtimeState: { ...t.runtimeState, volume } } : t)),
      );
      saveMix(trackId, () => host.setTrackVolume(trackId, volume)).catch(() => {});
    },
    [host, saveMix],
  );

  const handlePanChange = useCallback(
    (trackId: string, pan: number): void => {
      setTracks((prev) =>
        prev.map((t) => (t.handle.id === trackId ? { ...t, runtimeState: { ...t.runtimeState, pan } } : t)),
      );
      saveMix(trackId, () => host.setTrackPan(trackId, pan)).catch(() => {});
    },
    [host, saveMix],
  );

  // --- Shuffle sound (keep MIDI, new sound) -------------------------------
  // Cycle pattern: exclude everything already tried; on exhaustion (adapter
  // classifies the error) wipe the deck and retry once with no exclusions.
  const runShuffleFlow = useCallback(
    async (trackId: string, mode: 'random' | 'similar'): Promise<void> => {
      const track = tracks.find((t) => t.handle.id === trackId);
      if (!track) return;
      const shuffleFn =
        mode === 'similar' && adapter.shuffle.shuffleSimilar
          ? adapter.shuffle.shuffleSimilar.bind(adapter.shuffle)
          : adapter.shuffle.shuffle.bind(adapter.shuffle);
      // Lazy-seed: capture the pre-shuffle sound on the first shuffle so undo
      // can return to it.
      if (soundHistory.list(trackId).entries.length === 0) {
        try {
          const cap = await adapter.sound.captureSoundDescriptor(trackId);
          if (cap) soundHistory.record(trackId, cap.descriptor, adapter.sound.previousSoundLabel);
        } catch {
          // Non-fatal — history just won't include this sound.
        }
      }
      try {
        let result: { appliedName: string };
        let nextHistory: Set<string>;
        try {
          result = await shuffleFn(track, Array.from(track.shuffleHistory));
          nextHistory = new Set(track.shuffleHistory);
        } catch (firstErr: unknown) {
          if (adapter.shuffle.isExhaustedError(firstErr)) {
            nextHistory = new Set<string>();
            result = await shuffleFn(track, []);
          } else {
            throw firstErr;
          }
        }
        nextHistory.add(result.appliedName);
        setTracks((prev) =>
          prev.map((t) => (t.handle.id === trackId ? { ...t, shuffleHistory: nextHistory } : t)),
        );
        try {
          const cap = await adapter.sound.captureSoundDescriptor(trackId);
          if (cap) {
            soundHistory.record(trackId, cap.descriptor, result.appliedName);
            await broadcastSoundFromTrack(trackId, cap.descriptor, result.appliedName);
          }
        } catch {
          // Non-fatal.
        }
        console.log(`[${logTag}] Sound shuffled (${mode}): ${result.appliedName} (history ${nextHistory.size})`);
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : 'Shuffle failed';
        host.showToast('error', 'Shuffle failed', msg);
      }
    },
    [host, adapter, tracks, soundHistory, logTag, broadcastSoundFromTrack],
  );

  const handleShuffle = useCallback(
    async (trackId: string): Promise<void> => runShuffleFlow(trackId, 'random'),
    [runShuffleFlow],
  );

  const handleShuffleSimilar = useCallback(
    async (trackId: string): Promise<void> => runShuffleFlow(trackId, 'similar'),
    [runShuffleFlow],
  );

  // --- Duplicate track (copy MIDI, new sound) -----------------------------
  const handleCopy = useCallback(
    async (trackId: string): Promise<void> => {
      try {
        const newHandle = await host.duplicateTrack(trackId);
        // Reload tracks to pick up the new one with full state
        await loadTracks();
        host.showToast('success', 'Track duplicated', newHandle.name);
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : 'Copy failed';
        host.showToast('error', 'Copy failed', msg);
      }
    },
    [host, loadTracks],
  );

  const toggleFxDrawer = useCallback((trackId: string): void => {
    setTracks((prev) =>
      prev.map((t) => {
        if (t.handle.id !== trackId) return t;
        const onFx = t.drawerOpen && t.drawerTab === 'fx';
        return { ...t, drawerOpen: !onFx, drawerTab: 'fx', editorStage: false };
      }),
    );
  }, []);

  // --- Piano-roll edit: load + save ---------------------------------------
  const loadEditNotes = useCallback(
    async (trackId: string): Promise<void> => {
      const clock = editClockRef.current;
      // The buffer holds an edit the document does not have yet: the document is behind it, not ahead.
      if (clock.ahead(trackId)) return;
      const began = clock.at(trackId);
      try {
        const mc = await host.getMusicalContext();
        let notes: PluginMidiNote[] = [];
        if (typeof host.readMidiNotes === 'function') {
          const result = await host.readMidiNotes(trackId);
          notes = result.clips[0]?.notes ?? [];
        }
        // The musician edited while this read was on its way: their notes are the newer ones.
        if (clock.at(trackId) !== began) return;
        const beatsPerBar = panelQuarterNotesPerBar(mc);
        setTracks((prev) =>
          prev.map((t) => {
            if (t.handle.id !== trackId) return t;
            // An unchanged read leaves the row as it is (no new array under an open editor).
            if (t.editBars === mc.bars && t.editBpm === mc.bpm && t.editBeatsPerBar === beatsPerBar && sameEditBuffer(t.editNotes, notes)) return t;
            return { ...t, editNotes: notes, editBars: mc.bars, editBpm: mc.bpm, editBeatsPerBar: beatsPerBar };
          }),
        );
      } catch (err: unknown) {
        // A track that is gone has no buffer to keep.
        if (!tracksRef.current.some((t) => t.handle.id === trackId)) {
          editLoadStartedRef.current.delete(trackId);
          return;
        }
        console.warn(`[${logTag}] Failed to load MIDI for editing:`, err);
      }
    },
    [host, logTag],
  );

  // A reload of the tracks is a data refresh: an agent's tool, an undo, another window. The notes of every track
  // whose piano roll was loaded are read again, so the editor never shows, and the musician never saves over the
  // track, notes that are no longer the track's (edit-buffer.ts has the rule and its one exception).
  useEffect(
    () =>
      tracksChanged.subscribe(() => {
        for (const trackId of editBuffersToRefresh(editLoadStartedRef.current, editClockRef.current)) {
          void loadEditNotes(trackId);
        }
      }),
    [tracksChanged, loadEditNotes],
  );

  // SAVE: optimistic local update, then debounced (300 ms) persist. Empty
  // note arrays go through clearMidi. Stable ([host]) to avoid re-subscribing
  // the editor / triggering load loops.
  const handleNotesChange = useCallback(
    (trackId: string, notes: PluginMidiNote[]): void => {
      editLoadStartedRef.current.add(trackId);
      setTracks((prev) => prev.map((t) => (t.handle.id === trackId ? { ...t, editNotes: notes } : t)));
      const edit = editClockRef.current.edited(trackId);
      const key = `edit:${trackId}`;
      const previous = unsavedNotes.current[key];
      // Asked for now, so that a save at the last moment, when the page is left, has nothing more to wait for.
      const context = host.getMusicalContext();
      context.catch(() => {}); // told by the save
      const clipOf = (mc: Awaited<typeof context>) => ({ startTime: 0, endTime: panelClipEndSeconds(mc), tempo: mc.bpm, notes });
      let forget: (() => void) | undefined;
      let over = false;
      const note = (method: string, ...args: unknown[]): void => { if (!over) forget = host.noteEdit?.(method, [trackId, ...args]); };
      if (notes.length === 0) note('clearMidi');
      else context.then((mc) => note('writeMidiClip', clipOf(mc)), () => {});
      const save = (): Promise<void> => {
        delete unsavedNotes.current[key];
        return (async (): Promise<void> => {
          try {
            if (notes.length === 0) {
              await host.clearMidi(trackId);
            } else {
              await host.writeMidiClip(trackId, clipOf(await context));
            }
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            host.showToast('error', 'Failed to save edit', msg);
          } finally {
            // Stored or refused, the buffer is no longer ahead of the document (unless a newer edit began).
            editClockRef.current.saved(trackId, edit);
          }
        })();
      };
      // A press inside the grid goes on drawing.
      unsavedNotes.current[key] = storeSoon(save, 300, '[data-testid="sdk-pr-grid"]', () => { over = true; forget?.(); });
      previous?.drop();
    },
    [host],
  );

  const unmounted = useRef(false);
  useEffect(() => {
    unmounted.current = false;
    return () => {
      unmounted.current = true;
    };
  }, []);
  const loadInstruments = useCallback((): void => {
    setInstrumentsLoading(true);
    whenScanned(() => host.getAvailableInstruments(), () => unmounted.current)
      .then(setAvailableInstruments)
      .catch(() => {})
      .finally(() => {
        setInstrumentsLoading(false);
      });
  }, [host]);

  // Tab-strip clicks: switch the active tab, keeping the drawer open.
  const handleTabChange = useCallback(
    (trackId: string, tab: DrawerTab): void => {
      setTracks((prev) => prev.map((t) => (t.handle.id === trackId ? { ...t, drawerOpen: true, drawerTab: tab } : t)));
      if (tab === 'pick' && availableInstruments.length === 0 && !instrumentsLoading) {
        // Lazy-load available instruments the first time the Pick tab opens.
        loadInstruments();
      } else if (tab === 'edit' && !editLoadStartedRef.current.has(trackId)) {
        // Lazy-load the track's MIDI the first time the Edit tab opens.
        editLoadStartedRef.current.add(trackId);
        void loadEditNotes(trackId);
      }
    },
    [loadInstruments, availableInstruments.length, instrumentsLoading, loadEditNotes],
  );

  // --- Agent auto-reveal (SDK 3.20.0) -------------------------------------
  // The host opens the panel and scrolls to / highlights the row itself; the
  // panel applies only state it owns: the drawer tab. Requests for tracks
  // this panel doesn't own are ignored. `handleTabChange` also runs the
  // tab's lazy loads (instruments for Pick, MIDI for Edit), exactly as a
  // click would.
  const revealTracksRef = useRef(tracks);
  revealTracksRef.current = tracks;
  useEffect(() => {
    if (typeof host.onRevealRequest !== 'function') return;
    const unsub = host.onRevealRequest((request) => {
      if (!request.drawerTab) return;
      const trackId = findRevealTrackId(revealTracksRef.current, request);
      if (trackId) handleTabChange(trackId, request.drawerTab);
    });
    return () => unsub?.();
  }, [host, handleTabChange]);

  // --- Progress persistence callback --------------------------------------
  const handleProgressChange = useCallback((trackId: string, pct: number): void => {
    setTracks((prev) => prev.map((t) => (t.handle.id === trackId ? { ...t, generationProgress: pct } : t)));
  }, []);

  // --- Instrument selection callbacks --------------------------------------
  const handleToggleDrawer = useCallback((trackId: string): void => {
    setTracks((prev) =>
      prev.map((t: GeneratorTrackState) => {
        if (t.handle.id !== trackId) return t;
        const onSound = t.drawerOpen && t.drawerTab !== 'fx';
        return { ...t, drawerOpen: !onSound, drawerTab: 'history', editorStage: false };
      }),
    );
  }, []);

  const closeDrawer = useCallback((trackId: string): void => {
    setTracks((prev) =>
      prev.map((t: GeneratorTrackState) => (t.handle.id === trackId ? { ...t, drawerOpen: false, editorStage: false } : t)),
    );
  }, []);

  const handleInstrumentSelect = useCallback(
    async (trackId: string, pluginId: string): Promise<void> => {
      const configuredDefault =
        identity.defaultInstrumentPluginId ??
        availableInstruments.find((i) => i.isDefault)?.pluginId ??
        'Simulacrum';
      const isDefaultInstrument =
        pluginId === configuredDefault ||
        pluginId === 'Simulacrum' ||
        pluginId === 'simulacrum-wasm';

      if (isDefaultInstrument) {
        // Revert to default — close drawer
        setTracks((prev) =>
          prev.map((t: GeneratorTrackState) => (t.handle.id === trackId ? { ...t, drawerOpen: false, editorStage: false } : t)),
        );
        try {
          await host.setTrackInstrument(trackId, pluginId);
          const descriptor = await host.getTrackInstrument(trackId);
          setTracks((prev) =>
            prev.map((t: GeneratorTrackState) =>
              t.handle.id === trackId
                ? {
                    ...t,
                    instrumentPluginId: descriptor?.pluginId ?? null,
                    instrumentName: descriptor?.name ?? null,
                    instrumentMissing: descriptor?.missing ?? false,
                  }
                : t,
            ),
          );
          // Linked groups converge on the default too.
          await broadcastInstrumentFromTrack(trackId, pluginId);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : 'Failed to load instrument';
          host.showToast('error', 'Instrument load failed', msg);
        }
        return;
      }

      // Custom instrument — load it, then transition to the native editor stage only if the host reports
      // an external desktop plugin descriptor (VST3/AU; never for built-in/Wasm Web synths).
      try {
        await host.setTrackInstrument(trackId, pluginId);
        const descriptor = await host.getTrackInstrument(trackId);
        const hasNativeEditor = Boolean(
          descriptor && descriptor.format !== 'wasm' && descriptor.format !== 'web-audio',
        );
        setTracks((prev) =>
          prev.map((t: GeneratorTrackState) =>
            t.handle.id === trackId
              ? {
                  ...t,
                  drawerOpen: hasNativeEditor ? t.drawerOpen : false,
                  drawerTab: hasNativeEditor ? 'pick' : t.drawerTab,
                  editorStage: hasNativeEditor,
                  instrumentPluginId: descriptor?.pluginId ?? null,
                  instrumentName: descriptor?.name ?? null,
                  instrumentMissing: descriptor?.missing ?? false,
                }
              : t,
          ),
        );
        // Linked groups: load the same instrument on every sibling (only the
        // source row enters the editor stage).
        await broadcastInstrumentFromTrack(trackId, pluginId);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Failed to load instrument';
        console.error(`[${logTag}] Failed to set instrument:`, err);
        host.showToast('error', 'Instrument load failed', msg);
        // Revert to the instrument grid on failure
        setTracks((prev) =>
          prev.map((t: GeneratorTrackState) => (t.handle.id === trackId ? { ...t, editorStage: false } : t)),
        );
      }
    },
    [host, identity.defaultInstrumentPluginId, availableInstruments, logTag, broadcastInstrumentFromTrack],
  );

  const handleShowEditor = useCallback(
    async (trackId: string): Promise<void> => {
      try {
        await host.showInstrumentEditor(trackId);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Failed to open editor';
        host.showToast('error', 'Editor failed', msg);
      }
    },
    [host],
  );

  const handleBackToInstruments = useCallback((trackId: string): void => {
    setTracks((prev) =>
      prev.map((t: GeneratorTrackState) => (t.handle.id === trackId ? { ...t, editorStage: false } : t)),
    );
  }, []);

  const onAuditionNote = useCallback(
    (trackId: string, pitch: number, velocity: number, ms: number): void => {
      void host.auditionNote(trackId, pitch, velocity, ms);
    },
    [host],
  );

  // --- Resolve crossfade pairs / fades against live track state -----------
  const { resolvedCrossfadePairs, crossfadeMemberDbIds } = useMemo(() => {
    const byDbId = new Map(tracks.map((t) => [t.handle.dbId, t]));
    const pairs: ResolvedCrossfadePair[] = [];
    const members = new Set<string>();
    for (const p of crossfadePairsMeta) {
      const origin = byDbId.get(p.originDbId);
      const target = byDbId.get(p.targetDbId);
      if (origin && target) {
        pairs.push({ ...p, origin, target });
        members.add(p.originDbId);
        members.add(p.targetDbId);
      }
    }
    return { resolvedCrossfadePairs: pairs, crossfadeMemberDbIds: members };
  }, [tracks, crossfadePairsMeta]);

  const { resolvedFades, fadeMemberDbIds } = useMemo(() => {
    const byDbId = new Map(tracks.map((t) => [t.handle.dbId, t]));
    const list: ResolvedFade[] = [];
    const members = new Set<string>();
    for (const f of fadesMeta) {
      const track = byDbId.get(f.dbId);
      if (track) {
        list.push({ ...f, track });
        members.add(f.dbId);
      }
    }
    return { resolvedFades: list, fadeMemberDbIds: members };
  }, [tracks, fadesMeta]);

  // Split for rendering only: classic single fades vs verbatim GROUP fades.
  // Drift-resync + curve re-apply keep iterating the FLAT resolvedFades list.
  const { singles: resolvedSingleFades, groups: resolvedGroupFades } = useMemo(
    () => splitFadeEntries(resolvedFades),
    [resolvedFades],
  );

  // --- Transition ops (create/controls/effects) ---------------------------
  const transition = useTransitionOps({
    host,
    adapter,
    activeSceneId,
    isConnected,
    isAuthenticated,
    sceneContext,
    tracks,
    setTracks,
    loadTracks,
    setCrossfadePairsMeta,
    setFadesMeta,
    resolvedCrossfadePairs,
    resolvedFades,
  });

  // --- Group ops (generic extensions) --------------------------------------
  const setGroupMute = useCallback(
    (trackIds: string[], muted: boolean): void => {
      for (const id of trackIds) {
        setTracks((prev) =>
          prev.map((t) => (t.handle.id === id ? { ...t, runtimeState: { ...t.runtimeState, muted } } : t)),
        );
        saveMix(id, () => host.setTrackMute(id, muted)).catch(() => {});
      }
    },
    [host, saveMix],
  );
  const setGroupSolo = useCallback(
    (trackIds: string[], solo: boolean): void => {
      for (const id of trackIds) {
        setTracks((prev) =>
          prev.map((t) => (t.handle.id === id ? { ...t, runtimeState: { ...t.runtimeState, solo } } : t)),
        );
        saveMix(id, () => host.setTrackSolo(id, solo)).catch(() => {});
      }
    },
    [host, saveMix],
  );
  const deleteGroup = useCallback(
    async (
      members: Array<{ engineId: string; dbId: string }>,
      cleanupKeySuffixes: string[],
      edit: PluginHost = host.asOneUndoStep?.() ?? host, // one deletion is one Undo step
    ): Promise<void> => {
      for (const { engineId } of members) generationStops.stop(engineId);
      for (const member of members) {
        try {
          await edit.deleteTrack(member.engineId);
        } catch {
          /* best effort */
        }
        promptDrafts.forget(member.dbId);
        if (activeSceneId) {
          for (const suffix of cleanupKeySuffixes) {
            await edit.deleteSceneData(activeSceneId, trackDataKey(member.dbId, suffix)).catch(() => {});
          }
        }
      }
      const gone = new Set(members.map((m) => m.engineId));
      setTracks((prev) => prev.filter((t) => !gone.has(t.handle.id)));
      await loadTracks(true);
    },
    [host, activeSceneId, loadTracks, generationStops, promptDrafts],
  );

  // --- Bundled per-track handlers (group render contexts + shell rows) -----
  const handlers = useMemo<CoreTrackHandlers>(
    () => ({
      promptChange: handlePromptChange,
      generate: (trackId: string) => {
        void handleGenerate(trackId);
      },
      stopGenerating: generationStops.stop,
      shuffle: (trackId: string) => {
        void handleShuffle(trackId);
      },
      ...(adapter.shuffle.shuffleSimilar
        ? {
            shuffleSimilar: (trackId: string) => {
              void handleShuffleSimilar(trackId);
            },
          }
        : {}),
      syncSoundToGroup: (trackId: string) => {
        void handleSyncSoundToGroup(trackId);
      },
      copy: (trackId: string) => {
        void handleCopy(trackId);
      },
      delete: (trackId: string) => {
        void handleDeleteTrack(trackId);
      },
      muteToggle: handleMuteToggle,
      soloToggle: handleSoloToggle,
      volumeChange: handleVolumeChange,
      panChange: handlePanChange,
      tabChange: handleTabChange,
      toggleDrawer: handleToggleDrawer,
      toggleFxDrawer,
      closeDrawer,
      notesChange: handleNotesChange,
      progressChange: handleProgressChange,
    }),
    [
      adapter.shuffle.shuffleSimilar,
      handlePromptChange,
      handleGenerate,
      handleShuffle,
      handleShuffleSimilar,
      handleSyncSoundToGroup,
      handleCopy,
      handleDeleteTrack,
      handleMuteToggle,
      handleSoloToggle,
      handleVolumeChange,
      handlePanChange,
      handleTabChange,
      handleToggleDrawer,
      toggleFxDrawer,
      closeDrawer,
      handleNotesChange,
      handleProgressChange,
    ],
  );

  return {
    ui,
    adapter,
    tracks,
    setTracks,
    isLoadingTracks,
    loadTracks,
    engineToDbId,
    onTracksChanged: tracksChanged.subscribe,
    supportsMeters,
    trackLevels,
    anySolo,
    reorder,
    soundHistory,
    isComposing,
    placeholders,
    isAddingTrack,
    isExportingMidi,
    designerView,
    canCrossfade,
    needsContract,
    xfFromId,
    xfToId,
    importOpen,
    setImportOpen,
    handleSoundImportPickFor,
    handlePortTrack,
    handleImportedTrack,
    transition,
    crossfadePairsMeta,
    fadesMeta,
    resolvedCrossfadePairs,
    crossfadeMemberDbIds,
    resolvedFades,
    fadeMemberDbIds,
    resolvedSingleFades,
    resolvedGroupFades,
    resolvedGenericGroups,
    genericGroupMemberDbIds,
    resolvedAltGroups,
    altGroupMemberDbIds,
    altGroupPins,
    altTracksEnabled,
    groupAlternatives,
    removeAlternative,
    setAltGroupPinned,
    groupBroadcast,
    availableInstruments,
    instrumentsLoading,
    handlers,
    handleGenerate,
    handleShuffle,
    handleShuffleSimilar,
    handleRestoreSound,
    applySavedSound,
    handleSyncSoundToGroup,
    handleAddTrack,
    handleDeleteTrack,
    handleExportMidi,
    handlePromptChange,
    handleMuteToggle,
    handleSoloToggle,
    handleVolumeChange,
    handlePanChange,
    handleTabChange,
    handleToggleDrawer,
    toggleFxDrawer,
    closeDrawer,
    handleNotesChange,
    handleProgressChange,
    handleCopy,
    handleInstrumentSelect,
    handleShowEditor,
    handleBackToInstruments,
    handleRefreshInstruments: loadInstruments,
    onAuditionNote,
    makeServices,
    setGroupMute,
    setGroupSolo,
    deleteGroup,
  };
}
