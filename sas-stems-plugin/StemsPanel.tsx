/**
 * StemsPanel — Real UI for the @signalsandsorcery/stems plugin
 *
 * Renders the audio track list with description input, FX controls,
 * AI generation, and stem splitting. Uses ONLY PluginHost methods —
 * no EngineContext, no window.electronAPI.
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { SoundWaves } from './SoundWaves';
import type { PluginUIProps, PluginHost, PluginTrackHandle, PluginTrackRuntimeState, PluginCuePoints, PluginTrimWindow, TrackLevelsHandle } from '@signalsandsorcery/plugin-sdk';
import { LoadOrder, nextFriendlyTrackName, StopGeneratingButton, useGenerationStops, VolumeSlider, PanSlider, TrackExternalFxSection, SorceryProgressBar, OffsetScrubber, ImportTrackModal, ConfirmDialog, useAnySolo, TrackMeterStrip, useTrackLevels } from '@signalsandsorcery/plugin-sdk';
import { TrimEditorDrawer } from './TrimEditorDrawer';

// ============================================================================
// Constants
// ============================================================================

const MAX_TRACKS = 16;

// ============================================================================
// Types
// ============================================================================

/** Internal track state combining handle + runtime state + description */
interface AudioTrackState {
  handle: PluginTrackHandle;
  description: string;
  runtimeState: PluginTrackRuntimeState;
  fxDrawerOpen: boolean;
  isGenerating: boolean;
  isSplitting: boolean;
  /**
   * Cue-points sidecar from the audio tool `trim` command (Migration
   * 060). Drives the OffsetScrubber's tick marks + snap behavior. Null
   * for tracks generated before detection landed (older binary, or fresh
   * track with no audio yet).
   */
  cuePoints: PluginCuePoints | null;
  /** Manual sample offset applied to the clip (signed). 0 = no offset. */
  offsetSamples: number;
  /** Path to the raw, un-trimmed Lyria output. Drives the trim editor. */
  rawFilePath: string | null;
  /** Beats in raw-file sample coordinates — snap targets in the trim editor. */
  rawCuePoints: PluginCuePoints | null;
  /** Current trim window inside the raw file, or null when never set. */
  trimWindow: PluginTrimWindow | null;
  /** Whether the trim editor drawer is open for this track. */
  trimDrawerOpen: boolean;
}

// ============================================================================
// StemsPanel
// ============================================================================

