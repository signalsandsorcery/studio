/**
 * DrumGeneratorPanel — UI for the @signalsandsorcery/drum-generator plugin.
 *
 * Mirrors SynthGeneratorPanel chrome (TrackRow, shuffle, FX drawer, instrument
 * drawer) but generates drum-pattern MIDI and loads the engine's built-in
 * drum sampler (sas.drum-sampler) with a sample picked from the configured
 * sample library. MIDI pitch is advisory only — the sampler triggers the
 * loaded sample on every note-on.
 */

import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import type {
  PluginHost,
  PluginUIProps,
  PluginTrackHandle,
  PluginTrackRuntimeState,
  MidiClipData,
  MusicalContext,
  PluginMidiNote,
  BulkAddPlaceholderTrack,
  InstrumentDescriptor,
} from '@signalsandsorcery/plugin-sdk';
import { inOneEdit, LoadOrder, CREATION_WAITS, creationWaits, holdCreation, useCreationWaits, StopGeneratingButton, TrackRow, useGenerationStops, mySoundsPort, PanelMasterStrip, PanelMasterStripPlace, usePanelBus, usePromptDrafts, useSoundEdits, type DrawerTab, useSceneState, useAnySolo, useSoundHistory, useTrackReorder, type TrackRowDragProps, type TrackSoundHistory, SorceryProgressBar, formatConcurrentTracks, ImportTrackModal, useTrackLevels, CrossfadeTrackRow, TransitionDesigner, EQUAL_POWER_GAIN, parseCrossfadePairs, asCrossfadeMeta, soundIdentity, buildCrossfadeInpaintPrompt, buildCrossfadeVolumeCurves, type CrossfadeSlot, type CrossfadeSelection, type CrossfadeMeta, type CrossfadePairMeta, FadeTrackRow, parseFades, asFadeMeta, buildFadeVolumeCurve, type FadeDirection, type FadeGesture, type FadeMeta, type FadeEntry, type FadeSelection, panelClipEndSeconds, panelQuarterNotesPerBar, panelMeter, nextFriendlyTrackName } from '@signalsandsorcery/plugin-sdk';
import { buildDrumSystemPrompt } from './src/drum-system-prompt';
import { buildDrumUserPrompt } from './src/drum-user-prompt';
// Phase 0.8: role taxonomy is FS-discovered via kitResolver.getDiscoveredRoles()
// — the previous hardcoded role-mapping.ts has been retired (kept only as a
// tombstone module). The drum panel fetches the live role list at mount and
// passes it to buildDrumSystemPrompt so the LLM is constrained to whatever
// folders actually exist under the library root.
import { createKitResolver, pickNextSample, sampleNameForDisplay } from './src/kit-resolver';
import { parseLLMDrumResponse } from './src/parse-llm-response';
// Hat interplay: open/closed hat tracks act as ONE physical hi-hat. The
// authored pattern ("source") persists in scene data; clips hold the resolved
// projection recomputed on every hat-affecting change (see src/hat-interplay).
import { hatArticulationForRole } from './src/hat-interplay';
import { mergeResolvedEditIntoSource } from './src/hat-edit-merge';
// Tom interplay: tom-hi/mid/low are one drummer's two hands — over-limit
// same-instant collisions suppress (lossless source/projection, mirroring
// the hat modules; see src/tom-interplay).
import { normalizeTomRole, tomDepthForRole } from './src/tom-interplay';
import {
  TOM_GROUP_SIG_KEY,
  applyTomInterplay,
  computeTomGroupSig,
  resolveCurrentTomGroup,
  tomSourceKey,
  type TomApplyOutcome,
  type TomSourceData,
} from './src/tom-interplay-apply';
import {
  HAT_GROUP_SIG_KEY,
  applyHatInterplay,
  computeHatGroupSig,
  hatSourceKey,
  resolveCurrentGroup,
  type HatApplyOutcome,
  type HatClipEnvelope,
  type HatSourceData,
} from './src/hat-interplay-apply';
// Drum fills: pre-generated fills that rotate ONE per loop pass on top of
// the groove (alt-track units, SDK 3.10.0). Pure meta/parse + the host
// orchestrators live in src/fills; the panel renders the take-it-or-leave-it
// Fills zone below the track list and wires kit sound-follow into every
// sound-swap path.
import { parseFills, fillMemberDbIds, fillKey } from './src/fills/fill-meta';
import {
  generateAndMaterializeFill,
  regenerateFill,
  deleteFill,
  regroupAllFills,
  FillGenerationError,
  type FillSourceTrack,
  type MaterializeFillContext,
} from './src/fills/materialize-fills';
import { applyFillSoundFollow } from './src/fills/fill-sound-follow';
// S-037: one load-time sampler re-arm in flight per track (see the module).
import { createRearmSingleFlight } from './src/rearm-single-flight';
import { SamplePackCTACard, type SamplePackCardInfo } from '@signalsandsorcery/plugin-sdk';

type PackStatus = 'checking' | 'missing' | 'stale' | 'current';

// This plugin's sample-pack display identity. The HOST owns the volatile
// registry (exact size / sha256 / download URL / expected version) keyed by
// packId — reached via host.isSamplePackCurrent / getSamplePackRoot /
// getSamplePackInstalledVersion / startSamplePackDownload. The plugin only
// declares its own packId + the copy shown on the download CTA, so it no
// longer imports the app's shared/constants/sample-packs (W9 — no back doors).
//
// The description/sizeBytes below are a STATIC FALLBACK only — at runtime the
// panel pulls the live copy from host.getSamplePackInfo (SDK 2.12+) so the CTA
// matches whatever bundle the host actually ships. Kept current for hosts that
// predate getSamplePackInfo.
const DRUM_PACK: SamplePackCardInfo = {
  packId: 'sas-drum-pack',
  displayName: 'Drum Sample Library',
  description: '24 roles — kicks, snares, hats, 808s, toms, cymbals, percussion & FX one-shots',
  sizeBytes: 1_386_775_319,
};

const MAX_TRACKS = 16;
const ESTIMATED_GENERATION_MS = 15000;
const EMPTY_PLACEHOLDERS: BulkAddPlaceholderTrack[] = [];
const DRUM_ACCENT_COLOR = '#FB923C';

/** Clip envelope for hat-interplay writes, derived from the scene's context. */
function hatEnvelope(mc: MusicalContext): HatClipEnvelope {
  return {
    endTimeSeconds: panelClipEndSeconds(mc),
    tempo: mc.bpm,
    clipLengthBeats: mc.bars * panelQuarterNotesPerBar(mc),
  };
}

interface DrumTrackState {
  handle: PluginTrackHandle;
  prompt: string;
  role: string;
  // Phase 0.8: subRole removed — folder name IS the role now (flat taxonomy).
  // The track.role field carries the full folder name (e.g. "kick", "hat-closed").
  samplePath: string | null;
  /**
   * Per-track shuffle history. Set of sample paths the shuffle button
   * has already handed back since the track was created OR since the
   * history was last reset (which happens automatically when the role's
   * pool is exhausted, so the cycle wraps and starts over). Generate
   * also seeds the history with its initial random pick so the next
   * shuffle gives a different sample.
   */
  shuffleHistory: Set<string>;
  runtimeState: PluginTrackRuntimeState;
  // Unified drawer state (replaces fxDrawerOpen + instrumentDrawerOpen + instrumentDrawerStage).
  drawerOpen: boolean;
  drawerTab: DrawerTab;
  editorStage: boolean;
  isGenerating: boolean;
  error: string | null;
  hasMidi: boolean;
  generationProgress: number;
  // Piano-roll edit state. `editNotes` is the live, editable copy of the
  // track's MIDI (loaded lazily when the Edit tab is first opened, or seeded
  // from a fresh generation). `editBars`/`editBpm` size the grid + the save
  // span; `editBeatsPerBar` is the scene meter's QUARTER notes per bar
  // (4 in 4/4; panelQuarterNotesPerBar). Drum MIDI is flattened to pitch 60,
  // so the roll's pitch axis is cosmetic here. See loadEditNotes /
  // handleNotesChange.
  editNotes: PluginMidiNote[];
  editBars: number;
  editBpm: number;
  editBeatsPerBar: number;
  instrumentPluginId: string | null;
  instrumentName: string | null;
  instrumentMissing: boolean;
}

// Crossfade tracks (transition scenes): shared metadata + parsing live in the
// SDK (crossfade-meta.ts); only the live-track-bound resolved pair is panel-local.
/** A crossfade pair resolved against live track state (both members present). */
interface ResolvedCrossfadePair extends CrossfadePairMeta {
  origin: DrumTrackState;
  target: DrumTrackState;
}

/** A fade (transition orphan) resolved against live track state. */
interface ResolvedFade extends FadeEntry {
  track: DrumTrackState;
}

/**
 * A fill (one alt-track UNIT) resolved against live track state — rendered
 * as one compact take-it-or-leave-it row in the Fills zone. Fill member
 * tracks get NO TrackRow, drawer, piano roll, or faders by design.
 */
interface FillRowState {
  fillId: string;
  name: string;
  prompt: string | null;
  unitOrder: number;
  members: Array<{
    handle: PluginTrackHandle;
    role: string;
    sourceTrackDbId: string;
    muted: boolean;
    /** Another fill has its turn in this loop, when the host tells turns. */
    waiting?: boolean;
  }>;
  /** A member lost its source groove track and no same-role replacement exists. */
  orphaned: boolean;
  busy: boolean;
  /** Busy with a new version of itself, which can be stopped. */
  generating?: boolean;
}