export function StemsPanel({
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

  const [tracks, setTracks] = useState<AudioTrackState[]>([]);
  // Cross-panel: dim non-soloed rows when ANY track (any panel) is soloed.
  const anySolo = useAnySolo(host);
  const [isLoadingTracks, setIsLoadingTracks] = useState(false);
  const [stemSplitterAvailable, setStemSplitterAvailable] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  /** Descriptions that are typed but not saved yet, by track: each is saved half a second after the last key. */
  const unsavedWords = useRef<Record<string, { words: string; timer: NodeJS.Timeout; save: () => void }>>({});
  /** Maps engine track ID → stable DB UUID for plugin_data key construction */
  const engineToDbIdRef = useRef<Map<string, string>>(new Map());

  // ─── Load tracks when scene changes ──────────────────────────────
  // Stale-scene guard: `tracks` is keyed implicitly by activeSceneId, but
  // React keeps the prior scene's tracks until loadTracks finishes its
  // async fetch (engine adopt + DB query + per-track info — several
  // hundred ms in practice). During that window the new scene's panel
  // renders the OLD scene's audio rows. Clear on real scene transitions
  // so the gap is empty, not stale.
  const tracksLoadedForSceneRef = useRef<string | null>(null);
  const loads = useRef(new LoadOrder()).current;
  const loadTracks = useCallback(async (): Promise<void> => {
    // Snapshot the scene this load is for. Each subsequent await is a
    // chance for `activeSceneId` to change or for a newer loadTracks to
    // take over. When that happens, this load must NOT call setTracks —
    // otherwise the old scene's results overwrite the new scene's panel.
    const sceneAtStart = activeSceneId;
    if (!sceneAtStart) {
      setTracks([]);
      tracksLoadedForSceneRef.current = null;
      // No scene → not loading. Without this, a load that already set
      // isLoadingTracks=true and is then superseded by a flip to a null
      // activeSceneId (the platform's effectiveSceneId briefly returns null
      // while project.scenes repopulates during load) leaves the spinner
      // stuck on "Loading tracks..." forever.
      setIsLoadingTracks(false);
      return;
    }

    // Scene changed since the last load → clear immediately so the user
    // sees the new (empty) state, not the prior scene's tracks. Same-scene
    // refetches (re-adoption, agent mutation) keep the existing rows up.
    if (tracksLoadedForSceneRef.current !== sceneAtStart) {
      setTracks([]);
    }
    tracksLoadedForSceneRef.current = sceneAtStart;

    const load = loads.begin();
    const isStale = (): boolean => tracksLoadedForSceneRef.current !== sceneAtStart || load.overtaken();

    setIsLoadingTracks(true);
    try {
      await host.adoptSceneTracks();
      if (isStale()) return;
      const handles = await host.getPluginTracks();
      if (isStale()) return;
      const descriptions = await host.getAllSceneData(sceneAtStart) as Record<string, unknown>;
      if (isStale()) return;

      // Build engine→dbId lookup for callbacks that receive engine IDs
      const idMap = new Map<string, string>();
      for (const h of handles) { idMap.set(h.id, h.dbId); }
      engineToDbIdRef.current = idMap;

      const trackStates: AudioTrackState[] = [];
      for (const handle of handles) {
        // Get runtime state
        let runtimeState: PluginTrackRuntimeState = {
          id: handle.id,
          muted: false,
          solo: false,
          volume: 0.75,
          pan: 0,
        };
        try {
          const info = await host.getTrackInfo(handle.id);
          runtimeState = {
            id: handle.id,
            muted: info.muted,
            solo: info.soloed,
            volume: info.volume,
            pan: info.pan,
          };
        } catch {
          // Use defaults
        }

        // Use stable DB UUID for plugin_data keys (engine IDs change on project reload)
        const descKey = `track:${handle.dbId}:description`;
        // Words typed a moment ago are not saved yet: they are the newer ones.
        const description = unsavedWords.current[handle.id]?.words
          ?? (typeof descriptions[descKey] === 'string' ? descriptions[descKey] as string : '');

        // Cue points + offset (Migration 060). Both are best-effort —
        // returning null/0 when not yet stored is the expected default
        // path for tracks generated before this feature shipped.
        let cuePoints: PluginCuePoints | null = null;
        let offsetSamples = 0;
        let rawFilePath: string | null = null;
        let rawCuePoints: PluginCuePoints | null = null;
        let trimWindow: PluginTrimWindow | null = null;
        try {
          cuePoints = await host.getCuePoints(handle.id);
        } catch (err: unknown) {
          console.warn('[StemsPanel] getCuePoints failed for', handle.id, err);
        }
        try {
          offsetSamples = await host.getAudioOffsetSamples(handle.id);
        } catch (err: unknown) {
          console.warn('[StemsPanel] getAudioOffsetSamples failed for', handle.id, err);
        }
        try {
          rawFilePath = await host.getRawAudioFilePath(handle.id);
          rawCuePoints = await host.getRawCuePoints(handle.id);
          trimWindow = await host.getTrimWindow(handle.id);
        } catch (err: unknown) {
          console.warn('[StemsPanel] raw-trim metadata load failed for', handle.id, err);
        }

        trackStates.push({
          handle,
          description,
          runtimeState,
          fxDrawerOpen: false,
          isGenerating: false,
          isSplitting: false,
          cuePoints,
          offsetSamples,
          rawFilePath,
          rawCuePoints,
          trimWindow,
          trimDrawerOpen: false,
        });
      }
      if (isStale()) return;
      load.shows();
      // A load that comes from a tool's change leaves open drawers open, and a track at work at work.
      setTracks(prev => trackStates.map(t => {
        const shown = prev.find(p => p.handle.id === t.handle.id);
        return shown ? { ...t, fxDrawerOpen: shown.fxDrawerOpen, trimDrawerOpen: shown.trimDrawerOpen, isGenerating: shown.isGenerating, isSplitting: shown.isSplitting } : t;
      }));
    } catch (error: unknown) {
      console.error('[StemsPanel] Failed to load tracks:', error);
    } finally {
      // Only clear the loading indicator if no newer loadTracks has taken
      // over — otherwise we'd race with the newer load's own loading state.
      if (tracksLoadedForSceneRef.current === sceneAtStart) {
        setIsLoadingTracks(false);
      }
    }
  }, [host, activeSceneId]);

  useEffect(() => {
    loadTracks();
  }, [loadTracks]);

  // ─── Re-adopt tracks after engine finishes loading ───────────────
  // The initial adoption may run before the full reload creates engine tracks.
  // onEngineReady fires after the synthetic projectLoaded event, when tracks exist.
  useEffect(() => {
    const unsub = host.onEngineReady(() => {
      loadTracks();
    });
    return unsub;
  }, [host, loadTracks]);

  // ─── Re-adopt tracks after agent/CLI tool mutations ──────────────
  // Tools like compose_scene or add_sample_track may produce stems-plugin
  // tracks via the HTTP API path, which bypasses host methods. Without this
  // listener the panel doesn't see the new tracks until the user manually
  // switches scenes. Debounced 500ms so tool bursts coalesce.
  useEffect(() => {
    if (typeof host.onAfterAgentMutation !== 'function') return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsub = host.onAfterAgentMutation(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        loadTracks();
      }, 500);
    });
    return () => {
      unsub?.();
      if (timer) clearTimeout(timer);
    };
  }, [host, loadTracks]);

  // Keep engine→dbId ref in sync with current tracks (for newly created tracks
  // that weren't present when loadTracks last ran)
  useEffect(() => {
    const map = new Map<string, string>();
    for (const t of tracks) { map.set(t.handle.id, t.handle.dbId); }
    engineToDbIdRef.current = map;
  }, [tracks]);

  // ─── Subscribe to real-time track state changes ──────────────────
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

  // ─── Check stem splitter availability on mount ──────────────────
  useEffect(() => {
    host.isStemSplitterAvailable().then(setStemSplitterAvailable).catch(() => {});
  }, [host]);

  // ─── Typed words are saved when the panel closes ────────────────────────────
  useEffect(() => {
    const unsaved = unsavedWords;
    return () => {
      for (const { timer, save } of Object.values(unsaved.current)) {
        clearTimeout(timer);
        save();
      }
    };
  }, []);

  // ─── Add track ──────────────────────────────────────────────────
  const handleAddTrack = useCallback(async (): Promise<void> => {
    if (!activeSceneId) {
      host.showToast('warning', 'Select SCENE');
      return;
    }
    if (!isConnected) {
      host.showToast('warning', 'Systems not connected');
      return;
    }
    if (!isAuthenticated) {
      host.showToast('warning', 'Sign In Required', 'Please sign in to add audio tracks');
      return;
    }
    if (tracks.length >= MAX_TRACKS) return;

    try {
      const handle = await host.createTrack({ name: nextFriendlyTrackName('Audio', tracks.map((t) => t.handle.name)) });
      const newTrack: AudioTrackState = {
        handle,
        description: '',
        runtimeState: { id: handle.id, muted: false, solo: false, volume: 0.75, pan: 0 },
        fxDrawerOpen: false,
        isGenerating: false,
        isSplitting: false,
        cuePoints: null,
        offsetSamples: 0,
        rawFilePath: null,
        rawCuePoints: null,
        trimWindow: null,
        trimDrawerOpen: false,
      };
      setTracks(prev => [...prev, newTrack]);
      onExpandSelf?.();
      // Auto-focus the description input of the newly created track after accordion animation
      setTimeout(() => {
        const inputs = document.querySelectorAll<HTMLInputElement>('[data-testid="audio-section"] [data-testid="audio-description-input"]');
        if (inputs.length > 0) {
          inputs[inputs.length - 1].focus();
        }
      }, 350);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Unknown error';
      host.showToast('error', 'Failed to create track', msg);
    }
  }, [host, activeSceneId, isConnected, isAuthenticated, tracks, onExpandSelf]);

  // ─── Delete track ────────────────────────────────────────────────
  const generationStops = useGenerationStops(host);
  const handleDeleteTrack = useCallback(async (trackId: string): Promise<void> => {
    const edit = host.asOneUndoStep?.() ?? host; // one deletion is one Undo step
    generationStops.stop(trackId);
    try {
      await edit.deleteTrack(trackId);
      clearTimeout(unsavedWords.current[trackId]?.timer);
      delete unsavedWords.current[trackId];
      // Clean up description from scene data (use stable DB UUID for key)
      const dbId = engineToDbIdRef.current.get(trackId) ?? trackId;
      if (activeSceneId) {
        await edit.deleteSceneData(activeSceneId, `track:${dbId}:description`);
      }
      setTracks(prev => prev.filter(t => t.handle.id !== trackId));
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Unknown error';
      host.showToast('error', 'Failed to delete track', msg);
    }
  }, [host, activeSceneId, generationStops]);

  // ─── Update description (debounced save) ─────────────────────────
  const handleDescriptionChange = useCallback((trackId: string, description: string): void => {
    setTracks(prev => prev.map(t =>
      t.handle.id === trackId ? { ...t, description } : t
    ));

    // Debounced save to scene data (use stable DB UUID for key)
    const dbId = engineToDbIdRef.current.get(trackId) ?? trackId;
    clearTimeout(unsavedWords.current[trackId]?.timer);
    const save = (): void => {
      delete unsavedWords.current[trackId];
      if (activeSceneId) {
        host.setSceneData(activeSceneId, `track:${dbId}:description`, description).catch(() => {});
      }
    };
    unsavedWords.current[trackId] = { words: description, timer: setTimeout(save, 500), save };
  }, [host, activeSceneId]);

  // ─── Generate audio ──────────────────────────────────────────────
  const handleGenerate = useCallback(async (trackId: string): Promise<void> => {
    const track = tracks.find(t => t.handle.id === trackId);
    if (!track || !track.description.trim()) return;
    if (!isAuthenticated) {
      host.showToast('warning', 'Sign In Required', 'Please sign in to generate audio');
      return;
    }

    setTracks(prev => prev.map(t =>
      t.handle.id === trackId ? { ...t, isGenerating: true } : t
    ));

    const run = generationStops.begin(trackId);
    try {
      const result = await run.host.generateAudioTexture({ prompt: track.description });
      // Write generated audio to the track
      await run.host.writeAudioClip(trackId, result.filePath);
      // The first sound starts at the volume of other track types and is heard at once, as a new part of every other
      // panel is. One made again keeps the musician's own mix.
      const first = !track.rawFilePath;
      if (first) await host.setTrackVolume(trackId, 0.75);

      // Persist cue points so the OffsetScrubber can render tick marks +
      // drive snap-to-beat. The new clip's bar 1 lands at sample 0 by
      // construction (the trim begins at the detected downbeat), so the
      // default offset of 0 is correct. We only call setAudioOffsetSamples
      // when a prior non-zero offset exists for this track (regeneration
      // case) so we don't trigger an unnecessary clear+re-add of the clip
      // we just wrote.
      try {
        await host.setCuePoints(trackId, result.cuePoints);
      } catch (err: unknown) {
        console.warn('[StemsPanel] setCuePoints failed:', err);
      }

      // Persist raw-file metadata so the trim editor can re-open the
      // un-trimmed waveform without re-running detection. All three are
      // best-effort — older binaries may emit no input_beats, in which
      // case we skip the trim-editor UI surface entirely.
      const rawFilePath = result.rawFilePath ?? null;
      const rawCuePoints = result.rawCuePoints ?? null;
      const initialTrimWindow = (
        rawFilePath
        && typeof result.inputStartSample === 'number'
        && result.cuePoints
      )
        ? {
            start_sample: result.inputStartSample,
            // The processed file's last beat + one beat span gives the
            // total trimmed duration. Falling back to a sample count that
            // matches the trim-by-bars math when only durationSeconds is
            // known.
            duration_samples: Math.round(
              result.durationSeconds * result.cuePoints.sample_rate
            ),
          }
        : null;
      try {
        await host.setRawAudioFilePath(trackId, rawFilePath);
        await host.setRawCuePoints(trackId, rawCuePoints);
        await host.setTrimWindow(trackId, initialTrimWindow);
      } catch (err: unknown) {
        console.warn('[StemsPanel] persisting raw metadata failed:', err);
      }

      try {
        const prior = await host.getAudioOffsetSamples(trackId);
        if (prior !== 0) {
          await host.setAudioOffsetSamples(trackId, 0);
        }
      } catch (err: unknown) {
        console.warn('[StemsPanel] resetting offset failed:', err);
      }

      setTracks(prev => prev.map(t =>
        t.handle.id === trackId
          ? {
              ...t,
              isGenerating: false,
              runtimeState: first ? { ...t.runtimeState, volume: 0.75 } : t.runtimeState,
              cuePoints: result.cuePoints,
              offsetSamples: 0,
              rawFilePath,
              rawCuePoints,
              trimWindow: initialTrimWindow,
            }
          : t
      ));
      host.showToast('success', 'Audio generated');
    } catch (error: unknown) {
      setTracks(prev => prev.map(t =>
        t.handle.id === trackId ? { ...t, isGenerating: false } : t
      ));
      if (run.wasStopped(error)) return;
      const msg = error instanceof Error ? error.message : 'Generation failed';
      host.showToast('error', 'Generation failed', msg);
    } finally {
      run.end();
    }
  }, [host, tracks, isAuthenticated, generationStops]);

  // ─── Mute/Solo/Volume ────────────────────────────────────────────
  const handleMuteToggle = useCallback((trackId: string): void => {
    const track = tracks.find(t => t.handle.id === trackId);
    if (!track) return;
    const newMuted = !track.runtimeState.muted;
    // Optimistic update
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

  // ─── Offset scrubber: persist on drag-end ───────────────────────────
  const handleOffsetChange = useCallback((trackId: string, offsetSamples: number): void => {
    // Optimistic UI update, then persist. The host applies the offset
    // to the engine clip in setAudioOffsetSamples; if that fails, the
    // persisted value still wins on next reload.
    setTracks(prev => prev.map(t =>
      t.handle.id === trackId ? { ...t, offsetSamples } : t
    ));
    host.setAudioOffsetSamples(trackId, offsetSamples).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : 'Failed to set offset';
      host.showToast('error', 'Offset failed', msg);
    });
  }, [host]);

  const toggleFxDrawer = useCallback((trackId: string): void => {
    setTracks(prev => prev.map(t =>
      t.handle.id === trackId ? { ...t, fxDrawerOpen: !t.fxDrawerOpen } : t
    ));
  }, []);

  const toggleTrimDrawer = useCallback((trackId: string): void => {
    setTracks(prev => prev.map(t =>
      t.handle.id === trackId ? { ...t, trimDrawerOpen: !t.trimDrawerOpen } : t
    ));
  }, []);

  const fetchRawAudioBytes = useCallback(
    (filePath: string): Promise<ArrayBuffer> => host.getAudioFileBytes(filePath),
    [host],
  );

  const handleCommitTrim = useCallback(
    async (trackId: string, window: PluginTrimWindow): Promise<void> => {
      try {
        const result = await host.commitTrimWindow(
          trackId,
          window.start_sample,
          window.duration_samples,
        );
        setTracks(prev => prev.map(t =>
          t.handle.id === trackId
            ? {
                ...t,
                cuePoints: result.cuePoints,
                offsetSamples: 0,
                trimWindow: window,
              }
            : t
        ));
        host.showToast('success', 'Trim committed');
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Trim failed';
        host.showToast('error', 'Trim failed', msg);
      }
    },
    [host],
  );

  // ─── Split stems ────────────────────────────────────────────────
  const handleSplitStems = useCallback(async (trackId: string): Promise<void> => {
    setTracks(prev => prev.map(t =>
      t.handle.id === trackId ? { ...t, isSplitting: true } : t
    ));

    try {
      const result = await host.splitStems(trackId);
      // Like any other track's words, so that a stem says what it is after the project is opened again.
      const wordsOf = (stemType: string): string => `${stemType} stem`;
      if (activeSceneId) {
        await Promise.all(result.stems.map((stem) =>
          host.setSceneData(activeSceneId, `track:${stem.track.dbId}:description`, wordsOf(stem.stemType)).catch(() => undefined)));
      }
      // Splitting takes minutes. When another scene was opened meanwhile, the stems are in the one they came from.
      if (tracksLoadedForSceneRef.current !== activeSceneId) {
        host.showToast('success', 'Stems separated', `Created ${result.stems.length} stem tracks (all muted) in the scene of the split track`);
        return;
      }

      // Stem tracks inherit cue points from the parent — the host's
      // splitStems() already wrote them via setCuePoints. We pull them
      // from the parent's optimistic state to avoid an extra IPC round
      // trip per stem; if the parent has none, the OffsetScrubber simply
      // stays hidden on each stem.
      const parentTrack = tracks.find(t => t.handle.id === trackId);
      const inheritedCues = parentTrack?.cuePoints ?? null;
      const newStemTracks: AudioTrackState[] = result.stems.map(stem => ({
        handle: stem.track,
        description: wordsOf(stem.stemType),
        runtimeState: { id: stem.track.id, muted: true, solo: false, volume: 0.75, pan: 0 },
        fxDrawerOpen: false,
        isGenerating: false,
        isSplitting: false,
        cuePoints: inheritedCues,
        offsetSamples: 0,
        // Stems are derived from the processed file; the trim editor
        // operates on the raw Lyria output and is meaningful only on the
        // texture track itself, not on its stems.
        rawFilePath: null,
        rawCuePoints: null,
        trimWindow: null,
        trimDrawerOpen: false,
      }));

      setTracks(prev => [
        // Update original track: done splitting, now muted
        ...prev.map(t =>
          t.handle.id === trackId
            ? { ...t, isSplitting: false, runtimeState: { ...t.runtimeState, muted: true } }
            : t
        ),
        // Add stem tracks
        ...newStemTracks,
      ]);

      host.showToast('success', 'Stems separated', `Created ${result.stems.length} stem tracks (all muted)`);
    } catch (error: unknown) {
      setTracks(prev => prev.map(t =>
        t.handle.id === trackId ? { ...t, isSplitting: false } : t
      ));
      const msg = error instanceof Error ? error.message : 'Stem splitting failed';
      host.showToast('error', 'Stem split failed', msg);
    }
  }, [host, tracks, activeSceneId]);

  // ─── Push header content (+ Add button) to accordion header ─────
  const needsContract = !sceneContext?.hasContract;
  useEffect(() => {
    if (!onHeaderContent) return;
    const addDisabled = needsContract || !isConnected || !activeSceneId || tracks.length >= MAX_TRACKS;
    onHeaderContent(
      <div className="flex gap-1">
        {host.listImportableTracks && (
          <button
            data-testid="import-from-scene-stems-button"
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
            Import
          </button>
        )}
        <button
          data-testid="add-audio-track-button"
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
          + Add
        </button>
      </div>
    );
    return () => { onHeaderContent(null); };
  }, [onHeaderContent, isConnected, activeSceneId, tracks.length, handleAddTrack, needsContract, onOpenContract, host]);

  // ─── Push loading state to accordion header ────────────────────────
  useEffect(() => {
    if (!onLoading) return;
    onLoading(isLoadingTracks);
    return () => { onLoading(false); };
  }, [onLoading, isLoadingTracks]);

  // ─── Render ──────────────────────────────────────────────────────

  // No scene selected
  if (!activeSceneId) {
    return (
      <div data-testid="no-scene-placeholder-audio" className="flex items-center justify-center py-8">
        <button
          onClick={() => onSelectScene?.()}
          className="text-sas-muted text-xs hover:text-sas-accent transition-colors underline underline-offset-2"
        >
          Select a Scene
        </button>
      </div>
    );
  }

  // Scene selected but no contract generated yet
  // The placeholder replaces only an empty panel. A scene can hold this panel's tracks without a contract (an
  // agent's tool, an older or converted project); they play, so the rows still render under a notice and only
  // adding new tracks waits for a contract.
  const noContract = !sceneContext?.hasContract;
  if (noContract && tracks.length === 0) {
    return (
      <div data-testid="no-contract-placeholder-audio" className="flex items-center justify-center py-8">
        {host.listImportableTracks && (
          <ImportTrackModal
            host={host}
            open={importOpen}
            onClose={() => setImportOpen(false)}
            onImported={() => { void loadTracks(); }}
            testIdPrefix="stems-import"
          />
        )}
        <button
          onClick={() => onOpenContract?.()}
          className="text-sas-muted text-xs hover:text-sas-accent transition-colors underline underline-offset-2"
        >
          First, create a chord progression
        </button>
      </div>
    );
  }

  return (
    <div data-testid="audio-section" className="p-2 space-y-2">
      {noContract && (
        <div data-testid="no-contract-notice-audio" className="text-xs text-sas-muted text-center py-1">
          This scene has no chord progression: its tracks play, and new ones wait for one (in a new scene, or once these
          tracks are gone).
        </div>
      )}
      {host.listImportableTracks && (
        <ImportTrackModal
          host={host}
          open={importOpen}
          onClose={() => setImportOpen(false)}
          onImported={() => { void loadTracks(); }}
          testIdPrefix="stems-import"
        />
      )}
      {isLoadingTracks ? (
        <div className="text-sas-muted text-xs text-center py-4">Loading tracks...</div>
      ) : (
        tracks.map((track: AudioTrackState) => (
          <AudioTrackRow
            key={track.handle.id}
            track={track}
            host={host}
            levels={supportsMeters ? trackLevels : undefined}
            soloedOut={anySolo && !track.runtimeState.solo}
            isAuthenticated={isAuthenticated}
            stemSplitterAvailable={stemSplitterAvailable}
            onDescriptionChange={handleDescriptionChange}
            onGenerate={handleGenerate}
            onStopGenerating={generationStops.stop}
            onDelete={handleDeleteTrack}
            onMuteToggle={handleMuteToggle}
            onSoloToggle={handleSoloToggle}
            onVolumeChange={handleVolumeChange}
            onPanChange={handlePanChange}
            onToggleFxDrawer={toggleFxDrawer}
            onSplitStems={handleSplitStems}
            onOffsetChange={handleOffsetChange}
            onToggleTrimDrawer={toggleTrimDrawer}
            onCommitTrim={handleCommitTrim}
            fetchRawAudioBytes={fetchRawAudioBytes}
            projectBpm={sceneContext?.bpm ?? 120}
          />
        ))
      )}
    </div>
  );
}