export function DrumGeneratorPanel({
  host,
  activeSceneId,
  isAuthenticated,
  isConnected,
  onHeaderContent,
  onLoading,
  sceneContext,
  onSelectScene,
  onOpenContract,
  onExpandSelf,
  isExpanded,
}: PluginUIProps): React.ReactElement {
  // Cosmetic per-track peak meters. Poll ONLY while this panel is expanded
  // (`isExpanded`): collapsed panels stay mounted, so without this gate every
  // hidden panel keeps polling at ~30Hz — and the accordion only ever expands
  // one. NOT gated on transport state (this app plays via decks/clip-launcher,
  // so the linear "is playing" flag is unreliable). Stopped tracks just read the
  // floor. The host coalesces the read so playback always wins over the GUI.
  // Older hosts (no getTrackLevels) degrade to no meter via `supportsMeters`.
  const supportsMeters = typeof host.getTrackLevels === 'function';
  const trackLevels = useTrackLevels(host, isExpanded);

  const [tracks, setTracks] = useState<DrumTrackState[]>([]);
  const [isLoadingTracks, setIsLoadingTracks] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  // Transition Designer (transition scenes): the single board replacing the
  // per-pair "+ Crossfade"/"+ Fade" modals, plus parsed pair metadata for the
  // active scene (members are normal tracks linked via scene-data).
  const [designerView, setDesignerView] = useState(false);
  // Total source tracks across both bridged scenes — the denominator for the
  // toggle button's "N/M transitioned" progress.
  const [transitionSourceTotal, setTransitionSourceTotal] = useState(0);
  const [crossfadePairsMeta, setCrossfadePairsMeta] = useState<CrossfadePairMeta[]>([]);
  const [isCreatingCrossfade, setIsCreatingCrossfade] = useState(false);
  // A fade is a crossfade with one empty endpoint — a lone track that fades in
  // (target-only) or out (origin-only).
  const [fadesMeta, setFadesMeta] = useState<FadeEntry[]>([]);
  const [isCreatingFade, setIsCreatingFade] = useState(false);
  // Engine track ids whose fade volume curve was applied this session (keyed by
  // engine id so reopen → new ids re-applies; curve isn't engine-persisted).
  const appliedFadeAutomationRef = useRef<Set<string>>(new Set());
  const [isComposing, , setIsComposingForScene] = useSceneState(activeSceneId, false);
  const [placeholders, , setPlaceholdersForScene] = useSceneState<BulkAddPlaceholderTrack[]>(activeSceneId, EMPTY_PLACEHOLDERS);
  /** Notes that were drawn but not saved yet, by track: each is saved a moment after the last change. */
  const unsavedNotes = useRef<Record<string, { timer: ReturnType<typeof setTimeout>; save: () => void }>>({});
  const promptDrafts = usePromptDrafts(host, activeSceneId);
  // Tracks whose Edit-tab MIDI has been fetched (or seeded by a generation),
  // so re-opening the tab doesn't re-fetch and clobber unsaved edits. A ref,
  // not state — toggling it must never trigger a re-render.
  const editLoadStartedRef = useRef<Set<string>>(new Set());
  const [availableInstruments, setAvailableInstruments] = useState<InstrumentDescriptor[]>([]);
  const [instrumentsLoading, setInstrumentsLoading] = useState(false);
  const engineToDbIdRef = useRef<Map<string, string>>(new Map());
  // Hat interplay: role by engine id (stable callbacks branch on articulation
  // without widening dependency arrays), a serialization chain so overlapping
  // triggers (debounced edit + generate) never interleave group writes, and a
  // ref handle so loadTracks (declared earlier) can trigger the reconcile.
  const roleByEngineIdRef = useRef<Map<string, string>>(new Map());
  const hatChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const runHatInterplayRef = useRef<((mc?: MusicalContext) => Promise<HatApplyOutcome | null>) | null>(null);
  // Independent serialization chain for the tom pass — the two groups touch
  // disjoint track sets, so their applies can't conflict.
  const tomChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const runTomInterplayRef = useRef<((mc?: MusicalContext) => Promise<TomApplyOutcome | null>) | null>(null);
  // Phase 1.1 (sample pack distribution): the resolver is fed the live
  // sample-pack root. When the pack is missing or stale, getSamplePackRoot
  // returns null and we render the CTA card instead of the normal panel.
  //
  // Local-samples spike: the resolver scans the distributed pack root AND
  // every user-imported drum pack root (`<userData>/user-samples/drums/*`),
  // merging their role pools so generate/shuffle draw from the union.
  // Distributed first, user roots after. getUserSampleRoots is optional
  // (older host) → feature-checked, absence treated as no user packs.
  const [kitResolver] = useState(() =>
    createKitResolver(host, async () => {
      const distributed = await host.getSamplePackRoot(DRUM_PACK.packId).catch(() => null);
      const userRoots = (await host.getUserSampleRoots?.('drums')?.catch(() => [])) ?? [];
      return [distributed, ...userRoots].filter(
        (r): r is string => typeof r === 'string' && r.length > 0,
      );
    }),
  );

  // --- Sound history (↩ back-arrow + drawer "History" tab) --------------
  // A drum "sound" is its sample path. Re-applying loads it into the sampler
  // and re-persists it so a scene reopen keeps the restored sound.
  const soundEdits = useSoundEdits();
  const applyDrumSound = useCallback(
    async (trackId: string, descriptor: unknown, writer: PluginHost = host): Promise<void> => {
      const samplePath = descriptor as string;
      const dbId = engineToDbIdRef.current.get(trackId) ?? trackId;
      await soundEdits.run(dbId, () => writer.setTrackDrumKit(trackId, { samplePath }));
      if (activeSceneId) {
        soundEdits.run(dbId, () => writer.setSceneData(activeSceneId, `track:${dbId}:samplePath`, samplePath)).catch(() => {});
        // Fills borrowing this track's sound follow it (fire-and-forget —
        // the primary swap never waits on a fill).
        void applyFillSoundFollow(host, activeSceneId, dbId, samplePath);
      }
      setTracks((prev) => prev.map((t) => (t.handle.id === trackId ? { ...t, samplePath } : t)));
    },
    [host, activeSceneId, soundEdits],
  );
  // Persist the per-track history to project scene-data so it survives reopen; with the host of the edit it is part of.
  const historyWriter = useRef<PluginHost | null>(null);
  const persistSoundHistory = useCallback(
    (trackId: string, state: TrackSoundHistory): void => {
      if (!activeSceneId) return;
      const dbId = engineToDbIdRef.current.get(trackId) ?? trackId;
      const writer = historyWriter.current ?? host;
      soundEdits.run(dbId, () => writer.setSceneData(activeSceneId, `track:${dbId}:soundHistory`, state)).catch(() => {});
    },
    [host, activeSceneId, soundEdits],
  );
  const soundHistory = useSoundHistory(applyDrumSound, { onChange: persistSoundHistory });
  // Cross-panel: dim non-soloed rows when ANY track (any panel) is soloed.
  const anySolo = useAnySolo(host);
  // Panel mix bus (docs/panel-bus.md §11): volume/M/S + FX on this panel's
  // summed output. Feature-gated — hidden entirely on hosts without the
  // bus surface.
  const panelBus = usePanelBus(host, activeSceneId, { levels: false });
  // --- Drum fills (compact rows below the track list; one plays per loop) ---
  const [fills, setFills] = useState<FillRowState[]>([]);
  const [isAddingFill, setIsAddingFill] = useState(false);
  const [fillPromptOpenFor, setFillPromptOpenFor] = useState<string | null>(null);
  const [fillPromptText, setFillPromptText] = useState('');
  // Combined groove+fill member count for the shared 16-track ceiling — a
  // ref so the existing budget gates stay dependency-free (refs are always
  // current when a click handler runs).
  const fillMemberCountRef = useRef(0);
  // Builtins ship in lockstep with the host, so the presence of the alt
  // surface implies unit support (SDK 3.10.0).
  const fillsSupported = typeof host.groupTrackAlternatives === 'function';


  // Drag-to-reorder rows (shared SDK hook; persists per-scene by stable dbId).
  const reorder = useTrackReorder<DrumTrackState>({
    host,
    items: tracks,
    setItems: setTracks,
    getId: (t) => t.handle.dbId,
  });

  // Import just the SAMPLE from a track in another scene (the drawer's Import
  // tab), bypassing the contract gate. The browser hands back the source track;
  // we read its sound via host.getTrackSound, then apply + record it so it's
  // undoable and persisted like a shuffle. The destination arrives as an
  // argument — the browser lives in the row that owns it (SDK 3.1.0).
  const handleSoundImportPickFor = useCallback(
    async (
      target: DrumTrackState,
      sel: { sourceTrackDbId: string; trackName: string; sceneName: string },
    ): Promise<void> => {
      if (!host.getTrackSound) return;
      try {
        const snap = await host.getTrackSound(sel.sourceTrackDbId);
        if (!snap || snap.kind !== 'sample') {
          host.showToast('error', 'No sample to import', `${sel.trackName} has no sample sound.`);
          return;
        }
        await applyDrumSound(target.handle.id, snap.samplePath);
        soundHistory.record(target.handle.id, snap.samplePath, snap.label);
        host.showToast('success', 'Sample imported', `${snap.label} → ${target.handle.name}`);
      } catch (err: unknown) {
        host.showToast('error', 'Import failed', err instanceof Error ? err.message : String(err));
      }
    },
    [host, applyDrumSound, soundHistory],
  );

  // Pack-status drives the empty-state vs normal-state branch. Re-evaluated
  // on mount and after every download completes. While 'checking', the panel
  // shows a brief loading placeholder; thereafter it's either CTA or normal UI.
  const [packStatus, setPackStatus] = useState<PackStatus>('checking');
  // Local-samples: number of user-imported drum packs. When > 0 the panel is
  // fully usable even if the stock pack is missing/stale — the resolver scans
  // the user roots too. Loaded on mount + refreshed on every `user:drums`
  // library broadcast.
  const [userPackCount, setUserPackCount] = useState(0);
  // Live CTA copy (size/description). Seeded with the static fallback, then
  // overwritten by the host registry so it tracks the shipped bundle.
  const [packInfo, setPackInfo] = useState<SamplePackCardInfo>(DRUM_PACK);
  const refreshPackStatus = useCallback(async (): Promise<void> => {
    const isCurrent = await host.isSamplePackCurrent(DRUM_PACK.packId).catch(() => false);
    if (isCurrent) {
      setPackStatus('current');
      kitResolver.reset();
      return;
    }
    const installed = await host
      .getSamplePackInstalledVersion(DRUM_PACK.packId)
      .catch(() => null);
    setPackStatus(installed === null ? 'missing' : 'stale');
  }, [host, kitResolver]);
  useEffect(() => {
    void refreshPackStatus();
    // Pull the canonical size/description from the host registry (SDK 2.12+);
    // optional-chained so older hosts simply keep the static fallback.
    void host.getSamplePackInfo?.(DRUM_PACK.packId)?.then(
      (info) => { if (info) setPackInfo(info); },
      () => {},
    );
    const unsub = host.onSamplePackProgress(DRUM_PACK.packId, (p) => {
      if (p.status === 'complete') void refreshPackStatus();
    });
    return unsub;
  }, [refreshPackStatus, host]);

  // Local-samples: track the user-imported drum pack count and re-arm the
  // resolver whenever the user library changes. The import wizard broadcasts on
  // the same `pack:progress` channel with packId `user:drums`, so we subscribe
  // exactly like the stock-pack progress above.
  const refreshUserPacks = useCallback(async (): Promise<void> => {
    const roots = (await host.getUserSampleRoots?.('drums')?.catch(() => [])) ?? [];
    setUserPackCount(roots.length);
    kitResolver.reset();
  }, [host, kitResolver]);
  useEffect(() => {
    void refreshUserPacks();
    const unsub = host.onSamplePackProgress('user:drums', (p) => {
      if (p.status === 'complete') void refreshUserPacks();
    });
    return unsub;
  }, [refreshUserPacks, host]);

  // Phase 0.8: live drum-role vocabulary discovered from the library FS.
  // Populated by an effect on mount + when the resolver gets reset; fed
  // into buildDrumSystemPrompt(...) so the LLM is constrained to actual
  // on-disk folder names. Empty until the first scan completes. Re-scanned
  // when packStatus flips to 'current' (e.g., right after a download).
  const [availableRoles, setAvailableRoles] = useState<string[]>([]);
  useEffect(() => {
    // Discover roles whenever ANY library is available — the stock pack OR at
    // least one user-imported pack (the resolver merges both root sets).
    if (packStatus !== 'current' && userPackCount === 0) {
      setAvailableRoles([]);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const roles = await kitResolver.getDiscoveredRoles();
        if (!cancelled) setAvailableRoles(roles);
      } catch (err) {
        console.warn('[DrumGeneratorPanel] Failed to discover drum roles:', err);
      }
    })();
    return () => { cancelled = true; };
  }, [kitResolver, packStatus, userPackCount]);

  // --- Load tracks when scene changes -----------------------------------
  // S-037: loadTracks fires from many overlapping triggers, and each pass
  // re-arms every track's sampler. Un-awaited, they raced: 2-3 re-arms of one
  // track within a second, one of which met a plugin list that timed out
  // during a save and made the host add a duplicate Sampler. The coordinator
  // keeps one re-arm in flight per track (a same-path request joins it, a
  // changed path waits as one trailing re-arm, a failure clears the entry).
  // Plugin-local: no new host surface, so older hosts are unaffected.
  const [drumRearm] = useState(() =>
    createRearmSingleFlight({
      onError: (err: unknown) => {
        console.warn('[DrumGeneratorPanel] Failed to re-arm sampler on load:', err);
      },
    }),
  );
  const tracksLoadedForSceneRef = useRef<string | null>(null);
  const loads = useRef(new LoadOrder()).current;
  /** The rows as they were when the scene went away. The same scene can be back a moment later; another one drops them. */
  const leftRowsRef = useRef<{ sceneId: string; rows: DrumTrackState[] } | null>(null);
  const rowsNowRef = useRef(tracks);
  rowsNowRef.current = tracks;
  const loadTracks = useCallback(async (incremental = false): Promise<void> => {
    const sceneAtStart = activeSceneId;
    if (!sceneAtStart) {
      if (tracksLoadedForSceneRef.current && rowsNowRef.current.length > 0) {
        leftRowsRef.current = { sceneId: tracksLoadedForSceneRef.current, rows: rowsNowRef.current };
      }
      setTracks([]);
      setCrossfadePairsMeta([]);
      setFadesMeta([]);
      tracksLoadedForSceneRef.current = null;
      // No scene → not loading. Without this, a load that already set
      // isLoadingTracks=true and is then superseded by a flip to a null
      // activeSceneId (the platform's effectiveSceneId briefly returns null
      // while project.scenes repopulates during load) leaves the spinner
      // stuck on "Loading tracks..." forever.
      setIsLoadingTracks(false);
      return;
    }

    if (leftRowsRef.current?.sceneId !== sceneAtStart) leftRowsRef.current = null;
    const left = leftRowsRef.current?.rows ?? [];
    if (!incremental && tracksLoadedForSceneRef.current !== sceneAtStart) {
      setTracks([]);
      // A reload of this scene keeps the histories: a Shuffle pressed while it runs would else save a history that
      // holds only the new sound.
      if (left.length === 0) soundHistory.reset();
    }
    tracksLoadedForSceneRef.current = sceneAtStart;

    const load = loads.begin();
    const isStale = (): boolean => tracksLoadedForSceneRef.current !== sceneAtStart || load.overtaken();

    if (!incremental) setIsLoadingTracks(true);
    const promptShown = promptDrafts.beginLoad();
    const soundChanged = soundEdits.beginLoad();
    try {
      await host.adoptSceneTracks();
      if (isStale()) return;
      const handles = await host.getPluginTracks();
      if (isStale()) return;
      const sceneData = await host.getAllSceneData(sceneAtStart) as Record<string, unknown>;
      if (isStale()) return;

      const idMap = new Map<string, string>();
      for (const h of handles) { idMap.set(h.id, h.dbId); }
      engineToDbIdRef.current = idMap;

      const trackStates: DrumTrackState[] = [];
      for (const handle of handles) {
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

        const promptKey = `track:${handle.dbId}:prompt`;
        const samplePathKey = `track:${handle.dbId}:samplePath`;

        let prompt = typeof sceneData[promptKey] === 'string' ? sceneData[promptKey] as string : '';
        if (!prompt && handle.prompt) {
          prompt = handle.prompt;
          host.setSceneData(sceneAtStart, promptKey, prompt).catch(() => {});
        }

        const samplePath = typeof sceneData[samplePathKey] === 'string' ? sceneData[samplePathKey] as string : null;
        // subRole scene data no longer read in Phase 0.8 — folder name IS the role.
        // Old subRole rows in scene data are left in place harmlessly; they'll be
        // garbage-collected when the track is deleted (deleteTrack drops the row).

        let instrumentMissing = false;
        if (handle.instrumentPluginId) {
          try {
            const instrDescriptor = await host.getTrackInstrument(handle.id);
            if (instrDescriptor?.missing) {
              instrumentMissing = true;
            }
          } catch {
            // Non-fatal
          }
        }

        // Re-arm the drum sampler with the persisted sample on scene load.
        // The sampler instance is recreated when projects open; we have to
        // restore the loaded sample for playback to produce sound.
        // `restore: true` marks this as a replay, NOT a sound edit — without
        // it, every scene switch auto-unfroze frozen drum tracks (the host's
        // freeze gate treats a kit set as an audible edit).
        if (samplePath && !soundChanged(handle.dbId)) {
          drumRearm.request(handle.id, samplePath, (path: string) =>
            host.setTrackDrumKit(handle.id, { samplePath: path, restore: true }),
          );
        }

        trackStates.push({
          handle,
          prompt,
          role: handle.role ?? '',
          samplePath,
          shuffleHistory: samplePath ? new Set<string>([samplePath]) : new Set<string>(),
          runtimeState,
          drawerOpen: false,
          drawerTab: 'fx',
          editorStage: false,
          isGenerating: false,
          error: null,
          hasMidi,
          generationProgress: 0,
          editNotes: [],
          editBars: 4,
          editBpm: 120,
          editBeatsPerBar: 4,
          instrumentPluginId: handle.instrumentPluginId ?? null,
          instrumentName: handle.instrumentName ?? null,
          instrumentMissing,
        });
      }
      if (isStale()) return;
      load.shows();
      // Carry forward the in-memory piano-roll edit buffer (editNotes/Bars/Bpm)
      // for tracks that still exist, matched by stable DB UUID. loadTracks
      // rebuilds every track with editNotes:[], but editLoadStartedRef is a
      // permanent "loaded once" latch (set on generation / first Edit-tab open,
      // never cleared). A reload fired after a generation — instrument swap,
      // agent mutation, engine-ready, or the 30s project sync — would otherwise
      // wipe the seeded notes while the latch still marks the track loaded, so
      // opening the Edit tab skips the engine refetch and shows an empty piano
      // roll even though the MIDI is safe in the engine + DB. Preserving the
      // buffer keeps editLoadStartedRef and editNotes consistent.
      // Fills: split fill member tracks out of the row list — they render as
      // compact fill rows below the track list, never as TrackRows. The
      // sampler RE-ARM loop above already covered them (it iterates every
      // handle), so fills keep sounding after reopen.
      const parsedFills = parseFills(sceneData);
      const fillDbIds = fillMemberDbIds(parsedFills);
      const grooveStates = trackStates.filter(ts => !fillDbIds.has(ts.handle.dbId));
      const stateByDbId = new Map(trackStates.map(ts => [ts.handle.dbId, ts]));
      const fillRows: FillRowState[] = [];
      for (const parsed of parsedFills) {
        const members: FillRowState['members'] = [];
        let orphaned = false;
        for (const m of parsed.members) {
          const ts = stateByDbId.get(m.dbId);
          if (!ts) continue; // track vanished out-of-band — drops out of the parse
          let sourceTrackDbId = m.meta.sourceTrackDbId;
          const sourceAlive = grooveStates.some(g => g.handle.dbId === sourceTrackDbId);
          if (!sourceAlive) {
            // Rebind to the first groove track with the member's stored role;
            // follow its sound immediately so the fill keeps tracking the kit.
            const replacement = grooveStates.find(g => g.role === m.meta.role);
            if (replacement) {
              sourceTrackDbId = replacement.handle.dbId;
              host.setSceneData(sceneAtStart, fillKey(m.dbId), { ...m.meta, sourceTrackDbId }).catch(() => {});
              if (replacement.samplePath) {
                host.setTrackDrumKit(ts.handle.id, { samplePath: replacement.samplePath }).catch(() => {});
              }
            } else {
              orphaned = true;
            }
          }
          members.push({
            handle: ts.handle,
            role: m.meta.role,
            sourceTrackDbId,
            muted: ts.runtimeState.muted,
            waiting: ts.runtimeState.waiting,
          });
        }
        if (members.length > 0) {
          fillRows.push({
            fillId: parsed.fillId,
            name: parsed.name,
            prompt: parsed.prompt,
            unitOrder: parsed.unitOrder,
            members,
            orphaned,
            busy: false,
          });
        }
      }
      setFills(fillRows);
      fillMemberCountRef.current = fillRows.reduce((n, f) => n + f.members.length, 0);

      // Carry forward the in-memory piano-roll edit buffer AND the drawer's
      // view state (open / tab / editor stage) for tracks that still exist,
      // matched by stable DB UUID. A reload is a data refresh, not a UI reset —
      // an agent mutation fired while the Edit-tab piano roll was open must
      // not slam every drawer shut.
      for (const ts of grooveStates) ts.prompt = promptShown(ts.handle.dbId, ts.prompt);
      setTracks(prev => {
        const prevByDbId = new Map([...left, ...prev].map(p => [p.handle.dbId, p]));
        return grooveStates.map(ts => {
          const carry = prevByDbId.get(ts.handle.dbId);
          return carry
            ? {
                ...ts,
                editNotes: carry.editNotes,
                editBars: carry.editBars,
                editBpm: carry.editBpm,
                editBeatsPerBar: carry.editBeatsPerBar,
                drawerOpen: carry.drawerOpen,
                drawerTab: carry.drawerTab,
                editorStage: carry.editorStage,
                // The samples Shuffle already gave: it goes through them all before any repeat.
                shuffleHistory: carry.shuffleHistory,
                samplePath: soundChanged(ts.handle.dbId) ? carry.samplePath : ts.samplePath,
              }
            : ts;
        });
      });
      leftRowsRef.current = null;
      // Restore persisted history (survives reopen); else seed the loaded sample
      // so the first shuffle's "previous" sound + the History tab have a baseline.
      for (const ts of grooveStates) {
        if (soundChanged(ts.handle.dbId)) continue;
        const persisted = sceneData[`track:${ts.handle.dbId}:soundHistory`];
        if (persisted && typeof persisted === 'object') {
          soundHistory.restore(ts.handle.id, persisted as TrackSoundHistory);
        } else if (ts.samplePath) {
          soundHistory.record(ts.handle.id, ts.samplePath, sampleNameForDisplay(ts.samplePath));
        }
      }
      // Group crossfade members (normal tracks linked by a shared groupId in
      // scene-data) into pairs; the render layer excludes their standalone rows.
      if (!isStale()) {
        setCrossfadePairsMeta(parseCrossfadePairs(sceneData));
        setFadesMeta(parseFades(sceneData));
        // The host routes a panel's tracks into its scene bus only inside a
        // bus read, so re-read now that the track set is known: tracks that
        // import / crossfade / fills / duplicate just created (all end here)
        // join the bus at once, not on the next scene switch (S-027 G1,
        // SDK 3.19.0). Stable + coalesced, so it is safe in the deps below;
        // optional because an app on an older SDK has no notifier.
        panelBus.notifyTracksChanged?.();
      }
      // Hat-interplay reconcile: only for scenes the feature already manages
      // (a stored group signature exists). If membership changed while the
      // panel wasn't looking (agent role change / track delete), re-resolve so
      // suppressed hits restore and sampler openEnded flags follow the current
      // roles. Scenes without a signature are left completely untouched.
      if (!isStale()) {
        const storedSig = sceneData[HAT_GROUP_SIG_KEY];
        if (typeof storedSig === 'string' && storedSig.length > 0) {
          const currentSig = computeHatGroupSig(
            grooveStates.flatMap(ts => {
              const articulation = hatArticulationForRole(ts.role);
              return articulation ? [{ handle: ts.handle, articulation }] : [];
            }),
          );
          if (currentSig !== storedSig) {
            void runHatInterplayRef.current?.();
          }
        }
        // Tom-interplay reconcile — same contract as the hat check above:
        // only scenes the feature already manages (stored signature exists).
        const storedTomSig = sceneData[TOM_GROUP_SIG_KEY];
        if (typeof storedTomSig === 'string' && storedTomSig.length > 0) {
          const currentTomSig = computeTomGroupSig(
            grooveStates.flatMap(ts => {
              const tomRole = normalizeTomRole(ts.role);
              return tomRole ? [{ handle: ts.handle, role: tomRole }] : [];
            }),
          );
          if (currentTomSig !== storedTomSig) {
            void runTomInterplayRef.current?.();
          }
        }
      }
    } catch (error: unknown) {
      console.error('[DrumGeneratorPanel] Failed to load tracks:', error);
    } finally {
      if (tracksLoadedForSceneRef.current === sceneAtStart) {
        setIsLoadingTracks(false);
      }
    }
  }, [host, activeSceneId, soundHistory, panelBus.notifyTracksChanged, drumRearm, promptDrafts, soundEdits]);

  useEffect(() => {
    loadTracks();
  }, [loadTracks]);

  useEffect(() => {
    const map = new Map<string, string>();
    const roles = new Map<string, string>();
    for (const t of tracks) {
      map.set(t.handle.id, t.handle.dbId);
      roles.set(t.handle.id, t.role);
    }
    engineToDbIdRef.current = map;
    roleByEngineIdRef.current = roles;
  }, [tracks]);

  // --- Hat interplay ------------------------------------------------------
  // Resolve the scene's hat group (open/closed = one physical hi-hat) and
  // rewrite changed member clips, then mirror the resolved projection into
  // panel state so the piano roll shows exactly what plays. Serialized on
  // hatChainRef; skipped in transition scenes (crossfade/fade layers manage
  // their own duplicated patterns).
  const isTransitionScene = sceneContext?.sceneType === 'transition';
  const runHatInterplay = useCallback(
    (mcArg?: MusicalContext, on: PluginHost = host): Promise<HatApplyOutcome | null> => {
      const sceneId = activeSceneId;
      if (!sceneId || isTransitionScene) return Promise.resolve(null);
      const run = async (): Promise<HatApplyOutcome | null> => {
        try {
          const mc = mcArg ?? (await on.getMusicalContext());
          const outcome = await applyHatInterplay(on, sceneId, hatEnvelope(mc));
          if (outcome.members.length === 0) return outcome;
          for (const member of outcome.members) {
            editLoadStartedRef.current.add(member.trackId);
          }
          setTracks(prev => prev.map(t => {
            const member = outcome.members.find(m => m.trackId === t.handle.id);
            if (!member) return t;
            return {
              ...t,
              editNotes: member.notes,
              editBars: mc.bars,
              editBpm: mc.bpm,
              editBeatsPerBar: panelQuarterNotesPerBar(mc),
            };
          }));
          return outcome;
        } catch (err: unknown) {
          console.warn('[DrumGeneratorPanel] Hat interplay failed:', err);
          return null;
        }
      };
      const chained = hatChainRef.current.then(run, run);
      hatChainRef.current = chained;
      return chained;
    },
    [host, activeSceneId, isTransitionScene],
  );
  useEffect(() => {
    runHatInterplayRef.current = runHatInterplay;
  }, [runHatInterplay]);

  // --- Tom interplay ------------------------------------------------------
  // Same shape as runHatInterplay: resolve the scene's tom group (over-limit
  // same-instant collisions suppress, max two toms = two hands), rewrite
  // changed member clips, and mirror the resolved projection into panel
  // state. Serialized on its own chain; skipped in transition scenes.
  const runTomInterplay = useCallback(
    (mcArg?: MusicalContext, on: PluginHost = host): Promise<TomApplyOutcome | null> => {
      const sceneId = activeSceneId;
      if (!sceneId || isTransitionScene) return Promise.resolve(null);
      const run = async (): Promise<TomApplyOutcome | null> => {
        try {
          const mc = mcArg ?? (await on.getMusicalContext());
          const outcome = await applyTomInterplay(on, sceneId, hatEnvelope(mc));
          if (outcome.members.length === 0) return outcome;
          for (const member of outcome.members) {
            editLoadStartedRef.current.add(member.trackId);
          }
          setTracks(prev => prev.map(t => {
            const member = outcome.members.find(m => m.trackId === t.handle.id);
            if (!member) return t;
            return {
              ...t,
              editNotes: member.notes,
              editBars: mc.bars,
              editBpm: mc.bpm,
              editBeatsPerBar: panelQuarterNotesPerBar(mc),
            };
          }));
          return outcome;
        } catch (err: unknown) {
          console.warn('[DrumGeneratorPanel] Tom interplay failed:', err);
          return null;
        }
      };
      const chained = tomChainRef.current.then(run, run);
      tomChainRef.current = chained;
      return chained;
    },
    [host, activeSceneId, isTransitionScene],
  );
  useEffect(() => {
    runTomInterplayRef.current = runTomInterplay;
  }, [runTomInterplay]);

  // --- Reload tracks incrementally as individual bulk tracks complete ----
  const loadedCompletedIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (placeholders.length === 0) {
      loadedCompletedIdsRef.current.clear();
      return;
    }
    const newCompleted = placeholders.filter(
      (ph: BulkAddPlaceholderTrack) => ph.status === 'completed' && !loadedCompletedIdsRef.current.has(ph.id)
    );
    if (newCompleted.length > 0) {
      for (const ph of newCompleted) {
        loadedCompletedIdsRef.current.add(ph.id);
      }
      loadTracks(true);
    }
  }, [placeholders, loadTracks]);

  const adoptAndLoad = useCallback((): void => {
    loadTracks(true);
  }, [loadTracks]);

  useEffect(() => {
    const unsub = host.onEngineReady(() => {
      // The engine (re)loaded the project: samplers are new and engine ids may
      // have moved, so a re-arm still in flight no longer covers this load's
      // same-path request. It runs as the trailing re-arm instead (S-037).
      drumRearm.invalidate();
      adoptAndLoad();
    });
    return unsub;
  }, [host, adoptAndLoad, drumRearm]);

  useEffect(() => {
    if (typeof host.onAfterAgentMutation !== 'function') return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsub = host.onAfterAgentMutation(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        loadTracks(true);
      }, 500);
    });
    return () => {
      unsub?.();
      if (timer) clearTimeout(timer);
    };
  }, [host, loadTracks]);

  useEffect(() => {
    const unsub = host.onTrackStateChange(
      (trackId: string, state: PluginTrackRuntimeState) => {
        setTracks(prev => prev.map(t =>
          t.handle.id === trackId ? { ...t, runtimeState: state } : t
        ));
      }
    );
    return unsub;
  }, [host]);

  useEffect(() => {
    const unsub = host.onComposeProgress((event) => {
      const targetScene = event.sceneId;
      if (!targetScene) return;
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
  }, [host, setIsComposingForScene, setPlaceholdersForScene]);

  // Notes drawn just before the panel closes are saved, not dropped.
  useEffect(() => {
    const unsaved = unsavedNotes;
    return () => {
      for (const { timer, save } of Object.values(unsaved.current)) {
        clearTimeout(timer);
        save();
      }
    };
  }, []);

  // --- Add track --------------------------------------------------------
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
    if (tracks.length + fillMemberCountRef.current >= MAX_TRACKS) return;

    isAddingTrackRef.current = true;
    setIsAddingTrack(true);
    try {
      // Drum tracks: no synth at creation. The sampler is loaded post-generate
      // via host.setTrackDrumKit({ samplePath }). Until then, the track is
      // silent — which is fine; the user has to type a prompt + click
      // Generate anyway.
      const handle = await host.createTrack({
        name: nextFriendlyTrackName('Drums', tracks.map((t) => t.handle.name)),
      });
      const newTrack: DrumTrackState = {
        handle,
        prompt: '',
        role: '',
        samplePath: null,
        shuffleHistory: new Set<string>(),
        runtimeState: { id: handle.id, muted: false, solo: false, volume: 0.75, pan: 0 },
        drawerOpen: false,
        drawerTab: 'fx',
        editorStage: false,
        isGenerating: false,
        error: null,
        hasMidi: false,
        generationProgress: 0,
        editNotes: [],
        editBars: 4,
        editBpm: 120,
        editBeatsPerBar: 4,
        instrumentPluginId: null,
        instrumentName: null,
        instrumentMissing: false,
      };
      setTracks(prev => [...prev, newTrack]);
      // Add Track appends locally (no loadTracks), so ask for the bus re-read
      // here: the new track joins the scene bus now (S-027 G1, SDK 3.19.0).
      // Optional: on an older SDK a throw here would surface as a false
      // "Failed to create track" toast.
      panelBus.notifyTracksChanged?.();
      onExpandSelf?.();
      setTimeout(() => {
        const inputs = document.querySelectorAll<HTMLInputElement>('[data-testid="drum-section"] [data-testid="sdk-prompt-input"]');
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
  }, [host, activeSceneId, isConnected, isAuthenticated, tracks.length, onExpandSelf, panelBus.notifyTracksChanged]);

  // Cross-panel import ("re-sound a part on drums"): pull a MIDI part out of a
  // track owned by ANOTHER panel in THIS scene and trigger it through a drum
  // kit. The discovery gate disables melodic→drum (a melodic part has no kit),
  // so in practice this only fires for percussive sources; it's implemented for
  // symmetry. createTrack registers ownership synchronously, so the owned
  // writes below are safe.
  const handlePortTrack = useCallback(
    async (sel: { sourceTrackDbId: string; trackName: string; role?: string }): Promise<void> => {
      if (!activeSceneId) { host.showToast('warning', 'Select SCENE'); return; }
      if (!isConnected) { host.showToast('warning', 'Systems not connected'); return; }
      if (tracks.length + fillMemberCountRef.current >= MAX_TRACKS) { host.showToast('warning', 'Track limit reached'); return; }
      if (!host.readImportableTrackMidi) return;
      const created: PluginTrackHandle[] = [];
      try {
        const midi = await host.readImportableTrackMidi(sel.sourceTrackDbId);
        const notes = midi.clips[0]?.notes ?? [];
        const mc = notes.length > 0 ? await host.getMusicalContext() : null;
        // Role-matched kit via the same resolver the generate/shuffle paths use.
        const role = sel.role ?? '';
        const picked = role ? await kitResolver.pick(role) : null;
        await inOneEdit(host, async (edit) => {
          const made = await edit.createTrack({ name: nextFriendlyTrackName('Drums', tracks.map((t) => t.handle.name)) });
          created.push(made);
          // The rows are not loaded yet: without this the sound would be kept under the engine's id.
          engineToDbIdRef.current.set(made.id, made.dbId);
          if (mc) await edit.writeMidiClip(made.id, { startTime: 0, endTime: panelClipEndSeconds(mc), tempo: mc.bpm, notes });
          if (role) {
            try { await edit.setTrackRole(made.id, role); } catch { /* non-fatal */ }
          }
          if (picked) {
            await applyDrumSound(made.id, picked, edit);
            historyWriter.current = edit;
            soundHistory.record(made.id, picked, sampleNameForDisplay(picked));
            historyWriter.current = null;
            await soundEdits.run(made.dbId, async () => undefined); // both are written
          }
        });
        host.showToast('success', 'Imported to drums', notes.length ? `${sel.trackName} → drums` : `${sel.trackName} (no MIDI yet)`);
        await loadTracks(true);
      } catch (err: unknown) {
        for (const { id } of created) { try { await host.deleteTrack(id); } catch { /* best effort */ } }
        host.showToast('error', 'Import failed', err instanceof Error ? err.message : String(err));
      }
    },
    [host, activeSceneId, isConnected, tracks, kitResolver, applyDrumSound, soundHistory, soundEdits, loadTracks],
  );

  // Apply the crossfade volume automation: origin fades out, target fades in
  // across the loop (equal-power, crossover at sliderPos). Falls back to a static
  // equal-power blend on hosts without setTrackVolumeAutomation. `timeSignature`
  // sizes the loop span per the scene meter (omitted = 4/4-identical).
  const applyCrossfadeAutomation = useCallback(
    async (originTrackId: string, targetTrackId: string, bars: number, bpm: number, sliderPos: number, timeSignature?: string, writer: PluginHost = host): Promise<void> => {
      if (writer.setTrackVolumeAutomation) {
        const curves = buildCrossfadeVolumeCurves(bars, bpm, sliderPos, undefined, timeSignature);
        await writer.setTrackVolumeAutomation(originTrackId, curves.origin);
        await writer.setTrackVolumeAutomation(targetTrackId, curves.target);
      } else {
        await writer.setTrackVolume(originTrackId, EQUAL_POWER_GAIN).catch(() => {});
        await writer.setTrackVolume(targetTrackId, EQUAL_POWER_GAIN).catch(() => {});
      }
    },
    [host],
  );

  // Apply a fade's one-sided volume curve (volume gesture ramps; build stays flat
  // at unity so the notes carry the fade). No-op on hosts without automation.
  const applyFadeAutomation = useCallback(
    async (
      trackId: string,
      direction: FadeDirection,
      bars: number,
      bpm: number,
      sliderPos: number,
      gesture: FadeGesture,
      timeSignature?: string,
      writer: PluginHost = host,
    ): Promise<void> => {
      if (!writer.setTrackVolumeAutomation) return;
      const points = buildFadeVolumeCurve(bars, bpm, direction, sliderPos, gesture, undefined, timeSignature);
      await writer.setTrackVolumeAutomation(trackId, points);
    },
    [host],
  );

  // --- Create a crossfade pair (transition scenes) ----------------------
  // Two drum tracks share ONE generated pattern; the top wears the ORIGIN kit
  // sample, the bottom the TARGET's. One-action: generate → create both → write
  // same MIDI → copy kits → equal-power volumes → persist. LIFO rollback. Throws
  // on failure so the modal surfaces it.
  const handleCreateCrossfade = useCallback(
    async (origin: CrossfadeSelection, target: CrossfadeSelection, runHost: PluginHost = host): Promise<void> => {
      const scene = activeSceneId;
      const fromSceneId = sceneContext?.transitionFromSceneId ?? '';
      const toSceneId = sceneContext?.transitionToSceneId ?? '';
      if (!scene) throw new Error('No active scene.');
      if (!isConnected) throw new Error('Systems not connected.');
      if (!isAuthenticated) throw new Error('Please sign in to generate the bridge.');
      if (tracks.length + fillMemberCountRef.current + 2 > MAX_TRACKS) throw new Error('Not enough track slots for a crossfade.');

      setIsCreatingCrossfade(true);
      const created: PluginTrackHandle[] = [];
      try {
        const role = target.role ?? origin.role ?? ''; // bridge heads toward the target

        // 1. Generate ONE drum bridge clip via MIDI INPAINTING: morph the ORIGIN
        // drum pattern into the TARGET across the transition. The harmonic frame
        // (key/bpm/chords) auto-prefixes; we add the two endpoint patterns (as a
        // rhythm gloss + JSON) — no concurrent sibling layers. Done before
        // creating the empty tracks.
        const mc = await host.getMusicalContext();
        const [originMidi, targetMidi, originKey, targetKey] = await Promise.all([
          host.readImportableTrackMidi ? host.readImportableTrackMidi(origin.dbId) : Promise.resolve({ clips: [] }),
          host.readImportableTrackMidi ? host.readImportableTrackMidi(target.dbId) : Promise.resolve({ clips: [] }),
          host.getSceneKey ? host.getSceneKey(fromSceneId) : Promise.resolve(null),
          host.getSceneKey ? host.getSceneKey(toSceneId) : Promise.resolve(null),
        ]);
        const userPrompt = buildCrossfadeInpaintPrompt({
          role,
          bars: mc.bars,
          originName: origin.name,
          targetName: target.name,
          originKey: originKey ? `${originKey.key} ${originKey.mode}` : null,
          targetKey: targetKey ? `${targetKey.key} ${targetKey.mode}` : null,
          originNotes: originMidi.clips[0]?.notes ?? [],
          targetNotes: targetMidi.clips[0]?.notes ?? [],
          percussive: true,
        });
        const llm = await runHost.generateWithLLM({
          system: buildDrumSystemPrompt(availableRoles, panelMeter(mc)),
          user: userPrompt,
          responseFormat: 'json',
        });
        const parsed = parseLLMDrumResponse(llm.content);
        if (!parsed || parsed.notes.length === 0) {
          throw new Error('The bridge generator returned no drum notes.');
        }
        // Drum MIDI: flatten pitch to 60 (sampler plays native pitch there); keep
        // micro-timing (quantize:false), drop overlaps.
        const flattened = parsed.notes.map((n) => ({ ...n, pitch: 60 }));
        const notes = await host.postProcessMidi(flattened, { quantize: false, removeOverlaps: true });
        const clip: MidiClipData = {
          startTime: 0,
          endTime: panelClipEndSeconds(mc),
          tempo: mc.bpm,
          notes,
        };

        await inOneEdit(host, async (edit) => {
          // 2. Create the two layer tracks (drum tracks have no synth; sampler below).
          const top = await edit.createTrack({ name: `drum-${Date.now()}-xf-o` });
          created.push(top);
          const bottom = await edit.createTrack({ name: `drum-${Date.now()}-xf-t` });
          created.push(bottom);
          if (role) {
            await edit.setTrackRole(top.id, role).catch(() => {});
            await edit.setTrackRole(bottom.id, role).catch(() => {});
          }

          // 3. SAME MIDI on both layers.
          await edit.writeMidiClip(top.id, clip);
          await edit.writeMidiClip(bottom.id, clip);

          // 4. Copy each source kit sample onto its layer (exact sound; persist by
          // the NEW track's dbId — engineToDbIdRef isn't populated until reload).
          const copyDrumSound = async (newTrack: PluginTrackHandle, sourceDbId: string): Promise<string> => {
            if (!edit.getTrackSound) return 'default';
            const snap = await edit.getTrackSound(sourceDbId);
            if (!snap || snap.kind !== 'sample') return 'default';
            await edit.setTrackDrumKit(newTrack.id, { samplePath: snap.samplePath });
            await edit.setSceneData(scene, `track:${newTrack.dbId}:samplePath`, snap.samplePath).catch(() => {});
            return snap.label;
          };
          const originLabel = await copyDrumSound(top, origin.dbId);
          const targetLabel = await copyDrumSound(bottom, target.dbId);

          // 5. Crossfade volume automation (origin fades out, target fades in
          // across the loop; equal-power, crossover at the centered slider).
          await applyCrossfadeAutomation(top.id, bottom.id, mc.bars, mc.bpm, 0.5, panelMeter(mc), edit);

          // 6. Persist the pairing.
          const groupId = top.dbId;
          const originMeta: CrossfadeMeta = {
            groupId, slot: 'origin', partnerDbId: bottom.dbId, sourceTrackDbId: origin.dbId,
            sourceSceneId: fromSceneId, sourceName: origin.name, soundLabel: originLabel, sliderPos: 0.5,
          };
          const targetMeta: CrossfadeMeta = {
            groupId, slot: 'target', partnerDbId: top.dbId, sourceTrackDbId: target.dbId,
            sourceSceneId: toSceneId, sourceName: target.name, soundLabel: targetLabel, sliderPos: 0.5,
          };
          await edit.setSceneData(scene, `track:${top.dbId}:crossfade`, originMeta);
          await edit.setSceneData(scene, `track:${bottom.dbId}:crossfade`, targetMeta);
        }, runHost);

        await loadTracks(true);
        host.showToast('success', 'Crossfade created', `${origin.name} → ${target.name}`);
      } catch (err: unknown) {
        for (const h of [...created].reverse()) {
          try { await host.deleteTrack(h.id); } catch { /* best effort */ }
        }
        throw err instanceof Error ? err : new Error(String(err));
      } finally {
        setIsCreatingCrossfade(false);
      }
    },
    [host, activeSceneId, isConnected, isAuthenticated, tracks.length, sceneContext, availableRoles, applyCrossfadeAutomation, loadTracks],
  );

  // --- Create a fade (transition orphan) --------------------------------
  // A fade is a crossfade with one empty endpoint: ONE generated drum track that
  // fades in (target-only) or out (origin-only). The pattern is inpainted with
  // the source on the populated endpoint and ∅ on the other; the kit sample is
  // copied from the source; the gesture sets the volume-curve depth. LIFO rollback.
  const handleCreateFade = useCallback(
    async (selection: FadeSelection, direction: FadeDirection, gesture: FadeGesture, runHost: PluginHost = host): Promise<void> => {
      const scene = activeSceneId;
      const fromSceneId = sceneContext?.transitionFromSceneId ?? '';
      const toSceneId = sceneContext?.transitionToSceneId ?? '';
      if (!scene) throw new Error('No active scene.');
      if (!isConnected) throw new Error('Systems not connected.');
      if (!isAuthenticated) throw new Error('Please sign in to generate the fade.');
      if (tracks.length + fillMemberCountRef.current + 1 > MAX_TRACKS) throw new Error('Not enough track slots for a fade.');

      setIsCreatingFade(true);
      const created: PluginTrackHandle[] = [];
      try {
        const role = selection.role ?? '';
        const sourceSceneId = direction === 'out' ? fromSceneId : toSceneId;

        // 1. Inpaint with ONE empty endpoint (grow in / dissolve out), percussive.
        const mc = await host.getMusicalContext();
        const [srcMidi, srcKey] = await Promise.all([
          host.readImportableTrackMidi ? host.readImportableTrackMidi(selection.dbId) : Promise.resolve({ clips: [] }),
          host.getSceneKey ? host.getSceneKey(sourceSceneId) : Promise.resolve(null),
        ]);
        const srcNotes = srcMidi.clips[0]?.notes ?? [];
        const keyStr = srcKey ? `${srcKey.key} ${srcKey.mode}` : null;
        const userPrompt = buildCrossfadeInpaintPrompt({
          role,
          bars: mc.bars,
          originName: direction === 'out' ? selection.name : 'silence',
          targetName: direction === 'in' ? selection.name : 'silence',
          originKey: direction === 'out' ? keyStr : null,
          targetKey: direction === 'in' ? keyStr : null,
          originNotes: direction === 'out' ? srcNotes : [],
          targetNotes: direction === 'in' ? srcNotes : [],
          percussive: true,
        });
        const llm = await runHost.generateWithLLM({
          system: buildDrumSystemPrompt(availableRoles, panelMeter(mc)),
          user: userPrompt,
          responseFormat: 'json',
        });
        const parsed = parseLLMDrumResponse(llm.content);
        if (!parsed || parsed.notes.length === 0) {
          throw new Error('The fade generator returned no drum notes.');
        }
        // Drum MIDI: flatten pitch to 60; keep micro-timing (quantize:false).
        const flattened = parsed.notes.map((n) => ({ ...n, pitch: 60 }));
        const notes = await host.postProcessMidi(flattened, { quantize: false, removeOverlaps: true });
        const clip: MidiClipData = { startTime: 0, endTime: panelClipEndSeconds(mc), tempo: mc.bpm, notes };

        await inOneEdit(host, async (edit) => {
          // 2. Create ONE track (drum tracks have no synth; sampler below).
          const track = await edit.createTrack({ name: `drum-${Date.now()}-fade-${direction}` });
          created.push(track);
          if (role) await edit.setTrackRole(track.id, role).catch(() => {});

          // 3. MIDI.
          await edit.writeMidiClip(track.id, clip);

          // 4. Copy the source kit sample (persist by the NEW track's dbId).
          let soundLabel = 'default';
          if (edit.getTrackSound) {
            const snap = await edit.getTrackSound(selection.dbId);
            if (snap && snap.kind === 'sample') {
              await edit.setTrackDrumKit(track.id, { samplePath: snap.samplePath });
              await edit.setSceneData(scene, `track:${track.dbId}:samplePath`, snap.samplePath).catch(() => {});
              soundLabel = snap.label;
            }
          }

          // 5. One-sided volume curve (centered slider).
          await applyFadeAutomation(track.id, direction, mc.bars, mc.bpm, 0.5, gesture, panelMeter(mc), edit);
          appliedFadeAutomationRef.current.add(track.id);

          // 6. Persist the fade metadata.
          const meta: FadeMeta = {
            direction,
            gesture,
            sourceTrackDbId: selection.dbId,
            sourceSceneId,
            sourceName: selection.name,
            soundLabel,
            sliderPos: 0.5,
          };
          await edit.setSceneData(scene, `track:${track.dbId}:fade`, meta);
        }, runHost);

        await loadTracks(true);
        host.showToast('success', direction === 'in' ? 'Fade in created' : 'Fade out created', selection.name);
      } catch (err: unknown) {
        for (const h of [...created].reverse()) {
          try { await host.deleteTrack(h.id); } catch { /* best effort */ }
        }
        throw err instanceof Error ? err : new Error(String(err));
      } finally {
        setIsCreatingFade(false);
      }
    },
    [host, activeSceneId, isConnected, isAuthenticated, tracks.length, sceneContext, availableRoles, applyFadeAutomation, loadTracks],
  );

  // Compose flow intentionally omitted — see the header-content comment
  // below. Reinstate this callback once `host.composeScene` is plugin-aware
  // (drum tracks owned by drum-generator + drum sampler auto-loaded).

  // --- Export tracks as MIDI bundle -------------------------------------
  const [isExportingMidi, setIsExportingMidi] = useState(false);
  const handleExportMidi = useCallback(async (): Promise<void> => {
    if (isExportingMidi) return;
    setIsExportingMidi(true);
    try {
      const result = await host.exportTracksAsMidiBundle({
        defaultName: 'drum-tracks',
      });
      if (result.success) {
        // Both separators — the save-dialog path is native (backslashes on
        // Windows), unlike the posix-normalized library surfaces.
        const filename = result.filePath.split(/[\\/]/u).pop() || result.filePath;
        const skippedNote = result.skippedCount > 0
          ? ` (${result.skippedCount} empty track${result.skippedCount === 1 ? '' : 's'} skipped)`
          : '';
        host.showToast('success', 'MIDI exported', `${result.trackCount} track${result.trackCount === 1 ? '' : 's'} → ${filename}${skippedNote}`);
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
  }, [host, isExportingMidi]);

  // --- Push header content (+ Add button) to accordion header ---
  // Compose is intentionally NOT exposed in the drum panel yet. The host's
  // composeScene workflow (bulk-add-service.ts) hardcodes plugin ownership
  // to synth-generator, so a "Compose" click here would create synth tracks
  // loaded with Surge XT — not drum tracks routed through the sampler.
  // Restore the button once composeScene is plugin-aware (BulkAddRequest
  // carries pluginId + contract LLM is biased to drum-only roles when the
  // caller is drum-generator).
  const isBulkActive = !!(isComposing || placeholders.length > 0);
  const needsContract = !sceneContext?.hasContract;
  const xfFromId = sceneContext?.transitionFromSceneId ?? null;
  const xfToId = sceneContext?.transitionToSceneId ?? null;
  const canCrossfade =
    sceneContext?.sceneType === 'transition' && !!xfFromId && !!xfToId && !!host.listSceneFamilyTracks;
  // Leaving a transition scene drops back to the Tracks view (the toggle is hidden).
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
      .then(([a, b]) => { if (!cancelled) setTransitionSourceTotal(a.length + b.length); })
      .catch(() => { if (!cancelled) setTransitionSourceTotal(0); });
    return () => { cancelled = true; };
  }, [canCrossfade, xfFromId, xfToId, host]);
  // Tracks already turned into transitions: 2 sources per crossfade pair, 1 per fade.
  const transitionDone = crossfadePairsMeta.length * 2 + fadesMeta.length;
  useEffect(() => {
    if (!onHeaderContent) return;
    // Hide the "+ Add" button until SOME library is installed — the stock pack
    // OR at least one user-imported pack. In the no-library state the body
    // renders a CTA card and adding tracks would produce silent ones.
    if (packStatus !== 'current' && userPackCount === 0) {
      onHeaderContent(null);
      return () => { onHeaderContent(null); };
    }
    const addDisabled =
      needsContract ||
      !isConnected ||
      !activeSceneId ||
      tracks.length + fillMemberCountRef.current >= MAX_TRACKS ||
      isAddingTrack;

    onHeaderContent(
      <div className="flex gap-1 items-center">
        {tracks.length > 0 && (
          <span
            data-testid="drums-track-count-badge"
            title={`${tracks.length} drum ${tracks.length === 1 ? 'track' : 'tracks'}`}
            className="px-1.5 py-0.5 text-[10px] font-semibold leading-none rounded-full bg-sas-accent/20 text-sas-accent border border-sas-accent/40"
          >
            {tracks.length}
          </span>
        )}
        {(!canCrossfade || !designerView) && host.openSampleImportWizard && (
          <button
            data-testid="import-own-samples-drums-button"
            onClick={(e: React.MouseEvent) => {
              e.stopPropagation();
              host.openSampleImportWizard?.('drums');
            }}
            title="Import your own drum samples from a folder"
            className="px-2 py-0.5 text-[10px] font-medium rounded-sm border transition-colors bg-sas-panel-alt border-sas-border text-sas-muted hover:border-sas-accent hover:text-sas-accent"
          >
            Import Samples
          </button>
        )}
        {(!canCrossfade || !designerView) && host.listImportableTracks && (
          <button
            data-testid="import-from-scene-drums-button"
            onClick={(e: React.MouseEvent) => {
              e.stopPropagation();
              onExpandSelf?.();
              setImportOpen(true);
            }}
            disabled={!activeSceneId}
            className={`px-2 py-0.5 text-[10px] font-medium rounded-sm border transition-colors ${
              !activeSceneId
                ? 'bg-sas-panel border-sas-border text-sas-muted/50 cursor-not-allowed'
                : 'bg-sas-panel-alt border-sas-border text-sas-muted hover:border-sas-accent hover:text-sas-accent'
            }`}
          >
            Import Track
          </button>
        )}
        {(!canCrossfade || !designerView) && (
          <button
            data-testid="add-drum-track-button"
            onClick={(e: React.MouseEvent) => {
              e.stopPropagation();
              if (needsContract) { onOpenContract?.(); return; }
              handleAddTrack();
            }}
            className={`px-2 py-0.5 text-[10px] font-medium rounded-sm border transition-colors ${
              addDisabled
                ? 'bg-sas-panel border-sas-border text-sas-muted/50 cursor-not-allowed'
                : 'bg-sas-accent/10 border-sas-accent/30 text-sas-accent hover:bg-sas-accent/20'
            }`}
          >
            Add Track
          </button>
        )}
        {canCrossfade && (
          <button
            data-testid="drums-view-toggle"
            onClick={(e: React.MouseEvent) => {
              e.stopPropagation();
              if (!designerView) {
                if (needsContract) { onOpenContract?.(); return; }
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
      </div>
    );
    return () => { onHeaderContent(null); };
  }, [onHeaderContent, sceneContext, isConnected, isAddingTrack, packStatus,
      userPackCount, needsContract, activeSceneId, tracks.length, handleAddTrack,
      onOpenContract, host, canCrossfade, designerView,
      transitionDone, transitionSourceTotal, onExpandSelf]);

  useEffect(() => {
    if (!onLoading) return;
    const anyGenerating = tracks.some((t: DrumTrackState) => t.isGenerating);
    onLoading(isLoadingTracks || anyGenerating || isBulkActive);
    return () => { onLoading(false); };
  }, [onLoading, isLoadingTracks, tracks, isBulkActive]);

  // --- Delete track -----------------------------------------------------
  const generationStops = useGenerationStops(host);
  const createWaits = useCreationWaits(host);
  const handleDeleteTrack = useCallback(async (trackId: string): Promise<void> => {
    const edit = host.asOneUndoStep?.() ?? host; // one deletion is one Undo step
    generationStops.stop(trackId);
    try {
      const wasHat = hatArticulationForRole(roleByEngineIdRef.current.get(trackId)) !== null;
      const wasTom = tomDepthForRole(roleByEngineIdRef.current.get(trackId)) !== null;
      await edit.deleteTrack(trackId);
      const dbId = engineToDbIdRef.current.get(trackId) ?? trackId;
      promptDrafts.forget(dbId);
      if (activeSceneId) {
        await edit.deleteSceneData(activeSceneId, `track:${dbId}:prompt`);
        // Drop any legacy subRole row left over from pre-Phase 0.8 tracks.
        await edit.deleteSceneData(activeSceneId, `track:${dbId}:subRole`).catch(() => {});
        await edit.deleteSceneData(activeSceneId, `track:${dbId}:samplePath`);
        // Hat interplay: drop the authored source, then re-resolve — deleting
        // an open-hat track is what RESTORES the closed hits it suppressed.
        await edit.deleteSceneData(activeSceneId, `track:${dbId}:hatSource`).catch(() => {});
        // Tom interplay: same restore-on-delete contract as hats.
        await edit.deleteSceneData(activeSceneId, `track:${dbId}:tomSource`).catch(() => {});
      }
      setTracks(prev => prev.filter(t => t.handle.id !== trackId));
      if (wasHat) void runHatInterplay();
      if (wasTom) void runTomInterplay();
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Unknown error';
      host.showToast('error', 'Failed to delete track', msg);
    }
  }, [host, activeSceneId, runHatInterplay, runTomInterplay, promptDrafts, generationStops]);

  // --- Drum fills: generate / regenerate / delete -----------------------
  // Take-it-or-leave-it: a fill is kept, regenerated whole (optional
  // prompt), or deleted. No per-member control surface by design.
  const grooveSourceTracks = useCallback((): FillSourceTrack[] =>
    tracks
      .filter(t => t.role)
      .map(t => ({
        dbId: t.handle.dbId,
        engineTrackId: t.handle.id,
        role: t.role,
        samplePath: t.samplePath,
      })),
    [tracks]);

  const buildFillContext = useCallback(async (prompt: string | null): Promise<MaterializeFillContext> => {
    if (!activeSceneId) throw new Error('No active scene');
    const mc = await host.getMusicalContext();
    // Pin the whole groove as budget-exempt reference — the fill answers it.
    const pinTrackDbIds = tracks.filter(t => t.hasMidi).map(t => t.handle.dbId);
    const genCtx = await host.getGenerationContext(
      undefined,
      pinTrackDbIds.length > 0 ? { pinTrackDbIds } : undefined,
    );
    const sceneData = await host.getAllSceneData(activeSceneId) as Record<string, unknown>;
    return {
      sceneId: activeSceneId,
      mc,
      grooveTracks: grooveSourceTracks(),
      concurrentBlock: formatConcurrentTracks(genCtx),
      existingFills: parseFills(sceneData),
      prompt,
      currentTrackCount: tracks.length + fillMemberCountRef.current,
      maxTracks: MAX_TRACKS,
    };
  }, [host, activeSceneId, tracks, grooveSourceTracks]);

  // Re-apply the unit grouping over ALL fills (idempotent; a lone fill stays
  // ungrouped and simply plays every loop).
  const regroupFillsFromScene = useCallback(async (): Promise<void> => {
    if (!activeSceneId) return;
    const sceneData = await host.getAllSceneData(activeSceneId) as Record<string, unknown>;
    const parsed = parseFills(sceneData);
    const handles = await host.getPluginTracks();
    const engineByDb = new Map(handles.map(h => [h.dbId, h.id]));
    await regroupAllFills(host, parsed.map(f => ({
      memberEngineIds: f.members
        .map(m => engineByDb.get(m.dbId))
        .filter((id): id is string => typeof id === 'string'),
    })));
  }, [host, activeSceneId]);

  const handleGenerateFills = useCallback(async (count: number, prompt: string | null): Promise<void> => {
    if (!activeSceneId || isAddingFill) return;
    if (!isAuthenticated) {
      host.showToast('warning', 'Sign In Required', 'Please sign in to generate fills');
      return;
    }
    if (creationWaits(host)) {
      host.showToast('info', CREATION_WAITS);
      return;
    }
    setIsAddingFill(true);
    const release = holdCreation(host); // for all of the fills, also between two of them
    try {
      let generated = 0;
      for (let i = 0; i < count; i++) {
        const run = generationStops.begin('fills', 'panel');
        try {
          // Context rebuilt per fill: existingFills grows, so each call's
          // variety block sees the fills generated before it.
          const ctx = await buildFillContext(prompt);
          await generateAndMaterializeFill(run.host, ctx);
          generated += 1;
        } catch (err) {
          if (run.wasStopped(err)) break;
          const msg = err instanceof Error ? err.message : String(err);
          host.showToast('error', 'Fill generation failed', msg);
          // Out of track slots — no point retrying; earlier fills stand.
          if (err instanceof FillGenerationError && err.noRoom) break;
        } finally {
          run.end();
        }
        if (run.stopAsked()) break;
      }
      if (generated > 0) {
        try {
          await regroupFillsFromScene();
        } catch (err) {
          // The fills exist and must be shown; say that they are not grouped.
          host.showToast('warning', 'Fills are not grouped', err instanceof Error ? err.message : String(err));
        }
        await loadTracks(true);
        host.showToast('success', generated === 1 ? 'Fill generated' : `${generated} fills generated`);
      }
    } finally {
      release();
      setIsAddingFill(false);
    }
  }, [host, activeSceneId, isAddingFill, isAuthenticated, buildFillContext, regroupFillsFromScene, loadTracks, generationStops]);

  const handleRegenerateFill = useCallback(async (fillId: string, prompt: string | null): Promise<void> => {
    if (!activeSceneId) return;
    if (creationWaits(host)) {
      host.showToast('info', CREATION_WAITS);
      return;
    }
    setFills(prev => prev.map(f => (f.fillId === fillId ? { ...f, busy: true, generating: true } : f)));
    const run = generationStops.begin(`fill:${fillId}`, 'panel');
    try {
      const ctx = await buildFillContext(prompt);
      const parsed = ctx.existingFills.find(f => f.fillId === fillId);
      if (!parsed) throw new Error('Fill no longer exists — reload the scene');
      const handles = await host.getPluginTracks();
      const engineByDb = new Map(handles.map(h => [h.dbId, h.id]));
      await regenerateFill(run.host, ctx, parsed, engineByDb, run.commit);
      await regroupFillsFromScene();
      await loadTracks(true);
      host.showToast('success', 'Fill regenerated');
    } catch (err) {
      if (!run.wasStopped(err)) host.showToast('error', 'Fill regeneration failed', err instanceof Error ? err.message : String(err));
      setFills(prev => prev.map(f => (f.fillId === fillId ? { ...f, busy: false, generating: false } : f)));
    } finally {
      run.end();
    }
  }, [host, activeSceneId, buildFillContext, regroupFillsFromScene, loadTracks, generationStops]);

  const handleDeleteFill = useCallback(async (fill: FillRowState): Promise<void> => {
    if (!activeSceneId) return;
    setFills(prev => prev.map(f => (f.fillId === fill.fillId ? { ...f, busy: true } : f)));
    try {
      await deleteFill(
        host,
        activeSceneId,
        fill.members.map(m => ({ dbId: m.handle.dbId, engineTrackId: m.handle.id })),
      );
      await loadTracks(true);
    } catch (err) {
      host.showToast('error', 'Failed to delete fill', err instanceof Error ? err.message : String(err));
      setFills(prev => prev.map(f => (f.fillId === fill.fillId ? { ...f, busy: false } : f)));
    }
  }, [host, activeSceneId, loadTracks]);

  // Fill ● indicators ride the engine's own trackStateChanged push — the
  // turn of a fill changes without any mutations broadcast
  // (deliberate; see alt-track-playback-service).
  useEffect(() => {
    if (typeof host.onTrackStateChange !== 'function') return;
    const unsubscribe = host.onTrackStateChange((trackId, state) => {
      setFills(prev => {
        let changed = false;
        const next = prev.map(f => {
          const idx = f.members.findIndex(m => m.handle.id === trackId);
          if (idx === -1 || (f.members[idx].muted === state.muted && f.members[idx].waiting === state.waiting)) return f;
          changed = true;
          const members = [...f.members];
          members[idx] = { ...members[idx], muted: state.muted, waiting: state.waiting };
          return { ...f, members };
        });
        return changed ? next : prev;
      });
    });
    return unsubscribe;
  }, [host]);

  // --- Crossfade group controls -----------------------------------------
  // Mute/solo act on BOTH layers together; per-layer volume/pan reuse the normal
  // handlers (members are normal tracks in `tracks`). Delete removes the whole
  // pair + its scene-data keys (crossfade + samplePath).
  const handleCrossfadeMute = useCallback((pair: ResolvedCrossfadePair): void => {
    const ids = [pair.origin.handle.id, pair.target.handle.id];
    const next = !pair.origin.runtimeState.muted;
    const show = (on: boolean): void => setTracks(prev => prev.map(t => (ids.includes(t.handle.id) ? { ...t, runtimeState: { ...t.runtimeState, muted: on } } : t)));
    show(next);
    // Refused for one of them: both are as they were, and so is the button.
    void Promise.all(ids.map((id) => host.setTrackMute(id, next))).catch(() => {
      show(!next);
      for (const id of ids) host.setTrackMute(id, !next).catch(() => {});
    });
  }, [host]);

  const handleCrossfadeSolo = useCallback((pair: ResolvedCrossfadePair): void => {
    const ids = [pair.origin.handle.id, pair.target.handle.id];
    const next = !pair.origin.runtimeState.solo;
    const show = (on: boolean): void => setTracks(prev => prev.map(t => (ids.includes(t.handle.id) ? { ...t, runtimeState: { ...t.runtimeState, solo: on } } : t)));
    show(next);
    // Refused for one of them: both are as they were, and so is the button.
    void Promise.all(ids.map((id) => host.setTrackSolo(id, next))).catch(() => {
      show(!next);
      for (const id of ids) host.setTrackSolo(id, !next).catch(() => {});
    });
  }, [host]);

  const handleCrossfadeDelete = useCallback(async (pair: ResolvedCrossfadePair): Promise<void> => {
    const edit = host.asOneUndoStep?.() ?? host; // one deletion is one Undo step
    try {
      for (const member of [pair.origin, pair.target]) {
        await edit.deleteTrack(member.handle.id);
        if (activeSceneId) {
          await edit.deleteSceneData(activeSceneId, `track:${member.handle.dbId}:crossfade`);
          await edit.deleteSceneData(activeSceneId, `track:${member.handle.dbId}:samplePath`).catch(() => {});
        }
      }
      setCrossfadePairsMeta(prev => prev.filter(p => p.groupId !== pair.groupId));
      setTracks(prev => prev.filter(t => t.handle.id !== pair.origin.handle.id && t.handle.id !== pair.target.handle.id));
      host.showToast('success', 'Crossfade removed');
    } catch (err: unknown) {
      host.showToast('error', 'Failed to delete crossfade', err instanceof Error ? err.message : String(err));
    }
  }, [host, activeSceneId]);

  // Drag the crossfade fader: optimistic UI now, debounced engine apply + persist
  // of sliderPos (recomputes the equal-power curves at the new crossover point).
  const crossfadeSliderTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const handleCrossfadeSlider = useCallback((pair: ResolvedCrossfadePair, pos: number): void => {
    const edit = host.asOneUndoStep?.() ?? host; // one press is one Undo step
    setCrossfadePairsMeta(prev => prev.map(p => (p.groupId === pair.groupId ? { ...p, sliderPos: pos } : p)));
    if (crossfadeSliderTimers.current[pair.groupId]) clearTimeout(crossfadeSliderTimers.current[pair.groupId]);
    crossfadeSliderTimers.current[pair.groupId] = setTimeout(() => {
      void (async () => {
        const mc = await host.getMusicalContext();
        await applyCrossfadeAutomation(pair.origin.handle.id, pair.target.handle.id, mc.bars, mc.bpm, pos, panelMeter(mc), edit).catch(() => {});
        if (activeSceneId) {
          const sceneData = (await host.getAllSceneData(activeSceneId)) as Record<string, unknown>;
          for (const dbId of [pair.originDbId, pair.targetDbId]) {
            const meta = asCrossfadeMeta(sceneData[`track:${dbId}:crossfade`]);
            if (meta) edit.setSceneData(activeSceneId, `track:${dbId}:crossfade`, { ...meta, sliderPos: pos }).catch(() => {});
          }
        }
      })();
    }, 200);
  }, [host, activeSceneId, applyCrossfadeAutomation]);

  // --- Fade controls ----------------------------------------------------
  // A fade is a single normal track, so mute/solo/volume/pan reuse the normal
  // per-track handlers. Delete removes the track + its scene-data (fade + samplePath).
  const handleFadeDelete = useCallback(async (fade: ResolvedFade): Promise<void> => {
    const edit = host.asOneUndoStep?.() ?? host; // one deletion is one Undo step
    try {
      await edit.deleteTrack(fade.track.handle.id);
      if (activeSceneId) {
        await edit.deleteSceneData(activeSceneId, `track:${fade.dbId}:fade`);
        await edit.deleteSceneData(activeSceneId, `track:${fade.dbId}:samplePath`).catch(() => {});
      }
      setFadesMeta(prev => prev.filter(f => f.dbId !== fade.dbId));
      setTracks(prev => prev.filter(t => t.handle.id !== fade.track.handle.id));
      host.showToast('success', 'Fade removed');
    } catch (err: unknown) {
      host.showToast('error', 'Failed to delete fade', err instanceof Error ? err.message : String(err));
    }
  }, [host, activeSceneId]);

  const fadeSliderTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const handleFadeSlider = useCallback((fade: ResolvedFade, pos: number): void => {
    const edit = host.asOneUndoStep?.() ?? host; // one press is one Undo step
    setFadesMeta(prev => prev.map(f => (f.dbId === fade.dbId ? { ...f, meta: { ...f.meta, sliderPos: pos } } : f)));
    if (fadeSliderTimers.current[fade.dbId]) clearTimeout(fadeSliderTimers.current[fade.dbId]);
    fadeSliderTimers.current[fade.dbId] = setTimeout(() => {
      void (async () => {
        const mc = await host.getMusicalContext();
        await applyFadeAutomation(fade.track.handle.id, fade.meta.direction, mc.bars, mc.bpm, pos, fade.meta.gesture, panelMeter(mc), edit).catch(() => {});
        if (activeSceneId) {
          const sceneData = (await host.getAllSceneData(activeSceneId)) as Record<string, unknown>;
          const meta = asFadeMeta(sceneData[`track:${fade.dbId}:fade`]);
          if (meta) edit.setSceneData(activeSceneId, `track:${fade.dbId}:fade`, { ...meta, sliderPos: pos }).catch(() => {});
        }
      })();
    }, 200);
  }, [host, activeSceneId, applyFadeAutomation]);

  // --- Update prompt (debounced save) -----------------------------------
  const handlePromptChange = useCallback((trackId: string, prompt: string): void => {
    setTracks(prev => prev.map(t =>
      t.handle.id === trackId ? { ...t, prompt } : t
    ));
    if (activeSceneId) promptDrafts.type(activeSceneId, engineToDbIdRef.current.get(trackId) ?? trackId, prompt);
  }, [activeSceneId, promptDrafts]);

  // --- Generate drum-pattern MIDI ---------------------------------------
  const handleGenerate = useCallback(async (trackId: string): Promise<void> => {
    const track = tracks.find(t => t.handle.id === trackId);
    if (!track || !track.prompt.trim()) return;
    if (!isAuthenticated) {
      host.showToast('warning', 'Sign In Required', 'Please sign in to generate MIDI');
      return;
    }
    if (creationWaits(host)) {
      host.showToast('info', CREATION_WAITS);
      return;
    }

    setTracks(prev => prev.map(t =>
      t.handle.id === trackId ? { ...t, isGenerating: true, error: null, generationProgress: 0 } : t
    ));

    const run = generationStops.begin(trackId);
    try {
      const musicalContext = await run.host.getMusicalContext();
      // Pin every sibling drum layer as a budget-exempt REFERENCE track.
      // The generation-context budget drops whole low-priority drum tracks
      // first in busy scenes — exactly the siblings (e.g. the other toms)
      // this pattern must interlock with. Panel tracks ARE the drum family,
      // so pinning them all is precise, and drum clips are small (tens of
      // notes against the 1000-note budget).
      const pinTrackDbIds = tracks
        .filter(t => t.handle.id !== trackId && t.hasMidi)
        .map(t => engineToDbIdRef.current.get(t.handle.id) ?? t.handle.id);
      const generationContext = await run.host.getGenerationContext(
        trackId,
        pinTrackDbIds.length > 0 ? { pinTrackDbIds } : undefined,
      );

      // formatConcurrentTracks returns '' when no other tracks exist —
      // skip the heading entirely in that case rather than emitting
      // "(none yet)" noise into every solo-track generation.
      const concurrentBlock = formatConcurrentTracks(generationContext);

      // Regenerate knows the track's kit role and states it (the interplay
      // rules only bite when the model knows which layer it is writing);
      // a fresh track leaves the role as the LLM's choice.
      const userPrompt = buildDrumUserPrompt({
        concurrentBlock,
        userRequest: track.prompt,
        targetRole: track.role || null,
      });

      const llmResult = await run.host.generateWithLLM({
        // Phase 0.8: roles are FS-discovered now. Pass the live list so the
        // LLM picks from real on-disk folder names (e.g. "kick", "hat-closed")
        // instead of the old grouped taxonomy ("kicks", "hats", ...).
        // P8a: the scene meter reshapes the rhythm-idiom lines (4/4 = legacy).
        system: buildDrumSystemPrompt(availableRoles, panelMeter(musicalContext)),
        user: userPrompt,
        responseFormat: 'json',
      });

      const parsed = parseLLMDrumResponse(llmResult.content);
      if (!parsed || parsed.notes.length === 0) {
        throw new Error('LLM returned no valid drum notes');
      }

      // Pitch normalization: the legacy sampler pitch-shifts the
      // loaded sample by `hz(incomingNote) / hz(keyNote)` per voice
      // in the legacy engine. The sampler is configured
      // with keyNote=60 so the sample only plays at its native pitch
      // when the incoming note is 60. The LLM tends to emit GM-ish
      // drum pitches (36 kick, 38 snare, 42 closed hat) — which would
      // play the sample 1-2 octaves below its native pitch. The plan's
      // intent is "MIDI pitch is ignored", which we enforce here by
      // flattening every note to 60. Velocity + start-time + duration
      // (the parts that carry the LLM's musical intent) are untouched.
      const flattenedNotes = parsed.notes.map(n => ({ ...n, pitch: 60 }));

      // Keep removeOverlaps (avoids audible double-triggers on the same
      // sample), but DO NOT quantize — the LLM's micro-timing IS the
      // groove for drum patterns. quantize default is 1/16 @ 75%, which
      // would flatten ghost notes and intentional pushes.
      const processedNotes = await run.host.postProcessMidi(flattenedNotes, {
        quantize: false,
        removeOverlaps: true,
      });

      const clipData: MidiClipData = {
        startTime: 0,
        endTime: panelClipEndSeconds(musicalContext),
        tempo: musicalContext.bpm,
        notes: processedNotes,
      };
      await run.host.writeMidiClip(trackId, clipData);

      const genDbId = engineToDbIdRef.current.get(trackId) ?? track.handle.dbId;
      // Validate the LLM-emitted role against the live FS-discovered list
      // (Phase 0.8). Fall back to current track role if the LLM hallucinated;
      // last-resort fallback to the first available role if both are empty.
      const fallbackRole = track.role || availableRoles[0] || '';
      const newRole = (parsed.role && availableRoles.includes(parsed.role)) ? parsed.role : fallbackRole;

      if (activeSceneId && newRole) {
        run.host.setSceneData(activeSceneId, `track:${genDbId}:role`, newRole).catch(() => {});
      }
      if (newRole && newRole !== track.role) {
        try {
          await run.host.setTrackRole(trackId, newRole);
        } catch (err) {
          console.warn('[DrumGeneratorPanel] setTrackRole failed:', err);
        }
      }

      // Pick a sample and load the drum sampler on initial generation (when the
      // track has no MIDI or no sample yet) or when a prompt edit changed the
      // track's drum role. When pressing Create -> Regenerate on a track that
      // already has MIDI, a loaded sample, and the same role, preserve the
      // existing drum sample so Create regenerates MIDI without swapping the
      // user's chosen sound (use Shuffle to change the sample while keeping MIDI).
      const preserveExistingSound =
        Boolean(track.hasMidi) &&
        Boolean(track.samplePath) &&
        (!newRole || !track.role || newRole === track.role);
      let newSamplePath = track.samplePath;
      let soundProblem: string | null = null;
      const currentExclude: ReadonlySet<string> = track.samplePath
        ? new Set<string>([track.samplePath])
        : new Set<string>();
      if (!track.instrumentPluginId && newRole && !preserveExistingSound) {
        const picked = await kitResolver.pick(newRole, currentExclude);
        if (picked) {
          try {
            await soundEdits.run(genDbId, () => run.host.setTrackDrumKit(trackId, { samplePath: picked }));
            newSamplePath = picked;
            // Fills borrowing this track's sound follow the fresh pick.
            if (activeSceneId) {
              soundEdits.run(genDbId, () => run.host.setSceneData(activeSceneId, `track:${genDbId}:samplePath`, picked)).catch(() => {});
              void applyFillSoundFollow(run.host, activeSceneId, genDbId, picked);
            }
          } catch (err) {
            soundProblem = err instanceof Error ? err.message : String(err);
          }
        } else if (!track.samplePath) {
          soundProblem = `There is no sample for "${newRole}"`;
        }
      }

      // Hat interplay: a hat generation writes this track's AUTHORED source and
      // re-resolves the whole group — an open pattern suppresses colliding
      // closed hits, open ring lengths are computed to the next hat hit.
      // Sibling rows sync inside runHatInterplay; THIS row's editor seeds from
      // its own resolved projection. Regenerating never mutates sibling
      // sources, so repeated generations accumulate no loss.
      let displayNotes = processedNotes;
      const wasHat = hatArticulationForRole(track.role) !== null;
      const isHat = hatArticulationForRole(newRole) !== null;
      if (activeSceneId && !isTransitionScene && (isHat || wasHat)) {
        if (isHat) {
          const source: HatSourceData = { version: 1, notes: processedNotes, updatedAt: Date.now() };
          await run.host.setSceneData(activeSceneId, hatSourceKey(genDbId), source).catch(() => {});
        } else {
          // Re-roled away from hats — drop the stale authored source.
          await run.host.deleteSceneData(activeSceneId, hatSourceKey(genDbId)).catch(() => {});
        }
        const outcome = await runHatInterplay(musicalContext, run.host);
        const mine = outcome?.members.find(m => m.trackId === trackId);
        if (mine) displayNotes = mine.notes;
      }

      // Tom interplay — same source/projection contract as the hat block. A
      // track has exactly one role, so at most one of the two blocks adopts
      // this row's resolved notes; a cross-group re-role (hat→tom or tom→hat)
      // fires both blocks and each cleans/persists its own source key.
      const wasTom = tomDepthForRole(track.role) !== null;
      const isTom = tomDepthForRole(newRole) !== null;
      if (activeSceneId && !isTransitionScene && (isTom || wasTom)) {
        if (isTom) {
          const source: TomSourceData = { version: 1, notes: processedNotes, updatedAt: Date.now() };
          await run.host.setSceneData(activeSceneId, tomSourceKey(genDbId), source).catch(() => {});
        } else {
          // Re-roled away from toms — drop the stale authored source.
          await run.host.deleteSceneData(activeSceneId, tomSourceKey(genDbId)).catch(() => {});
        }
        const tomOutcome = await runTomInterplay(musicalContext, run.host);
        const mineTom = tomOutcome?.members.find(m => m.trackId === trackId);
        if (mineTom) displayNotes = mineTom.notes;
      }

      // Fresh generation or role change begins a fresh shuffle cycle; same-role
      // MIDI regeneration preserves the existing sample and shuffle history.
      const freshHistory = preserveExistingSound
        ? track.shuffleHistory
        : (newSamplePath ? new Set<string>([newSamplePath]) : new Set<string>());

      setTracks(prev => prev.map(t =>
        t.handle.id === trackId
          ? {
              ...t, isGenerating: false, error: null, role: newRole, samplePath: newSamplePath,
              hasMidi: true, generationProgress: 0, shuffleHistory: freshHistory,
              // Seed the piano-roll's editable copy from the just-generated notes
              // (flattened to pitch 60 like all drum MIDI; hat tracks show their
              // interplay-RESOLVED projection). The Edit tab opens with no
              // round-trip and won't clobber these.
              editNotes: displayNotes, editBars: musicalContext.bars, editBpm: musicalContext.bpm,
              editBeatsPerBar: panelQuarterNotesPerBar(musicalContext),
            }
          : t
      ));
      editLoadStartedRef.current.add(trackId);
      if (!preserveExistingSound) {
        // Initial generation or role change sets a fresh sound-history baseline.
        soundHistory.clear(trackId);
        if (newSamplePath) {
          soundHistory.record(trackId, newSamplePath, sampleNameForDisplay(newSamplePath));
        }
      }
      if (soundProblem) host.showToast('warning', 'The pattern has no new sound', soundProblem);
      else host.showToast('success', 'Drum pattern generated');
    } catch (error: unknown) {
      const msg = run.wasStopped(error) ? null : error instanceof Error ? error.message : 'Generation failed';
      setTracks(prev => prev.map(t =>
        t.handle.id === trackId ? { ...t, isGenerating: false, error: msg, generationProgress: 0 } : t
      ));
      if (msg !== null) host.showToast('error', 'Generation failed', msg);
    } finally {
      run.end();
    }
  }, [host, tracks, isAuthenticated, activeSceneId, availableRoles, kitResolver, soundHistory, isTransitionScene, runHatInterplay, runTomInterplay, soundEdits, generationStops]);

  // --- Mute/Solo/Volume/Pan -----------------------------------------------
  const handleMuteToggle = useCallback((trackId: string): void => {
    const track = tracks.find(t => t.handle.id === trackId);
    if (!track) return;
    const newMuted = !track.runtimeState.muted;
    setTracks(prev => prev.map(t =>
      t.handle.id === trackId ? { ...t, runtimeState: { ...t.runtimeState, muted: newMuted } } : t
    ));
    host.setTrackMute(trackId, newMuted).catch(() => {
      setTracks(prev => prev.map(t =>
        t.handle.id === trackId ? { ...t, runtimeState: { ...t.runtimeState, muted: !newMuted } } : t
      ));
    });
  }, [host, tracks]);

  const handleSoloToggle = useCallback((trackId: string): void => {
    const track = tracks.find(t => t.handle.id === trackId);
    if (!track) return;
    const newSolo = !track.runtimeState.solo;
    setTracks(prev => prev.map(t =>
      t.handle.id === trackId ? { ...t, runtimeState: { ...t.runtimeState, solo: newSolo } } : t
    ));
    host.setTrackSolo(trackId, newSolo).catch(() => {
      setTracks(prev => prev.map(t =>
        t.handle.id === trackId ? { ...t, runtimeState: { ...t.runtimeState, solo: !newSolo } } : t
      ));
    });
  }, [host, tracks]);

  const handleVolumeChange = useCallback((trackId: string, volume: number): void => {
    setTracks(prev => prev.map(t =>
      t.handle.id === trackId ? { ...t, runtimeState: { ...t.runtimeState, volume } } : t
    ));
    host.setTrackVolume(trackId, volume).catch(() => {});
  }, [host]);

  const handlePanChange = useCallback((trackId: string, pan: number): void => {
    setTracks(prev => prev.map(t =>
      t.handle.id === trackId ? { ...t, runtimeState: { ...t.runtimeState, pan } } : t
    ));
    host.setTrackPan(trackId, pan).catch(() => {});
  }, [host]);

  // The ▾ button opens the unified drawer to a non-FX tab (History for drums),
  // or closes it if it's already showing one.
  const handleToggleDrawer = useCallback((trackId: string): void => {
    setTracks(prev => prev.map(t => {
      if (t.handle.id !== trackId) return t;
      const onSound = t.drawerOpen && t.drawerTab !== 'fx';
      return { ...t, drawerOpen: !onSound, drawerTab: 'history', editorStage: false };
    }));
  }, []);

  const closeDrawer = useCallback((trackId: string): void => {
    setTracks(prev => prev.map(t => (t.handle.id === trackId ? { ...t, drawerOpen: false, editorStage: false } : t)));
  }, []);

  // --- Shuffle: cycle through every sample in the role before repeating ---
  // Each track maintains a per-track shuffleHistory Set of already-used
  // sample paths. We pass it to kitResolver.pick as the excludePaths; when
  // the filtered pool is empty (== all samples used), we reset the history
  // and pick again. After a successful pick we add the new path to the
  // (fresh-or-existing) history and store it on the track.
  const handleShuffle = useCallback(async (trackId: string): Promise<void> => {
    const track = tracks.find(t => t.handle.id === trackId);
    if (!track) return;
    const role = track.role;
    if (!role) {
      host.showToast('warning', 'Shuffle skipped', 'Generate first to set the role');
      return;
    }
    try {
      const next = await pickNextSample(kitResolver, role, track.shuffleHistory, track.samplePath);
      if (!next) {
        host.showToast('warning', 'Shuffle skipped', 'No other samples available for this role');
        return;
      }
      const { picked, tried: nextHistory } = next;

      const dbId = engineToDbIdRef.current.get(trackId) ?? trackId;
      await soundEdits.run(dbId, () => host.setTrackDrumKit(trackId, { samplePath: picked }));
      // Fills borrowing this track's sound follow the shuffle.
      if (activeSceneId) {
        soundEdits.run(dbId, () => host.setSceneData(activeSceneId, `track:${dbId}:samplePath`, picked)).catch(() => {});
        void applyFillSoundFollow(host, activeSceneId, dbId, picked);
      }
      setTracks(prev => prev.map(t =>
        t.handle.id === trackId ? { ...t, samplePath: picked, shuffleHistory: nextHistory } : t
      ));
      // Record the new sound so the ↩ back-arrow + History tab can return to it.
      soundHistory.record(trackId, picked, sampleNameForDisplay(picked));
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Shuffle failed';
      host.showToast('error', 'Shuffle failed', msg);
    }
  }, [host, tracks, activeSceneId, kitResolver, soundHistory, soundEdits]);

  // --- Duplicate track --------------------------------------------------
  const handleCopy = useCallback(async (trackId: string): Promise<void> => {
    try {
      const newHandle = await host.duplicateTrack(trackId);
      // Hat interplay: a duplicated hat track's clip holds the RESOLVED
      // projection — copy the authored source too (else the duplicate's lazy
      // capture would adopt the projection as its pattern), then re-resolve.
      const srcDbId = engineToDbIdRef.current.get(trackId);
      const isHat = hatArticulationForRole(roleByEngineIdRef.current.get(trackId)) !== null;
      if (activeSceneId && srcDbId && isHat) {
        const source = await host
          .getSceneData<HatSourceData>(activeSceneId, hatSourceKey(srcDbId))
          .catch(() => null);
        if (source) {
          await host.setSceneData(activeSceneId, hatSourceKey(newHandle.dbId), source).catch(() => {});
        }
      }
      // Tom interplay: same copy-the-source contract — the duplicate's clip
      // holds the resolved projection, so without this the lazy capture would
      // adopt the projection (minus suppressed hits) as its authored pattern.
      const isTom = tomDepthForRole(roleByEngineIdRef.current.get(trackId)) !== null;
      if (activeSceneId && srcDbId && isTom) {
        const source = await host
          .getSceneData<TomSourceData>(activeSceneId, tomSourceKey(srcDbId))
          .catch(() => null);
        if (source) {
          await host.setSceneData(activeSceneId, tomSourceKey(newHandle.dbId), source).catch(() => {});
        }
      }
      await loadTracks();
      if (isHat) void runHatInterplay();
      if (isTom) void runTomInterplay();
      host.showToast('success', 'Track duplicated', newHandle.name);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Copy failed';
      host.showToast('error', 'Copy failed', msg);
    }
  }, [host, activeSceneId, loadTracks, runHatInterplay, runTomInterplay]);

  // --- FX Operations ----------------------------------------------------
  // Built-in FX were removed in SDK 3.0.0 — the FX tab now shows
  // only the 3rd-party section, driven entirely by the externalFxHost prop.
  const toggleFxDrawer = useCallback((trackId: string): void => {
    setTracks(prev => prev.map(t => {
      if (t.handle.id !== trackId) return t;
      const onFx = t.drawerOpen && t.drawerTab === 'fx';
      return { ...t, drawerOpen: !onFx, drawerTab: 'fx', editorStage: false };
    }));
  }, []);

  // --- Piano-roll edit (load on first open, debounced save) ---
  // Lazily fetch the track's current MIDI the first time the Edit tab opens.
  // Reads LIVE engine state via host.readMidiNotes (optional method — older
  // hosts simply get an empty editor). bars/bpm come from the musical context
  // so the grid + save span match the scene.
  const loadEditNotes = useCallback(async (trackId: string): Promise<void> => {
    try {
      const mc = await host.getMusicalContext();
      let notes: PluginMidiNote[] = [];
      if (typeof host.readMidiNotes === 'function') {
        const result = await host.readMidiNotes(trackId);
        notes = result.clips[0]?.notes ?? [];
      }
      setTracks(prev => prev.map(t =>
        t.handle.id === trackId
          ? { ...t, editNotes: notes, editBars: mc.bars, editBpm: mc.bpm, editBeatsPerBar: panelQuarterNotesPerBar(mc) }
          : t
      ));
    } catch (err: unknown) {
      console.warn('[DrumGeneratorPanel] Failed to load MIDI for editing:', err);
    }
  }, [host]);

  // Every piano-roll edit: optimistic state update + debounced persist. Reads
  // bars/bpm inside the timeout (not from track state) so the callback stays
  // stable on [host] and we never write a stale span. Empty clip → clearMidi
  // (writeMidiClip throws INVALID_MIDI on zero notes).
  const handleNotesChange = useCallback((trackId: string, notes: PluginMidiNote[]): void => {
    setTracks(prev => prev.map(t =>
      t.handle.id === trackId ? { ...t, editNotes: notes } : t
    ));
    const key = `edit:${trackId}`;
    clearTimeout(unsavedNotes.current[key]?.timer);
    const save = (): void => {
      delete unsavedNotes.current[key];
      void (async (): Promise<void> => {
        try {
          // Hat tracks: the editor was showing the RESOLVED projection. Land
          // the edit on the authored SOURCE (suppressed hits stay safe — a
          // clear-all here never deletes them), then re-resolve the group.
          // The rows sync from the resolution, so a closed hit drawn onto an
          // open hat's step visibly yields right after the debounce.
          const sceneId = activeSceneId;
          const isHat = hatArticulationForRole(roleByEngineIdRef.current.get(trackId)) !== null;
          if (sceneId && !isTransitionScene && isHat) {
            const mc = await host.getMusicalContext();
            const group = await resolveCurrentGroup(host, sceneId, hatEnvelope(mc));
            const member = group.find(m => m.handle.id === trackId);
            if (member) {
              const merged = mergeResolvedEditIntoSource(member.resolution.notes, notes, member.sourceNotes);
              const source: HatSourceData = { version: 1, notes: merged.nextSource, updatedAt: Date.now() };
              await host.setSceneData(sceneId, hatSourceKey(member.handle.dbId), source);
              await runHatInterplay(mc);
              return;
            }
          }
          // Tom tracks: same edit-on-the-source contract as hats — the merge
          // helper is articulation-agnostic (matches on startBeat, pitch is
          // always 60), so suppressed tom hits survive a clear-all too.
          const isTom = tomDepthForRole(roleByEngineIdRef.current.get(trackId)) !== null;
          if (sceneId && !isTransitionScene && isTom) {
            const mc = await host.getMusicalContext();
            const group = await resolveCurrentTomGroup(host, sceneId, hatEnvelope(mc));
            const member = group.find(m => m.handle.id === trackId);
            if (member) {
              const merged = mergeResolvedEditIntoSource(member.resolution.notes, notes, member.sourceNotes);
              const source: TomSourceData = { version: 1, notes: merged.nextSource, updatedAt: Date.now() };
              await host.setSceneData(sceneId, tomSourceKey(member.handle.dbId), source);
              await runTomInterplay(mc);
              return;
            }
          }
          if (notes.length === 0) {
            await host.clearMidi(trackId);
          } else {
            const mc = await host.getMusicalContext();
            await host.writeMidiClip(trackId, {
              startTime: 0,
              endTime: panelClipEndSeconds(mc),
              tempo: mc.bpm,
              notes,
            });
          }
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          host.showToast('error', 'Failed to save edit', msg);
        }
      })();
    };
    unsavedNotes.current[key] = { timer: setTimeout(save, 300), save };
  }, [host, activeSceneId, isTransitionScene, runHatInterplay, runTomInterplay]);

  // Tab-strip clicks: switch the active tab, keeping the drawer open.
  const handleTabChange = useCallback((trackId: string, tab: DrawerTab): void => {
    setTracks(prev => prev.map(t =>
      t.handle.id === trackId ? { ...t, drawerOpen: true, drawerTab: tab } : t
    ));
    if (tab === 'edit' && !editLoadStartedRef.current.has(trackId)) {
      editLoadStartedRef.current.add(trackId);
      void loadEditNotes(trackId);
    }
  }, [loadEditNotes]);

  const handleProgressChange = useCallback((trackId: string, pct: number): void => {
    setTracks(prev => prev.map(t =>
      t.handle.id === trackId ? { ...t, generationProgress: pct } : t
    ));
  }, []);

  // --- Instrument selection callbacks ------------------------------------
  const toggleInstrumentDrawer = useCallback((trackId: string): void => {
    setTracks(prev => prev.map((t: DrumTrackState) => {
      if (t.handle.id !== trackId) return t;
      const onPick = t.drawerOpen && t.drawerTab === 'pick';
      return { ...t, drawerOpen: !onPick, drawerTab: 'pick', editorStage: !onPick && !!t.instrumentPluginId };
    }));
    if (availableInstruments.length === 0 && !instrumentsLoading) {
      setInstrumentsLoading(true);
      host.getAvailableInstruments().then((instruments: InstrumentDescriptor[]) => {
        setAvailableInstruments(instruments);
      }).catch(() => {}).finally(() => {
        setInstrumentsLoading(false);
      });
    }
  }, [host, availableInstruments.length, instrumentsLoading]);

  const handleInstrumentSelect = useCallback(async (trackId: string, pluginId: string): Promise<void> => {
    const isSurgeXt = pluginId === 'Surge XT';

    if (isSurgeXt) {
      setTracks(prev => prev.map((t: DrumTrackState) =>
        t.handle.id === trackId ? { ...t, drawerOpen: false, editorStage: false } : t
      ));
      try {
        await host.setTrackInstrument(trackId, pluginId);
        const descriptor = await host.getTrackInstrument(trackId);
        setTracks(prev => prev.map((t: DrumTrackState) =>
          t.handle.id === trackId
            ? {
                ...t,
                instrumentPluginId: descriptor?.pluginId ?? null,
                instrumentName: descriptor?.name ?? null,
                instrumentMissing: descriptor?.missing ?? false,
              }
            : t
        ));
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Failed to load instrument';
        host.showToast('error', 'Instrument load failed', msg);
      }
      return;
    }

    try {
      await host.setTrackInstrument(trackId, pluginId);
      const descriptor = await host.getTrackInstrument(trackId);
      const hasNativeEditor = Boolean(
        descriptor && descriptor.format !== 'wasm' && descriptor.format !== 'web-audio',
      );
      setTracks(prev => prev.map((t: DrumTrackState) =>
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
          : t
      ));
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to load instrument';
      console.error('[DrumGeneratorPanel] Failed to set instrument:', err);
      host.showToast('error', 'Instrument load failed', msg);
      setTracks(prev => prev.map((t: DrumTrackState) =>
        t.handle.id === trackId ? { ...t, editorStage: false } : t
      ));
    }
  }, [host]);

  const handleShowEditor = useCallback(async (trackId: string): Promise<void> => {
    try {
      await host.showInstrumentEditor(trackId);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to open editor';
      host.showToast('error', 'Editor failed', msg);
    }
  }, [host]);

  const handleBackToInstruments = useCallback((trackId: string): void => {
    setTracks(prev => prev.map((t: DrumTrackState) =>
      t.handle.id === trackId ? { ...t, editorStage: false } : t
    ));
  }, []);

  const handleRefreshInstruments = useCallback((): void => {
    setInstrumentsLoading(true);
    host.getAvailableInstruments().then((instruments: InstrumentDescriptor[]) => {
      setAvailableInstruments(instruments);
    }).catch(() => {}).finally(() => {
      setInstrumentsLoading(false);
    });
  }, [host]);

  // Resolve crossfade pairs against live track state. Only COMPLETE pairs (both
  // members present in `tracks`) group into a CrossfadeTrackRow; a half-broken
  // pair's surviving member falls back to a normal row (not excluded).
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

  // Resolve fades against live track state (one FadeTrackRow per fade; member
  // excluded from the normal list; a fade whose track is gone is dropped).
  const { resolvedFades, fadeMemberDbIds } = useMemo(() => {
    const byDbId = new Map(tracks.map((t) => [t.handle.dbId, t]));
    const list: ResolvedFade[] = [];
    const members = new Set<string>();
    for (const f of fadesMeta) {
      const track = byDbId.get(f.dbId);
      if (track) { list.push({ ...f, track }); members.add(f.dbId); }
    }
    return { resolvedFades: list, fadeMemberDbIds: members };
  }, [tracks, fadesMeta]);

  // Auto re-sync drifted source kits. A crossfade/fade COPIES each source's
  // sample onto its layer at creation; if the source track's kit later changes,
  // re-copy it on the next load (the layer is locked, so divergence == drift).
  useEffect(() => {
    if (!host.getTrackSound || (resolvedCrossfadePairs.length === 0 && resolvedFades.length === 0)) return;
    let cancelled = false;
    const reapplyIfDrifted = async (layerTrackId: string, layerDbId: string, sourceDbId: string): Promise<void> => {
      if (!host.getTrackSound || cancelled) return;
      const [sourceSnap, layerSnap] = await Promise.all([
        host.getTrackSound(sourceDbId),
        host.getTrackSound(layerDbId),
      ]);
      if (cancelled || !sourceSnap || sourceSnap.kind !== 'sample') return;
      if (soundIdentity(sourceSnap) === soundIdentity(layerSnap)) return;
      await applyDrumSound(layerTrackId, sourceSnap.samplePath).catch(() => {});
    };
    void (async () => {
      for (const pair of resolvedCrossfadePairs) {
        await reapplyIfDrifted(pair.origin.handle.id, pair.origin.handle.dbId, pair.originSourceDbId);
        await reapplyIfDrifted(pair.target.handle.id, pair.target.handle.dbId, pair.targetSourceDbId);
      }
      for (const fade of resolvedFades) {
        await reapplyIfDrifted(fade.track.handle.id, fade.track.handle.dbId, fade.meta.sourceTrackDbId);
      }
    })();
    return () => { cancelled = true; };
  }, [resolvedCrossfadePairs, resolvedFades, host, applyDrumSound]);

  // Re-apply each fade's one-sided volume curve on load (not engine-persisted;
  // recompute from sliderPos + gesture). Keyed by engine id (fires once per
  // resolve, incl. after reopen → new ids).
  useEffect(() => {
    if (!host.setTrackVolumeAutomation || resolvedFades.length === 0) return;
    void (async () => {
      const mc = await host.getMusicalContext();
      for (const fade of resolvedFades) {
        const id = fade.track.handle.id;
        if (appliedFadeAutomationRef.current.has(id)) continue;
        appliedFadeAutomationRef.current.add(id);
        await applyFadeAutomation(id, fade.meta.direction, mc.bars, mc.bpm, fade.meta.sliderPos, fade.meta.gesture, panelMeter(mc)).catch(() => {});
      }
    })();
  }, [resolvedFades, host, applyFadeAutomation]);

  // --- Render -----------------------------------------------------------

  if (!activeSceneId) {
    return (
      <div data-testid="no-scene-placeholder-drum" className="flex items-center justify-center py-8">
        <button
          onClick={() => onSelectScene?.()}
          className="text-sas-muted text-xs hover:text-sas-accent transition-colors underline underline-offset-2"
        >
          Select a Scene
        </button>
      </div>
    );
  }

  // The placeholder replaces only an empty panel. A scene can hold this panel's tracks without a contract (an
  // agent's tool, an older or converted project); they play, so the rows still render under a notice and only
  // adding new tracks waits for a contract.
  const noContract = !sceneContext?.hasContract;
  if (noContract && tracks.length === 0) {
    // Drums are neutral — importing a drum track from another scene does NOT
    // require this scene to have a contract first. Mount the modal here too so
    // the always-clickable "Import" header button stays reachable in the
    // no-contract state (the common "import a drum into a brand-new scene" case).
    return (
      <div
        data-testid="no-contract-placeholder-drum"
        className="mx-1 my-2 py-7 px-4 rounded-lg border border-dashed border-sas-border/80 bg-sas-panel-alt/40 flex flex-col items-center justify-center gap-2.5"
      >
        {host.listImportableTracks && (
          <ImportTrackModal
            host={host}
            open={importOpen}
            onClose={() => setImportOpen(false)}
            onImported={() => { void loadTracks(true); }}
            onPortTrack={host.readImportableTrackMidi ? handlePortTrack : undefined}
            testIdPrefix="drums-import"
          />
        )}
        <svg className="w-6 h-6 text-sas-brass/75" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1" strokeDasharray="3 2.5" />
          <path d="M12 6.5 L13.6 10.4 L17.5 12 L13.6 13.6 L12 17.5 L10.4 13.6 L6.5 12 L10.4 10.4 Z" stroke="currentColor" strokeWidth="1.1" fill="currentColor" fillOpacity="0.14" />
        </svg>
        <button
          onClick={() => onOpenContract?.()}
          className="min-h-[36px] sm:min-h-0 px-4 py-1.5 rounded-md border border-sas-border bg-sas-panel text-sas-text text-xs font-medium hover:border-sas-accent hover:text-sas-accent shadow-sm transition-colors"
        >
          First, create a chord progression
        </button>
      </div>
    );
  }

  if (isComposing) {
    return (
      <div data-testid="drum-section" className="p-2">
        <SorceryProgressBar isLoading={true} statusText="COMPOSING..." heightClass="h-10" />
      </div>
    );
  }

  const activePlaceholders = placeholders;
  if (activePlaceholders.length > 0) {
    const tracksByDbId = new Map<string, DrumTrackState>();
    for (const t of tracks) {
      tracksByDbId.set(t.handle.dbId, t);
      if (t.handle.id !== t.handle.dbId) {
        tracksByDbId.set(t.handle.id, t);
      }
    }

    return (
      <div data-testid="drum-section" className="p-2 space-y-2">
        {activePlaceholders.map((ph: BulkAddPlaceholderTrack) => {
          const loadedTrack = ph.status === 'completed' ? tracksByDbId.get(ph.id) : undefined;
          if (loadedTrack) {
            return renderTrackRow(loadedTrack);
          }
          return (
            <div key={ph.id} data-testid="bulk-placeholder-track"
                 className="relative rounded-sm border w-full overflow-hidden border-sas-border bg-sas-panel-alt"
                 style={{ borderLeftColor: DRUM_ACCENT_COLOR, borderLeftWidth: '3px' }}>
              <SorceryProgressBar
                isLoading={true}
                statusText="CONJURING BEAT..."
                heightClass="h-10"
              />
            </div>
          );
        })}
      </div>
    );
  }

  // No stock pack AND no user packs → CTA card, plus a path to import your own.
  if (packStatus !== 'current' && userPackCount === 0) {
    return (
      <div className="space-y-2">
        <SamplePackCTACard
          host={host}
          pack={packInfo}
          status={packStatus}
          onDownloadComplete={refreshPackStatus}
        />
        {host.openSampleImportWizard && (
          <div className="text-center">
            <button
              data-testid="import-own-samples-cta-drums"
              onClick={() => host.openSampleImportWizard?.('drums')}
              className="text-sas-muted text-xs hover:text-sas-accent transition-colors underline underline-offset-2"
            >
              …or import your own drum samples
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div data-testid="drum-section" className="p-2 space-y-2">
      {noContract && (
        <div data-testid="no-contract-notice-drum" className="text-xs text-sas-muted text-center py-1">
          This scene has no chord progression: its tracks play, and new ones wait for one (in a new scene, or once these
          tracks are gone).
        </div>
      )}
      {host.listImportableTracks && (
        <ImportTrackModal
          host={host}
          open={importOpen}
          onClose={() => setImportOpen(false)}
          onImported={() => { void loadTracks(true); }}
          onPortTrack={host.readImportableTrackMidi ? handlePortTrack : undefined}
          testIdPrefix="drums-import"
        />
      )}
      {/* No sound-import modal: the drawer's Import tab browses scenes inline
          (SDK 3.1.0). The whole-track import above keeps its modal — it is
          launched from the panel header, not from a row. */}
      {canCrossfade && xfFromId && xfToId && (
        <div className={designerView ? 'contents' : 'hidden'}>
          <TransitionDesigner
            host={host}
            fromSceneId={xfFromId}
            toSceneId={xfToId}
            transitionSceneId={activeSceneId ?? ''}
            excludeSourceDbIds={[
              ...crossfadePairsMeta.flatMap((p) => [p.originSourceDbId, p.targetSourceDbId]),
              ...fadesMeta.map((f) => f.meta.sourceTrackDbId),
            ]}
            onCreateCrossfade={handleCreateCrossfade}
            onCreateFade={handleCreateFade}
            canStop
            familyLabel="Drums"
            testIdPrefix="drums-transition-designer"
          />
        </div>
      )}
      {!(designerView && canCrossfade) && (isLoadingTracks ? (
        <div className="text-sas-muted text-xs text-center py-4">Loading tracks...</div>
      ) : (
        <>
          {panelBus.supported && activeSceneId && !panelBus.bus && <PanelMasterStripPlace />}
          {panelBus.supported && panelBus.bus && (
            <PanelMasterStrip
              bus={panelBus.bus}
              meter={panelBus.busMeter}
              availableFx={panelBus.availableFx}
              fxLoading={panelBus.fxLoading}
              soloedOut={anySolo && !panelBus.bus.soloed}
              fxPickerOpen={panelBus.fxPickerOpen}
              onToggleFxPicker={panelBus.setFxPickerOpen}
              onRefreshFx={panelBus.refreshFx}
              onVolumeChange={panelBus.onVolumeChange}
              onMuteToggle={panelBus.onMuteToggle}
              onSoloToggle={panelBus.onSoloToggle}
              onAddFx={panelBus.onAddFx}
              onRemoveFx={panelBus.onRemoveFx}
              onToggleFxEnabled={panelBus.onToggleFxEnabled}
              onShowFxEditor={panelBus.onShowFxEditor}
            />
          )}
          {resolvedCrossfadePairs.map((pair) => (
            <CrossfadeTrackRow
              key={pair.groupId}
              accentColor="#9333EA"
              levels={supportsMeters ? trackLevels : undefined}
              sliderPos={pair.sliderPos}
              origin={{
                trackId: pair.origin.handle.id,
                name: pair.origin.handle.name,
                role: pair.origin.role,
                sourceName: pair.originSourceName,
                soundLabel: pair.originSoundLabel,
                runtimeState: pair.origin.runtimeState,
              }}
              target={{
                trackId: pair.target.handle.id,
                name: pair.target.handle.name,
                role: pair.target.role,
                sourceName: pair.targetSourceName,
                soundLabel: pair.targetSoundLabel,
                runtimeState: pair.target.runtimeState,
              }}
              onMuteToggle={() => handleCrossfadeMute(pair)}
              onSoloToggle={() => handleCrossfadeSolo(pair)}
              onVolumeChange={(slot: CrossfadeSlot, vol: number) =>
                handleVolumeChange(slot === 'origin' ? pair.origin.handle.id : pair.target.handle.id, vol)
              }
              onPanChange={(slot: CrossfadeSlot, pan: number) =>
                handlePanChange(slot === 'origin' ? pair.origin.handle.id : pair.target.handle.id, pan)
              }
              onSliderChange={(pos: number) => handleCrossfadeSlider(pair, pos)}
              onDelete={() => handleCrossfadeDelete(pair)}
            />
          ))}
          {resolvedFades.map((fade) => (
            <FadeTrackRow
              key={fade.dbId}
              accentColor="#9333EA"
              levels={supportsMeters ? trackLevels : undefined}
              direction={fade.meta.direction}
              gesture={fade.meta.gesture}
              sliderPos={fade.meta.sliderPos}
              layer={{
                trackId: fade.track.handle.id,
                name: fade.track.handle.name,
                role: fade.track.role,
                sourceName: fade.meta.sourceName,
                soundLabel: fade.meta.soundLabel,
                runtimeState: fade.track.runtimeState,
              }}
              onMuteToggle={() => handleMuteToggle(fade.track.handle.id)}
              onSoloToggle={() => handleSoloToggle(fade.track.handle.id)}
              onVolumeChange={(vol: number) => handleVolumeChange(fade.track.handle.id, vol)}
              onPanChange={(pan: number) => handlePanChange(fade.track.handle.id, pan)}
              onSliderChange={(pos: number) => handleFadeSlider(fade, pos)}
              onDelete={() => handleFadeDelete(fade)}
            />
          ))}
          {tracks.length === 0 && resolvedCrossfadePairs.length === 0 && resolvedFades.length === 0 ? (
            <div
              data-testid="mobile-empty-drums-card"
              className="sm:hidden sas-modal-frame rounded-xl border border-sas-border bg-sas-panel-alt/80 p-5 text-center space-y-3.5 shadow-lg"
            >
              <div className="space-y-1.5 flex flex-col items-center">
                <svg className="w-6 h-6 text-sas-brass/80 mb-0.5" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                  <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1" strokeDasharray="3 2.5" />
                  <path d="M12 6.5 L13.6 10.4 L17.5 12 L13.6 13.6 L12 17.5 L10.4 13.6 L6.5 12 L10.4 10.4 Z" stroke="currentColor" strokeWidth="1.1" fill="currentColor" fillOpacity="0.16" />
                </svg>
                <div className="font-display tracking-wide text-base text-sas-text">No drum layers yet</div>
                <div className="text-xs text-sas-muted leading-relaxed max-w-xs">
                  Add kicks, hi-hats, snares, or percussion — one focused layer at a time.
                </div>
              </div>
              <button
                type="button"
                data-testid="mobile-empty-add-drum-button"
                disabled={isAddingTrack}
                onClick={() => {
                  if (needsContract) {
                    onOpenContract?.();
                    return;
                  }
                  handleAddTrack();
                }}
                className="w-full h-12 rounded-xl bg-sas-accent text-sas-bg font-semibold text-sm shadow-[0_0_18px_rgba(224,169,88,0.16)] active:scale-[0.99] transition-all disabled:opacity-50"
              >
                + Add Drum Layer
              </button>
            </div>
          ) : null}
          {tracks.map((track: DrumTrackState, index: number) =>
            crossfadeMemberDbIds.has(track.handle.dbId) || fadeMemberDbIds.has(track.handle.dbId)
              ? null
              : renderTrackRow(track, reorder.dragPropsFor(index)))}
          {tracks.length > 0 && tracks.length + fillMemberCountRef.current < MAX_TRACKS && !tracks.some(t => !t.hasMidi || t.isGenerating) && (
            <div className="sm:hidden pt-1">
              <button
                type="button"
                data-testid="mobile-inline-add-drum-button"
                disabled={isAddingTrack}
                onClick={() => {
                  if (needsContract) {
                    onOpenContract?.();
                    return;
                  }
                  handleAddTrack();
                }}
                className="w-full h-11 rounded-lg border border-dashed border-sas-accent/40 bg-sas-accent/5 text-sas-accent text-xs font-semibold tracking-wide active:bg-sas-accent/15 transition-colors disabled:opacity-40"
              >
                + Add Another Drum Layer
              </button>
            </div>
          )}
        </>
      ))}

      {/* ── FILLS — below all drum tracks, behind a visual divider ── */}
      {!designerView && !isLoadingTracks && !isTransitionScene && fillsSupported && (tracks.some(t => t.hasMidi) || fills.length > 0) && (
        <div className="mt-3 pt-2 border-t border-sas-border/70" data-testid="drum-fills-zone">
          <div className="flex items-center justify-between mb-1.5">
            <span
              className="text-[10px] uppercase tracking-wide font-semibold"
              style={{ color: DRUM_ACCENT_COLOR, opacity: 0.75 }}
              title="Pre-generated fills built from this kit's sounds — exactly one plays per loop pass, rotating"
            >
              Fills · one per loop
            </span>
            {isAddingFill ? <StopGeneratingButton onStop={() => generationStops.stop('fills')} title="Stop. Fills that are made stay." /> : <button
              data-testid="drum-fills-add"
              onClick={() => { void handleGenerateFills(1, null); }}
              disabled={
                createWaits ||
                tracks.length + fillMemberCountRef.current >= MAX_TRACKS ||
                !tracks.some(t => t.hasMidi && t.role)
              }
              className="px-1.5 py-0.5 text-[10px] rounded-sm border border-sas-border text-sas-muted hover:text-sas-accent hover:border-sas-accent disabled:opacity-40 disabled:cursor-not-allowed"
              title={createWaits ? CREATION_WAITS : 'Generate one more fill from the current groove'}
            >
              ＋ Add fill
            </button>}
          </div>
          {fills.length === 0 ? (
            <button
              data-testid="drum-fills-cta"
              onClick={() => { void handleGenerateFills(3, null); }}
              disabled={isAddingFill || createWaits || !tracks.some(t => t.hasMidi && t.role)}
              className="w-full px-2 py-1.5 text-[10px] uppercase tracking-wide rounded-sm border border-dashed border-sas-border text-sas-muted hover:text-sas-accent hover:border-sas-accent disabled:opacity-40 disabled:cursor-not-allowed"
              title={createWaits ? CREATION_WAITS : tracks.some(t => t.hasMidi && t.role) ? 'Generate 3 rotating fills from the current groove' : 'Generate a drum groove first'}
            >
              {isAddingFill ? 'Generating fills…' : 'Generate 3 fills'}
            </button>
          ) : (
            <div className="space-y-1">{fills.map(renderFillRow)}</div>
          )}
        </div>
      )}

      {!designerView && !isLoadingTracks && tracks.length > 0 && (() => {
        const hasAnyMidi = tracks.some(t => t.hasMidi);
        const exportDisabled = isExportingMidi || !hasAnyMidi;
        return (
          <div className="pt-2">
            <button
              data-testid="export-midi-tracks-button"
              onClick={handleExportMidi}
              disabled={exportDisabled}
              title={
                isExportingMidi
                  ? 'Exporting...'
                  : !hasAnyMidi
                    ? 'Generate MIDI on at least one track first'
                    : 'Export all tracks as a ZIP of .mid files'
              }
              className={`w-full px-2 py-1.5 text-[10px] uppercase tracking-wide rounded-sm border transition-colors ${
                exportDisabled
                  ? 'text-sas-muted/40 border-transparent hover:border-sas-accent cursor-not-allowed'
                  : 'text-sas-muted hover:text-sas-accent border-sas-border hover:border-sas-accent'
              }`}
            >
              {isExportingMidi ? 'Exporting...' : 'Export Tracks'}
            </button>
          </div>
        );
      })()}
    </div>
  );

  function renderFillRow(fill: FillRowState): React.ReactElement {
    const audible = fill.members.some(m => !m.muted && !m.waiting);
    const promptOpen = fillPromptOpenFor === fill.fillId;
    return (
      <div
        key={fill.fillId}
        data-testid={`drum-fill-row-${fill.fillId}`}
        className="rounded-sm border border-sas-border/60 bg-sas-bg/40 px-2 py-1"
      >
        <div className="flex items-center gap-2">
          <span
            className="text-[9px] shrink-0"
            style={{ color: audible ? DRUM_ACCENT_COLOR : '#555' }}
            title={audible ? 'Plays this loop pass' : 'Waiting its turn in the rotation'}
          >
            ●
          </span>
          <span className="text-[11px] text-sas-text truncate shrink-0 max-w-[35%]" title={fill.prompt ?? undefined}>
            {fill.name}
          </span>
          <div className="flex items-center gap-1 flex-1 min-w-0 overflow-hidden">
            {fill.members.map(m => {
              const source = tracks.find(t => t.handle.dbId === m.sourceTrackDbId);
              const soundLabel = source?.samplePath ? sampleNameForDisplay(source.samplePath) : null;
              return (
                <span
                  key={m.handle.dbId}
                  className="px-1 py-0.5 text-[9px] rounded-sm bg-sas-border/40 text-sas-muted truncate"
                  title={`${m.role} · borrows ${source ? source.handle.name : 'a missing source'}`}
                >
                  {m.role}
                  {soundLabel ? ` · ${soundLabel}` : ''}
                </span>
              );
            })}
            {fill.orphaned && (
              <span
                className="px-1 py-0.5 text-[9px] rounded-sm bg-sas-brass/10 text-sas-brass shrink-0"
                title="A source track was deleted — regenerate to rebind the fill to the current kit"
              >
                ⚠ source missing
              </span>
            )}
          </div>
          {fill.generating ? <StopGeneratingButton onStop={() => generationStops.stop(`fill:${fill.fillId}`)} title="Stop. The fill stays as it is." /> : <button
            data-testid={`drum-fill-regen-${fill.fillId}`}
            onClick={() => {
              setFillPromptOpenFor(promptOpen ? null : fill.fillId);
              setFillPromptText(fill.prompt ?? '');
            }}
            disabled={fill.busy || createWaits}
            className="px-1 text-[11px] text-sas-muted hover:text-sas-accent disabled:opacity-40 shrink-0"
            aria-label="Regenerate fill"
            title={createWaits ? CREATION_WAITS : 'Regenerate this whole fill (optionally describe it)'}
          >
            {fill.busy ? '…' : '⟳'}
          </button>}
          <button
            data-testid={`drum-fill-delete-${fill.fillId}`}
            onClick={() => { void handleDeleteFill(fill); }}
            disabled={fill.busy}
            className="px-1 text-[11px] text-sas-muted hover:text-sas-danger disabled:opacity-40 shrink-0"
            aria-label="Delete fill"
            title="Delete this fill"
          >
            ✕
          </button>
        </div>
        {promptOpen && (
          <div className="flex items-center gap-1 mt-1">
            <input
              value={fillPromptText}
              onChange={e => setFillPromptText(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !createWaits) {
                  setFillPromptOpenFor(null);
                  void handleRegenerateFill(fill.fillId, fillPromptText.trim() || null);
                }
              }}
              placeholder={window.matchMedia?.('(max-width: 639px)').matches ? 'Describe the fill (optional)' : 'Describe the fill (optional) — Enter to regenerate'}
              className="flex-1 bg-sas-bg border border-sas-border rounded-sm px-1.5 py-0.5 text-[10px] text-sas-text placeholder:text-sas-muted/60"
              autoFocus
            />
            <button
              data-testid={`drum-fill-regen-go-${fill.fillId}`}
              onClick={() => {
                setFillPromptOpenFor(null);
                void handleRegenerateFill(fill.fillId, fillPromptText.trim() || null);
              }}
              disabled={createWaits}
              title={createWaits ? CREATION_WAITS : undefined}
              className="disabled:opacity-40 disabled:cursor-not-allowed px-1.5 py-0.5 text-[10px] rounded-sm border border-sas-border text-sas-muted hover:text-sas-accent"
            >
              Go
            </button>
          </div>
        )}
      </div>
    );
  }

  function renderTrackRow(track: DrumTrackState, drag?: TrackRowDragProps): React.ReactElement {
    return (
      <TrackRow
        key={track.handle.id}
        drag={drag}
        track={{ id: track.handle.id, name: track.handle.name, role: track.role, dbId: track.handle.dbId }}
        levels={supportsMeters ? trackLevels : undefined}
        prompt={track.prompt}
        runtimeState={{
          muted: track.runtimeState.muted,
          solo: track.runtimeState.solo,
          volume: track.runtimeState.volume,
          pan: track.runtimeState.pan,
          ...(track.runtimeState.soundNotice ? { soundNotice: track.runtimeState.soundNotice } : {}),
        }}
        soloedOut={anySolo && !track.runtimeState.solo}
        drawerOpen={track.drawerOpen}
        drawerTab={track.drawerTab}
        onTabChange={(tab) => handleTabChange(track.handle.id, tab)}
        isGenerating={track.isGenerating}
        isAuthenticated={isAuthenticated}
        error={track.error}
        hasMidi={track.hasMidi}
        generationProgress={track.generationProgress}
        estimatedGenerationMs={ESTIMATED_GENERATION_MS}
        onPromptChange={(prompt: string) => handlePromptChange(track.handle.id, prompt)}
        onGenerate={() => handleGenerate(track.handle.id)}
        createWaits={createWaits}
        onStopGenerating={() => generationStops.stop(track.handle.id)}
        onShuffle={() => handleShuffle(track.handle.id)}
        onCopy={() => handleCopy(track.handle.id)}
        onDelete={() => handleDeleteTrack(track.handle.id)}
        onMuteToggle={() => handleMuteToggle(track.handle.id)}
        onSoloToggle={() => handleSoloToggle(track.handle.id)}
        onVolumeChange={(vol: number) => handleVolumeChange(track.handle.id, vol)}
        onPanChange={(pan: number) => handlePanChange(track.handle.id, pan)}
        externalFxHost={host}
        onToggleFxDrawer={() => toggleFxDrawer(track.handle.id)}
        onCloseDrawer={() => closeDrawer(track.handle.id)}
        onProgressChange={(pct: number) => handleProgressChange(track.handle.id, pct)}
        accentColor={DRUM_ACCENT_COLOR}
        instrumentName={track.instrumentName ?? (track.samplePath ? sampleNameForDisplay(track.samplePath) : null)}
        // Drum tracks are pinned to the built-in sampler — no instrument PICKER.
        // The ▾ button opens the drawer to History (no "Pick" tab, since
        // onInstrumentSelect / availableInstruments are intentionally omitted).
        onToggleDrawer={() => handleToggleDrawer(track.handle.id)}
        // --- Sound history: the drawer's History tab (restore + favorite) ---
        soundHistory={soundHistory.list(track.handle.id).entries}
        soundHistoryCursor={soundHistory.list(track.handle.id).cursor}
        onRestoreSound={(i: number) => { void soundHistory.restoreTo(track.handle.id, i); }}
        onToggleFavorite={(i: number) => soundHistory.toggleFavorite(track.handle.id, i)}
        onImportPick={(sel) => handleSoundImportPickFor(track, sel)}
        mySounds={mySoundsPort(host, track.handle.dbId, (snap) => (snap.kind === 'sample' ? snap.samplePath : null), async (descriptor, label) => {
          await applyDrumSound(track.handle.id, descriptor);
          soundHistory.record(track.handle.id, descriptor, label);
        })}
        importSoundLabel="Import Sample"
        editNotes={track.editNotes}
        onNotesChange={(notes) => handleNotesChange(track.handle.id, notes)}
        editBars={track.editBars}
        editBpm={track.editBpm}
        editBeatsPerBar={track.editBeatsPerBar}
        editSnap={0.25}
        onAuditionNote={(pitch, vel, ms) => { void host.auditionNote(track.handle.id, pitch, vel, ms); }}
      />
    );
  }
}

// ============================================================================
// Helpers
// ============================================================================

/** Pretty filename for display in the TrackRow ("kick-12345.wav" → "kick 12345"). */
export default DrumGeneratorPanel;