// ============================================================================
// AudioTrackRow — inline sub-component
// ============================================================================

interface AudioTrackRowProps {
  track: AudioTrackState;
  /** Panel host — drives the drawer's third-party FX section (SDK 2.39.0). */
  host: PluginHost;
  isAuthenticated: boolean;
  stemSplitterAvailable: boolean;
  onDescriptionChange: (trackId: string, description: string) => void;
  onGenerate: (trackId: string) => void;
  onStopGenerating: (trackId: string) => void;
  onDelete: (trackId: string) => void;
  onMuteToggle: (trackId: string) => void;
  onSoloToggle: (trackId: string) => void;
  onVolumeChange: (trackId: string, volume: number) => void;
  onPanChange: (trackId: string, pan: number) => void;
  onToggleFxDrawer: (trackId: string) => void;
  onSplitStems: (trackId: string) => void;
  onOffsetChange: (trackId: string, offsetSamples: number) => void;
  onToggleTrimDrawer: (trackId: string) => void;
  onCommitTrim: (trackId: string, window: PluginTrimWindow) => Promise<void>;
  fetchRawAudioBytes: (filePath: string) => Promise<ArrayBuffer>;
  projectBpm: number;
  /** True when another track is soloed → this row is silenced; render it dimmed. */
  soloedOut?: boolean;
  /** Shared meter handle from `useTrackLevels`. When present, a thin peak meter
   *  welds to the bottom of the row. Omit to hide it (older hosts). */
  levels?: TrackLevelsHandle;
}

function AudioTrackRow({
  track,
  host,
  isAuthenticated,
  stemSplitterAvailable,
  onDescriptionChange,
  onGenerate,
  onStopGenerating,
  onDelete,
  onMuteToggle,
  onSoloToggle,
  onVolumeChange,
  onPanChange,
  onToggleFxDrawer,
  onSplitStems,
  onOffsetChange,
  onToggleTrimDrawer,
  onCommitTrim,
  fetchRawAudioBytes,
  projectBpm,
  soloedOut = false,
  levels,
}: AudioTrackRowProps): React.ReactElement {
  const {
    handle, description, runtimeState, fxDrawerOpen, isGenerating,
    isSplitting, cuePoints, offsetSamples, rawFilePath, rawCuePoints, trimWindow,
    trimDrawerOpen,
  } = track;
  const isMuted = runtimeState.muted;
  const isSoloed = runtimeState.solo;
  const currentVolume = runtimeState.volume;

  // Guard the (irreversible) delete behind a confirmation modal — the bare "x"
  // was one stray click away from losing an audio track.
  const [confirmDelete, setConfirmDelete] = useState(false);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      onGenerate(handle.id);
    }
  };

  return (
    <div data-testid="audio-track-input-wrapper" className="w-full">
      <div
        data-testid="audio-track-input"
        className={`relative flex items-stretch gap-1 p-2 ${levels ? 'rounded-t-sm' : 'rounded-sm'} border w-full overflow-hidden border-sas-border bg-sas-panel-alt`}
        style={{ borderLeftColor: '#6AF2C5', borderLeftWidth: '3px' }}
      >
        {/* Generating progress overlay */}
        {isGenerating && (
          <div className="absolute inset-0 z-20">
            <SorceryProgressBar isLoading={true} statusText="GENERATING AUDIO..." heightClass="h-full" />
          </div>
        )}

        {/* Splitting stems progress overlay */}
        {isSplitting && (
          <div className="absolute inset-0 z-20">
            <SorceryProgressBar isLoading={true} statusText="SPLITTING STEMS..." heightClass="h-full" />
          </div>
        )}

        {/* Waveform icon */}
        <div className="flex items-center gap-1 flex-shrink-0 relative z-10 self-stretch">
          <div className="w-6 h-6 flex items-center justify-center bg-sas-bg rounded-sm" title="Audio Track">
            <SoundWaves size={18} className="text-sas-accent" />
          </div>
        </div>

        {/* Description input with volume + FX underneath.
            Dimmed when soloed-out (silenced by another track's solo). */}
        <div
          className={`flex flex-col flex-1 min-w-0 relative z-10 transition-opacity ${soloedOut ? 'opacity-40' : ''}`}
          title={soloedOut ? 'Silenced — another track is soloed' : undefined}
        >
          <input
            type="text"
            data-testid="audio-description-input"
            value={description}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => onDescriptionChange(handle.id, e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Describe your audio..."
            disabled={isGenerating}
            className="sas-input w-full px-2 py-1 text-xs disabled:opacity-50 disabled:cursor-not-allowed"
          />
          <div className="flex items-center gap-2 mt-1">
            {handle.name && (
              <span className="text-[10px] text-sas-muted/75 truncate pl-2" title={handle.name}>
                {handle.name}
              </span>
            )}
            <VolumeSlider
              value={currentVolume}
              onChange={(vol: number) => onVolumeChange(handle.id, vol)}
              disabled={isGenerating}
              className="flex-shrink-0"
            />
            <PanSlider
              value={runtimeState.pan}
              onChange={(pan: number) => onPanChange(handle.id, pan)}
              className="w-16 flex-shrink-0"
            />
            <button
              data-testid="fx-button"
              onClick={() => onToggleFxDrawer(handle.id)}
              disabled={isGenerating}
              className={`px-1.5 py-0.5 text-[10px] font-semibold rounded-sm transition-colors border flex-shrink-0 ${
                isGenerating
                  ? 'bg-sas-panel border-sas-border text-sas-muted/30 cursor-not-allowed'
                  : fxDrawerOpen
                    ? 'bg-sas-accent border-sas-accent text-sas-bg'
                    : 'bg-sas-panel-alt border-sas-border text-sas-muted/75 hover:border-sas-accent hover:text-sas-accent'
              }`}
              title={fxDrawerOpen ? 'Hide FX controls' : 'Show FX controls'}
            >
              FX
            </button>
            <button
              data-testid="trim-edit-button"
              onClick={() => onToggleTrimDrawer(handle.id)}
              disabled={isGenerating || !rawFilePath}
              className={`px-1.5 py-0.5 text-[10px] font-semibold rounded-sm transition-colors border flex-shrink-0 ${
                isGenerating || !rawFilePath
                  ? 'bg-sas-panel border-sas-border text-sas-muted/30 cursor-not-allowed'
                  : trimDrawerOpen
                    ? 'bg-sas-accent border-sas-accent text-sas-bg'
                    : 'bg-sas-panel-alt border-sas-border text-sas-muted/75 hover:border-sas-accent hover:text-sas-accent'
              }`}
              title={
                !rawFilePath
                  ? 'Generate audio first to enable the trim editor'
                  : trimDrawerOpen
                    ? 'Hide trim editor'
                    : 'Edit trim window inside the raw output'
              }
            >
              EDIT
            </button>
            {stemSplitterAvailable && (
              <button
                data-testid="audio-stems-button"
                onClick={() => onSplitStems(handle.id)}
                disabled={isGenerating || isSplitting}
                className={`px-1.5 py-0.5 text-[10px] font-semibold rounded-sm transition-colors border flex-shrink-0 ${
                  isGenerating || isSplitting
                    ? 'bg-sas-panel border-sas-border text-sas-muted/30 cursor-not-allowed'
                    : 'bg-sas-panel-alt border-sas-border text-sas-muted/75 hover:border-sas-accent hover:text-sas-accent'
                }`}
                title={isSplitting ? 'Splitting...' : 'Split into stems (vocals, drums, bass, other)'}
              >
                {isSplitting ? '...' : 'STEMS'}
              </button>
            )}
          </div>
        </div>

        {/* Generate button */}
        {isGenerating ? (
          <StopGeneratingButton onStop={() => onStopGenerating(handle.id)} className="w-14 text-xs flex-shrink-0 relative z-10 self-stretch" />
        ) : (
          <button
            data-testid="audio-generate-button"
            onClick={() => onGenerate(handle.id)}
            disabled={!description.trim()}
            className={`w-14 rounded-sm text-xs font-medium transition-colors flex-shrink-0 relative z-10 border self-stretch flex items-center justify-center ${
              description.trim()
                ? 'bg-sas-accent/20 border-sas-accent text-sas-accent hover:bg-sas-accent hover:text-sas-bg'
                : 'bg-sas-panel border-sas-border text-sas-muted/50 cursor-not-allowed'
            }`}
            title="Generate Audio"
          >
            Create
          </button>
        )}

        {/* Mute/Solo buttons */}
        <div className="flex flex-col gap-0.5 flex-shrink-0 relative z-10 self-stretch justify-center">
          <button
            data-testid="audio-mute-button"
            onClick={() => onMuteToggle(handle.id)}
            disabled={isGenerating}
            className={`px-1.5 py-0.5 text-xs font-bold rounded transition-colors ${
              isGenerating
                ? 'bg-sas-panel text-sas-muted/50 cursor-not-allowed'
                : isMuted
                  ? 'bg-sas-danger text-sas-bg'
                  : 'bg-sas-panel-alt text-sas-muted hover:bg-sas-border'
            }`}
            title={isMuted ? 'Unmute track' : 'Mute track'}
            aria-pressed={isMuted}
          >
            M
          </button>
          <button
            data-testid="audio-solo-button"
            onClick={() => onSoloToggle(handle.id)}
            disabled={isGenerating}
            className={`px-1.5 py-0.5 text-xs font-bold rounded transition-colors ${
              isGenerating
                ? 'bg-sas-panel text-sas-muted/50 cursor-not-allowed'
                : isSoloed
                  ? 'bg-sas-brass text-sas-bg'
                  : 'bg-sas-panel-alt text-sas-muted hover:bg-sas-border'
            }`}
            title={isSoloed ? 'Unsolo track' : 'Solo track'}
            aria-pressed={isSoloed}
          >
            S
          </button>
        </div>

        {/* Delete button */}
        <button
          data-testid="audio-delete-button"
          onClick={() => setConfirmDelete(true)}
          className="text-sas-danger hover:text-sas-text px-1 transition-colors relative z-10 self-stretch flex items-center"
          title="Delete track"
        >
          x
        </button>
      </div>

      {/* Thin per-track peak meter, welded to the bottom of the row (cosmetic).
          Squared bottom when a drawer (offset / FX / trim) welds on below it. */}
      {levels && (
        <TrackMeterStrip
          levels={levels}
          trackId={handle.id}
          roundBottom={!(cuePoints || fxDrawerOpen || (trimDrawerOpen && rawFilePath))}
        />
      )}

      {/* Offset scrubber — only rendered when cue points are present.
          Hides for blank tracks (pre-generation) and stem tracks until
          per-stem cue propagation lands. See OffsetScrubber.tsx. */}
      {cuePoints && (
        <div
          data-testid="offset-scrubber-row"
          className="border border-t-0 border-sas-border bg-sas-panel-alt rounded-b-sm px-2 py-1.5"
        >
          <OffsetScrubber
            cuePoints={cuePoints}
            offsetSamples={offsetSamples}
            projectBpm={projectBpm}
            onChange={(offset: number) => onOffsetChange(handle.id, offset)}
            disabled={isGenerating || isSplitting}
          />
        </div>
      )}

      {/* FX Drawer */}
      {fxDrawerOpen && (
        <div data-testid="fx-drawer" className="border border-t-0 border-sas-border bg-sas-bg rounded-b-sm px-3 py-2 max-h-[180px] overflow-y-auto">
          <TrackExternalFxSection host={host} trackId={handle.id} disabled={isGenerating} />
        </div>
      )}

      {/* Trim Editor Drawer — only when raw metadata is present. Older
          tracks (generated before this feature shipped) silently skip. */}
      {trimDrawerOpen && rawFilePath && (
        <div className="border border-t-0 border-sas-border rounded-b-sm">
          <TrimEditorDrawer
            open={trimDrawerOpen}
            rawFilePath={rawFilePath}
            rawCuePoints={rawCuePoints}
            initialTrimWindow={trimWindow}
            fetchRawAudioBytes={fetchRawAudioBytes}
            onCommit={(window: PluginTrimWindow) => onCommitTrim(handle.id, window)}
            disabled={isGenerating || isSplitting}
          />
        </div>
      )}

      <ConfirmDialog
        open={confirmDelete}
        title="Delete track?"
        message={
          <>
            <span className="text-sas-text">{handle.name?.trim() || 'This track'}</span> will be
            deleted from this scene. Undo brings it back.
          </>
        }
        confirmLabel="Delete"
        onConfirm={() => {
          setConfirmDelete(false);
          onDelete(handle.id);
        }}
        onCancel={() => setConfirmDelete(false)}
        testIdPrefix="audio-delete-confirm"
      />
    </div>
  );
}

export default StemsPanel;
