/**
 * Vertical Scene Navigator Component
 *
 * Displays a vertical scroll-snap list of scenes.
 * Scenes snap to center when scrolling, but selection only occurs on click.
 *
 * Key behaviors:
 * - Vertical scroll with snap-to-center
 * - "Centered" scene is visually highlighted (scroll position)
 * - "Active" scene has selection glow (user clicked)
 * - No auto-selection on scroll
 */

import React, { useRef, useEffect, useCallback, useState, useMemo } from 'react';
import { Anchor, Boxes, Download, Loader2, Snowflake } from 'lucide-react';
import { ConfirmDialog } from '@signalsandsorcery/plugin-sdk';
import { Scene } from '../../music-engine/models/LoopProject';
import { compileLabSceneGlyph, type CompiledLabGlyph } from '../glyphs/glyph-compiler';
import { SceneCardGlyphBadge } from '../glyphs/SceneCardGlyphBadge';
import { parseExtractedBpm, isExtractedBpmDifferent } from '../../shared/utils/bpm-display';
import { SceneBarTrack } from './SceneBarTrack';
import type { SceneLoopRange } from '../../shared/utils/scene-loop-range';
import { freezeToggleView } from '../utils/freeze-toggle';
import { noteEdit } from '../utils/note-edit';
import { SceneLevelStrip } from './scene-level/SceneLevelStrip';
import { isComposingKey } from '../services/edit-command-router';
import type { SceneMeterStore } from './scene-level/scene-meter-store';

/**
 * Resolve a scene's display label by id (for transition from/to subtitles).
 * Falls back to '?' when the referenced scene was deleted.
 */
function sceneLabelById(scenes: Scene[], id: string | null | undefined): string {
  if (!id) return '?';
  return sceneLabel(scenes.find((x) => x.id === id));
}

/** What a person calls the scene. On a core project `scene.name` is its id. */
function sceneLabel(scene: Scene | undefined): string {
  return scene?.displayName || scene?.name || '?';
}

/**
 * Props for VerticalSceneNavigator
 */
interface VerticalSceneNavigatorProps {
  /** List of scenes to display */
  scenes: Scene[];
  /** Currently active/selected scene ID */
  activeSceneId: string | null;
  /** Callback when user clicks to select a scene (null to deselect) */
  onSceneSwitch: (sceneId: string | null) => void;
  /** Callback when user clicks add button */
  onSceneCreate: () => void;
  /** Callback when user deletes a scene (optional) */
  onSceneDelete?: (sceneId: string) => void;
  /** Callback when user duplicates a scene (optional) */
  onSceneDuplicate?: (sceneId: string) => void;
  /** Callback to export a single scene to Ableton (optional) */
  onExportSceneToAbleton?: (sceneId: string) => void;
  /**
   * Callback to bounce a single scene to a WAV file (optional). Presence
   * enables the download control on every scene row.
   */
  onExportSceneAudio?: (sceneId: string) => void;
  /** Scene id whose WAV bounce is currently running (busy spinner state). */
  exportingSceneId?: string | null;
  /**
   * Per-scene freeze aggregates (frozen/freezable synth tracks) keyed by DB
   * scene id — derived from track_freezes, never stored (deep-freeze §9).
   * Presence (with onSceneFreeze) enables the ❄ control on freezable scenes.
   */
  sceneFreezeStates?: Record<string, { frozen: number; freezable: number }>;
  /** Freeze (or unfreeze, when every freezable track is frozen) a whole scene. */
  onSceneFreeze?: (sceneId: string, unfreeze: boolean) => void;
  /** Scene id whose freeze batch is currently running (busy spinner state). */
  freezingSceneId?: string | null;
  /** Resolve false on a refused rename. Existing synchronous handlers may return void. */
  onSceneDisplayNameChange?: (sceneId: string, displayName: string | null) => unknown;
  /** Scene queued for next bar boundary (optional) */
  pendingSceneId?: string | null;
  /**
   * S-921 (D-726): the scene the deck's audio plays now (may differ from the selected scene while a switch is queued).
   * The progress bar always renders on it while playing.
   */
  playingSceneId?: string | null;
  /** S-921 (D-726): the scene the deck switches to at the end of the playing scene's loop (highlighted "Queued"). */
  queuedSceneId?: string | null;
  /** Playback state (optional) */
  isPlaying?: boolean;
  /** Playback progress within current scene (0-1 range) */
  playbackProgress?: number;
  /** Test ID prefix (optional) */
  testIdPrefix?: string;
  /** Current playing scene (for Main Out display on right deck) */
  currentPlayingScene?: Scene | null;
  /** Whether to show the current playing scene box (for right deck) */
  showCurrentPlayingBox?: boolean;
  /** Custom header label for the current playing box (Migration 016: "SELECTED TARGET" for right deck) */
  headerLabel?: string;
  /** Custom placeholder text when no scene is selected (Migration 016: "No scene selected" for right deck) */
  noSelectionText?: string;
  /** Whether to show the Add Scene button (default: true, hide on right deck) */
  showAddButton?: boolean;
  /** Puts Anchor Mix beside Add Scene. */
  onAnchorMix?: () => void;
  anchorMixDisabled?: boolean;
  /** Global project tempo (BPM) for dual BPM display */
  projectTempo?: number;
  /** Scene ID where tracks are pending load (deferred during playback) */
  loadingSceneId?: string | null;
  /**
   * EPHEMERAL sub-loop windows (loop markers) keyed by scene id; null/absent
   * = full-scene loop. Session-only playback state, never persisted.
   */
  sceneLoopRanges?: Record<string, SceneLoopRange | null>;
  /**
   * Present = each row's bar track grows draggable loop brackets.
   * commit=false fires on every drag move (optimistic), true on drop/clear.
   */
  onSceneLoopRangeChange?: (
    sceneId: string,
    range: SceneLoopRange | null,
    commit: boolean
  ) => void;
  /**
   * S-374 (D-166): each scene's LEVEL (dB by scene id; absent = 0). Presence of
   * `onSceneLevelChange` gives every row a level strip (fader + meter).
   */
  sceneLevels?: Record<string, number>;
  /** D-167: the part of a scene's level that is an older Match gain (arrangement only), when it has one. */
  sceneLegacyLevels?: Record<string, number>;
  onSceneLevelChange?: (sceneId: string, levelDb: number) => void;
  /** The engine predates scene levels: the faders show, disabled. */
  sceneLevelsDisabled?: boolean;
  /** The cards' meters (each strip reads its own scene). */
  sceneMeters?: SceneMeterStore;
  /** Optional pre-compiled Runepact Glyphs keyed by scene.id (includes track-layer detail). */
  sceneGlyphs?: Record<string, CompiledLabGlyph>;
}

/**
 * VerticalSceneNavigator Component
 *
 * Visual layout:
 * ┌───────────────────────┐
 * │ [Scene 1]             │
 * ├───────────────────────┤
 * │ [Scene 2] ← centered  │  (highlighted)
 * ├───────────────────────┤
 * │ [Scene 3] ← active    │  (glow border)
 * ├───────────────────────┤
 * │ [+ Add Scene]         │
 * └───────────────────────┘
 */
/**
 * CurrentPlayingSceneBox Sub-component
 *
 * Displays the currently playing scene on the Main Out (right) deck.
 * Non-interactive read-only display with same styling as scene list items.
 */
interface CurrentPlayingSceneBoxProps {
  scene: Scene;
  playbackProgress: number;
  testIdPrefix: string;
  /** Custom header label (Migration 016: "SELECTED TARGET" for right deck) */
  headerLabel?: string;
  /** Global project tempo (BPM) for dual BPM display */
  projectTempo?: number;
}

function CurrentPlayingSceneBox({
  scene,
  playbackProgress,
  testIdPrefix,
  headerLabel = 'Now Playing',
  projectTempo,
}: CurrentPlayingSceneBoxProps): React.ReactElement {
  const extractedBpm = parseExtractedBpm(scene.extractedBpm);
  const showExtractedBpm = projectTempo != null && isExtractedBpmDifferent(scene.extractedBpm, projectTempo);
  return (
    <div
      data-testid={`${testIdPrefix}-current-playing`}
      className="scene-picker-current-playing"
    >
      <div className="text-[10px] uppercase tracking-wider text-sas-accent font-medium mb-1.5">
        {headerLabel}
      </div>
      <div className="scene-picker-item active">
        <div className="scene-picker-item-content">
          <div className="flex flex-col flex-1 min-w-0">
            {/* Display name (or placeholder if not set) */}
            <span className={`text-sm font-medium truncate text-sas-accent ${!scene.displayName ? 'text-sas-muted/75 italic' : ''}`}>
              {scene.displayName || 'Scene Name'}
            </span>
            {/* Key + Bars + BPM */}
            <span className="text-xs text-sas-muted truncate">
              {/* S-485: a core scene may hold no key (null, or {} from the workstation's copy): show nothing rather than a blank key */}{scene.chordProgression.key?.tonic ? `${scene.chordProgression.key.tonic} ${scene.chordProgression.key.mode} • ` : ''}{scene.bars || 4} bars{projectTempo != null && (<>{' • '}{projectTempo} BPM</>)}{showExtractedBpm && (<span className="italic opacity-60">{' '}({extractedBpm} BPM)</span>)}
            </span>
          </div>
        </div>

        {/* Playback Progress Bar */}
        <div className="mt-2 w-full">
          <SceneBarTrack
            bars={scene.bars || 4}
            progress={playbackProgress}
            showProgress={true}
          />
        </div>
      </div>
    </div>
  );
}

export function VerticalSceneNavigator({
  scenes,
  activeSceneId,
  onSceneSwitch,
  onSceneCreate,
  onSceneDelete,
  onSceneDuplicate,
  onExportSceneToAbleton,
  onExportSceneAudio,
  exportingSceneId = null,
  sceneFreezeStates,
  onSceneFreeze,
  freezingSceneId = null,
  onSceneDisplayNameChange,
  pendingSceneId = null,
  playingSceneId = null,
  queuedSceneId = null,
  isPlaying = false,
  playbackProgress = 0,
  testIdPrefix = 'vertical-scene-nav',
  currentPlayingScene,
  showCurrentPlayingBox = false,
  headerLabel = 'Now Playing',
  noSelectionText = 'No scene playing',
  showAddButton = true,
  onAnchorMix,
  anchorMixDisabled = false,
  projectTempo,
  loadingSceneId = null,
  sceneLoopRanges,
  onSceneLoopRangeChange,
  sceneLevels,
  sceneLegacyLevels,
  onSceneLevelChange,
  sceneLevelsDisabled = false,
  sceneMeters,
  sceneGlyphs,
}: VerticalSceneNavigatorProps): React.ReactElement {
  const containerRef = useRef<HTMLDivElement>(null);
  const [centeredSceneId, setCenteredSceneId] = useState<string | null>(null);
  // Local state for editing display names (keyed by scene ID)
  const [editingDisplayNames, setEditingDisplayNames] = useState<Record<string, string>>({});
  // Suppresses onBlur save when Escape cancels an inline rename
  const cancelledRenameIdRef = useRef<string | null>(null);
  const renames = useRef(new Map<string, { value: string | null; done: Promise<boolean> }>());
  const refusedNames = useRef(new Map<string, string | null>());
  const copying = useRef<object | null>(null);
  // A name is saved when its field is left. Until then its note keeps it, for a page that is gone before.
  const nameNotes = useRef(new Map<string, { value: string | null; forget: () => void }>());
  const noteName = (id: string, value?: string | null): void => {
    const previous = nameNotes.current.get(id);
    nameNotes.current.delete(id);
    if (value !== undefined) nameNotes.current.set(id, { value, forget: noteEdit('loopProject.updateSceneDisplayName', [id, value]) });
    previous?.forget();
  };
  const lifetime = useRef<object>({});
  React.useLayoutEffect(() => () => {
    lifetime.current = {};
    renames.current.clear();
    refusedNames.current.clear();
  }, []);
  React.useLayoutEffect(() => () => { copying.current = null; }, [activeSceneId]);

  // Blur and the subsequent click must join the same write. Serialize a newer
  // edit behind an older one, even when the user restores the original value.
  function saveName(id: string, value: string | null): Promise<boolean> {
    const previous = renames.current.get(id);
    if (previous?.value === value) return previous.done;
    const owner = lifetime.current;
    const done = (async () => {
      if (previous) await previous.done;
      if (owner !== lifetime.current || !onSceneDisplayNameChange) return false;
      try { return (await onSceneDisplayNameChange(id, value)) !== false; }
      catch { return false; }
    })();
    const entry = { value, done };
    refusedNames.current.delete(id);
    renames.current.set(id, entry);
    void done.then(accepted => {
      if (renames.current.get(id) !== entry) return;
      renames.current.delete(id);
      if (!accepted) {
        refusedNames.current.set(id, value);
        return;
      }
      // Saved: show the scene's own name again. It can differ from what was typed (a cleared name becomes the default
      // one), so the effect below, which waits for the two to be equal, would keep the box blank.
      setEditingDisplayNames(prev => {
        if (prev[id] === undefined || (prev[id].trim() || null) !== value) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
    });
    return done;
  }

  async function duplicate(scene: Scene): Promise<void> {
    if (copying.current || !onSceneDuplicate) return;
    const request = {};
    copying.current = request;
    try {
      const draft = editingDisplayNames[scene.id];
      const name = draft?.trim() || null;
      // A fast refusal can settle between blur and click. Only an explicit
      // rename retry may resubmit that edit.
      if (draft !== undefined && refusedNames.current.get(scene.id) === name) return;
      const pending = renames.current.get(scene.id);
      const saved = draft !== undefined && (pending || name !== (scene.displayName ?? null))
        ? saveName(scene.id, name) : pending?.done;
      if (saved && !(await saved)) return;
      if (copying.current === request) await onSceneDuplicate(scene.id);
    } finally {
      if (copying.current === request) copying.current = null;
    }
  }
  // Scene queued for deletion — drives the confirm modal (null = closed).
  const [scenePendingDelete, setScenePendingDelete] = useState<{ id: string; name: string } | null>(null);

  // Sync local editing state with scene display names from props
  // This clears local state when the parent confirms the save (scene.displayName updates)
  useEffect(() => {
    setEditingDisplayNames(prev => {
      const next = { ...prev };
      let changed = false;

      // For each scene, if its displayName now matches our local edit, clear the local state
      scenes.forEach(scene => {
        if (prev[scene.id] !== undefined) {
          const localValue = prev[scene.id].trim() || null;
          const propValue = scene.displayName ?? null;
          if (localValue === propValue) {
            delete next[scene.id];
            changed = true;
          }
        }
      });

      return changed ? next : prev;
    });
  }, [scenes]);

  // Sort scenes by position
  const sortedScenes = [...scenes].sort((a, b) => a.position - b.position);

  // Fallback memoized Glyphs for standalone VerticalSceneNavigator mounts (0 WebGL, O(scenes))
  const resolvedGlyphs = useMemo((): Record<string, CompiledLabGlyph> => {
    const map: Record<string, CompiledLabGlyph> = {};
    for (const sc of scenes) {
      map[sc.id] = sceneGlyphs?.[sc.id] ?? compileLabSceneGlyph(sc, [], [], scenes);
    }
    return map;
  }, [scenes, sceneGlyphs]);

  /**
   * Set up Intersection Observer to detect centered scene
   */
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    // Create observer with root margin to detect center intersection
    const observer = new IntersectionObserver(
      (entries) => {
        // Find the entry that is most centered (highest intersection ratio near center)
        let bestEntry: IntersectionObserverEntry | null = null;
        let bestRatio = 0;

        entries.forEach((entry) => {
          if (entry.isIntersecting && entry.intersectionRatio > bestRatio) {
            bestRatio = entry.intersectionRatio;
            bestEntry = entry;
          }
        });

        if (bestEntry !== null) {
          const sceneId = ((bestEntry as IntersectionObserverEntry).target as HTMLElement).dataset.sceneId;
          if (sceneId) {
            setCenteredSceneId(sceneId);
          }
        }
      },
      {
        root: container,
        rootMargin: '-40% 0px -40% 0px', // Only intersect with middle 20%
        threshold: [0, 0.25, 0.5, 0.75, 1],
      }
    );

    // Observe all scene items
    const sceneItems = container.querySelectorAll('[data-scene-id]');
    sceneItems.forEach((item) => observer.observe(item));

    return () => {
      observer.disconnect();
    };
  }, [scenes]); // Re-run when scenes change

  /**
   * Scroll the active scene into the center of the container when selection changes
   */
  useEffect(() => {
    if (!activeSceneId || !containerRef.current) return;

    const container = containerRef.current;
    const activeElement = container.querySelector(`[data-scene-id="${activeSceneId}"]`);
    if (activeElement && typeof activeElement.scrollIntoView === 'function') {
      activeElement.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [activeSceneId]);

  /**
   * Handle scene click - toggle selection (clicking active scene deselects it)
   */
  const handleSceneClick = useCallback(
    (sceneId: string) => {
      // Toggle: if clicking the already-active scene, deselect it (pass null)
      if (sceneId === activeSceneId) {
        onSceneSwitch(null);
      } else {
        onSceneSwitch(sceneId);
      }
    },
    [onSceneSwitch, activeSceneId]
  );

  /**
   * Handle keyboard navigation - toggle selection like click
   */
  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent, sceneId: string) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        // Toggle: if pressing Enter/Space on active scene, deselect it
        if (sceneId === activeSceneId) {
          onSceneSwitch(null);
        } else {
          onSceneSwitch(sceneId);
        }
      }
    },
    [onSceneSwitch, activeSceneId]
  );

  /**
   * Handle delete click — open the styled confirm modal (mirrors the SDK
   * track/crossfade/fade delete confirmations). Deletion happens on confirm.
   */
  const handleDeleteClick = useCallback(
    (sceneId: string, sceneName: string) => {
      if (!onSceneDelete || scenes.length <= 1) return;
      setScenePendingDelete({ id: sceneId, name: sceneName });
    },
    [onSceneDelete, scenes.length]
  );

  return (
    <div
      data-testid={testIdPrefix}
      className="flex flex-col h-full overflow-hidden"
    >
      {/* Scrollable scene list */}
      <div
        ref={containerRef}
        data-testid={`${testIdPrefix}-container`}
        className="scene-picker-container flex-1"
      >
        {sortedScenes.map((scene) => {
          const isActive = scene.id === activeSceneId;
          const isCentered = scene.id === centeredSceneId;
          const isPending = pendingSceneId === scene.id;
          // S-921: queued = the deck switches to it at the end of the playing loop; the progress bar stays on the
          // scene the audio plays (the selection when nothing else plays).
          const isQueued = isPlaying && queuedSceneId === scene.id && playingSceneId !== scene.id;
          const progressSceneId = isPlaying && playingSceneId ? playingSceneId : activeSceneId;
          const showsProgress = scene.id === progressSceneId;
          const isLoadingTracks = loadingSceneId === scene.id;
          // Transition-as-scene (Migration 073)
          const isTransition = scene.sceneType === 'transition';
          const transitionFrom = isTransition ? sceneLabelById(scenes, scene.transitionFromSceneId) : '';
          const transitionTo = isTransition ? sceneLabelById(scenes, scene.transitionToSceneId) : '';
          // Per-scene meter (Migration 078): badge ONLY for non-4/4 scenes so
          // existing (all-4/4) projects see zero visual change.
          const sceneMeter = scene.timeSignature ?? '4/4';
          const showMeterBadge = sceneMeter !== '4/4';

          return (
            <div
              key={scene.id}
              data-testid={`${testIdPrefix}-scene`}
              data-scene-id={scene.id}
              data-active={isActive ? 'true' : 'false'}
              data-queued={isQueued ? 'true' : 'false'}
              data-playing={isPlaying && showsProgress ? 'true' : 'false'}
              role="button"
              tabIndex={0}
              aria-current={isActive}
              className={`
                scene-picker-item
                ${isCentered ? 'centered' : ''}
                ${isActive ? 'active' : ''}
                ${isQueued ? 'queued' : ''}
                ${isPending && isPlaying && !isQueued && !queuedSceneId ? 'animate-pulse border-sas-brass/60' : ''}
              `}
              onClick={() => handleSceneClick(scene.id)}
              onKeyDown={(e) => handleKeyDown(e, scene.id)}
              title={
                isLoadingTracks
                  ? `${sceneLabel(scene)} (tracks loading after playback stops)`
                  : isQueued
                    ? `${sceneLabel(scene)} (queued: starts at bar 1 when the playing scene finishes its loop)`
                  : isActive
                    ? `${sceneLabel(scene)} (active)`
                    : isPending && isPlaying
                      ? `${sceneLabel(scene)} (switching at next bar...)`
                      : sceneLabel(scene)
              }
            >
              <div className="scene-picker-item-content">
                {resolvedGlyphs[scene.id] && (
                  <SceneCardGlyphBadge
                    glyph={resolvedGlyphs[scene.id]}
                    isActive={isActive}
                    testId={`${testIdPrefix}-glyph-badge-${scene.id}`}
                  />
                )}
                <div className="flex flex-col flex-1 min-w-0">
                  {/* Top row: Editable display name - auto-sizes to fit content */}
                  <input
                    type="text"
                    aria-label="Scene name"
                    className={`
                      text-sm font-medium bg-transparent border-none outline-none max-w-full text-ellipsis max-sm:py-2 max-sm:-my-2
                      focus:ring-1 focus:ring-sas-accent/50 rounded px-0.5 -mx-0.5
                      ${isActive ? 'text-sas-accent' : 'text-sas-text max-sm:pointer-events-none'}
                      placeholder:text-sas-muted/60 placeholder:italic
                    `}
                    style={{
                      // Auto-size width: use character count with min/max constraints
                      width: `${Math.max(
                        11, // Minimum 11ch to fit "Scene Name" placeholder (10 chars + padding)
                        Math.min(
                          20, // Maximum 20ch to prevent overflow
                          (editingDisplayNames[scene.id] ?? scene.displayName ?? '').length + 1
                        )
                      )}ch`
                    }}
                    value={editingDisplayNames[scene.id] ?? scene.displayName ?? ''}
                    placeholder="Scene Name"
                    onChange={(e) => {
                      refusedNames.current.delete(scene.id);
                      if (scene.id === activeSceneId) copying.current = null;
                      noteName(scene.id, e.target.value.trim() || null);
                      setEditingDisplayNames(prev => ({
                        ...prev,
                        [scene.id]: e.target.value
                      }));
                    }}
                    onBlur={(e) => {
                      if (cancelledRenameIdRef.current === scene.id) {
                        cancelledRenameIdRef.current = null;
                        noteName(scene.id);
                        return;
                      }
                      const newDisplayName = e.target.value.trim() || null;
                      // Only save if there's a change
                      if (newDisplayName !== (scene.displayName ?? null) || renames.current.has(scene.id)) {
                        void saveName(scene.id, newDisplayName).finally(() => { if (nameNotes.current.get(scene.id)?.value === newDisplayName) noteName(scene.id); });
                        // Note: Don't clear local state here - let the useEffect handle it
                        // when the parent confirms the save by updating scene.displayName
                      } else {
                        // No change - clear local editing state immediately
                        noteName(scene.id);
                        setEditingDisplayNames(prev => {
                          const next = { ...prev };
                          delete next[scene.id];
                          return next;
                        });
                      }
                    }}
                    onKeyDown={(e) => {
                      if (isComposingKey(e.nativeEvent)) {
                        // the input method's own Enter or Escape
                      } else if (e.key === 'Enter') {
                        e.currentTarget.blur();
                      } else if (e.key === 'Escape') {
                        // Reset to original value without triggering onBlur save
                        cancelledRenameIdRef.current = scene.id;
                        setEditingDisplayNames(prev => {
                          const next = { ...prev };
                          delete next[scene.id];
                          return next;
                        });
                        e.currentTarget.blur();
                      }
                      // Prevent scene selection on input keydown
                      e.stopPropagation();
                    }}
                    onClick={(e) => e.stopPropagation()} // Prevent scene selection when clicking input
                  />
                  {/* Transition badge (transition-as-scene, Migration 073) */}
                  {isTransition && (
                    <span
                      data-testid={`${testIdPrefix}-transition-badge`}
                      className="inline-flex items-center self-start text-[9px] uppercase tracking-wider font-semibold px-1.5 py-0.5 rounded-sm mt-0.5 mb-0.5 bg-sas-brass/10 text-sas-brass"
                      title={`Transition: ${transitionFrom} → ${transitionTo}`}
                    >
                      ⇄ Transition
                    </span>
                  )}
                  {/* Meter badge (Migration 078) — non-4/4 scenes only; reuses
                      the transition badge's pill styling in accent colors */}
                  {showMeterBadge && (
                    <span
                      data-testid={`${testIdPrefix}-meter-badge`}
                      className="inline-flex items-center self-start text-[9px] uppercase tracking-wider font-semibold px-1.5 py-0.5 rounded-sm mt-0.5 mb-0.5 bg-sas-accent/10 text-sas-accent"
                      title={`Time signature: ${sceneMeter}`}
                    >
                      {sceneMeter}
                    </span>
                  )}
                  {/* Bottom row: transition flow (from → to), or Key + Bars + BPM */}
                  {isTransition ? (
                    <span
                      className="text-xs text-sas-text truncate"
                      data-testid={`${testIdPrefix}-transition-subtitle`}
                    >
                      {transitionFrom} → {transitionTo}
                      <span className="text-sas-muted">{' • '}{scene.bars || 4} bars</span>
                    </span>
                  ) : (
                    <span className="text-xs text-sas-muted truncate">
                      {/* S-485: a core scene may hold no key (null, or {} from the workstation's copy): show nothing rather than a blank key */}{scene.chordProgression.key?.tonic ? `${scene.chordProgression.key.tonic} ${scene.chordProgression.key.mode} • ` : ''}{scene.bars || 4} bars{projectTempo != null && (<>{' • '}{projectTempo} BPM</>)}{projectTempo != null && isExtractedBpmDifferent(scene.extractedBpm, projectTempo) && (<span className="italic opacity-60">{' '}({parseExtractedBpm(scene.extractedBpm)} BPM)</span>)}
                    </span>
                  )}
                </div>

                {/* Generation failed indicator (Migration 024) */}
                {scene.generationStatus === 'failed' && (
                  <div
                    data-testid={`${testIdPrefix}-error-indicator`}
                    className="p-1 text-sas-danger cursor-help"
                    title={`Generation failed: ${scene.generationError || 'Unknown error'}`}
                  >
                    <svg
                      className="w-4 h-4"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                      strokeWidth={2}
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"
                      />
                    </svg>
                  </div>
                )}

                {/* Freeze this scene (batch over its tracks; deep-freeze §9).
                    ❄ count shows n/m frozen; when everything is frozen the
                    button flips to unfreeze. Transition scenes report zero
                    freezable tracks and get no control. */}
                {onSceneFreeze && (sceneFreezeStates?.[scene.id]?.freezable ?? 0) > 0 && (() => {
                  const agg = sceneFreezeStates![scene.id];
                  // S-157: one rule (freeze-toggle.ts) — n<m freezes the rest, m/m unfreezes all, a
                  // stuck freeze pass offers the unfreeze; while a batch runs a click does nothing.
                  const busy = freezingSceneId === scene.id;
                  const view = freezeToggleView(agg, scene.id, `"${sceneLabel(scene)}"`, { here: busy, elsewhere: freezingSceneId != null && !busy });
                  const allFrozen = view.intent === 'unfreeze';
                  return (
                    <button
                      data-testid={`${testIdPrefix}-freeze-btn-${scene.id}`}
                      disabled={view.disabled}
                      aria-label={view.busyLabel ?? view.stuckLabel ?? view.title}
                      className={`p-1 rounded transition-colors flex items-center gap-0.5 ${
                        busy
                          ? 'text-sas-muted/40 cursor-wait'
                          : allFrozen
                            ? 'text-sas-accent hover:bg-sas-accent/10'
                            : agg.frozen > 0
                              ? 'text-sas-accent/70 hover:text-sas-accent hover:bg-sas-accent/10'
                              : 'text-sas-muted hover:text-sas-accent hover:bg-sas-accent/10'
                      }`}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (view.intent) onSceneFreeze(scene.id, view.intent === 'unfreeze');
                      }}
                      title={view.title}
                    >
                      <Snowflake className={`w-4 h-4 ${busy ? 'animate-pulse' : ''}`} />
                      {/* S-124: while this scene's batch runs the count shows from 0/N, ticking per track. */}
                      {(agg.frozen > 0 || busy) && (
                        <span
                          className="text-[9px] leading-none"
                          data-testid={`${testIdPrefix}-freeze-count-${scene.id}`}
                        >
                          {agg.frozen}/{agg.freezable}
                          {busy ? '…' : ''}
                        </span>
                      )}
                      {/* S-158: a stuck freeze pass says its way out on the button itself. */}
                      {view.stuckLabel && (
                        <span
                          className="text-[9px] leading-none whitespace-nowrap"
                          data-testid={`${testIdPrefix}-freeze-stuck-${scene.id}`}
                        >
                          {view.stuckLabel}
                        </span>
                      )}
                    </button>
                  );
                })()}

                {/* Bounce this scene to a WAV file (available on every row).
                    Reuses the cached render when one exists, otherwise
                    renders fresh via audio:exportScene. */}
                {onExportSceneAudio && (() => {
                  const busy = exportingSceneId === scene.id;
                  return (
                    <button
                      data-testid={`${testIdPrefix}-export-audio-btn-${scene.id}`}
                      disabled={busy}
                      className={`p-1 rounded transition-colors ${
                        busy
                          ? 'text-sas-muted/40 cursor-wait'
                          : 'text-sas-muted hover:text-sas-accent hover:bg-sas-accent/10'
                      }`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onExportSceneAudio(scene.id);
                      }}
                      aria-label={busy ? 'Exporting scene as WAV' : `Export "${sceneLabel(scene)}" as WAV`}
                      title={busy ? 'Exporting…' : `Export "${sceneLabel(scene)}" as WAV`}
                    >
                      {busy ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : (
                        <Download className="w-4 h-4" />
                      )}
                    </button>
                  );
                })()}

                {/* Export this scene to Ableton (available on every row) */}
                {onExportSceneToAbleton && (
                  <button
                    data-testid={`${testIdPrefix}-export-ableton-btn-${scene.id}`}
                    className="
                      p-1 rounded text-sas-muted hover:text-sas-accent
                      hover:bg-sas-accent/10 transition-colors
                    "
                    onClick={(e) => {
                      e.stopPropagation();
                      onExportSceneToAbleton(scene.id);
                    }}
                    aria-label={`Export "${sceneLabel(scene)}" to Ableton`}
                    title={`Export "${sceneLabel(scene)}" to Ableton`}
                  >
                    <Boxes className="w-4 h-4" />
                  </button>
                )}

                {/* Duplicate button (only show on active scene) */}
                {isActive && onSceneDuplicate && (
                  <button
                    data-testid={`${testIdPrefix}-duplicate-btn`}
                    className="
                      min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0
                      inline-flex items-center justify-center p-1 rounded text-sas-muted hover:text-sas-accent
                      hover:bg-sas-accent/10 transition-colors
                    "
                    onClick={(e) => {
                      e.stopPropagation();
                      void duplicate(scene);
                    }}
                    aria-label={`Duplicate ${sceneLabel(scene)}`}
                    title={`Duplicate ${sceneLabel(scene)}`}
                  >
                    <svg
                      className="w-4 h-4"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                      strokeWidth={2}
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"
                      />
                    </svg>
                  </button>
                )}

                {/* Delete button (only show on active scene when more than 1 scene) */}
                {isActive && onSceneDelete && scenes.length > 1 && (
                  <button
                    data-testid={`${testIdPrefix}-delete-btn`}
                    className="
                      min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0
                      inline-flex items-center justify-center p-1 rounded text-sas-muted hover:text-sas-danger
                      hover:bg-sas-danger/10 transition-colors
                    "
                    onClick={(e) => {
                      e.stopPropagation();
                      handleDeleteClick(scene.id, sceneLabel(scene));
                    }}
                    aria-label={`Delete ${sceneLabel(scene)}`}
                    title={`Delete ${sceneLabel(scene)}`}
                  >
                    <svg
                      className="w-4 h-4"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                      strokeWidth={2}
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
                      />
                    </svg>
                  </button>
                )}

                {/* S-921: queued indicator */}
                {isQueued && (
                  <span
                    data-testid={`${testIdPrefix}-queued-label`}
                    className="ml-1 px-1.5 py-px text-[10px] font-medium uppercase tracking-wide rounded-sm border border-dashed border-sas-accent text-sas-accent animate-pulse"
                  >
                    Queued
                  </span>
                )}

                {/* Pending indicator (legacy engines without the queue state) */}
                {isPending && isPlaying && !queuedSceneId && !isQueued && (
                  <span className="text-[10px] text-sas-brass font-medium animate-pulse">
                    → Next
                  </span>
                )}
              </div>

              {/* S-374: the scene's level — fader + meter (heard everywhere the scene plays). */}
              {onSceneLevelChange && (
                <div className="mt-1.5 w-full">
                  <SceneLevelStrip
                    sceneId={scene.id}
                    label={`Volume of ${sceneLabel(scene)}`}
                    levelDb={sceneLevels?.[scene.id] ?? 0}
                    legacyDb={sceneLegacyLevels?.[scene.id] ?? 0}
                    onChange={(levelDb: number): void => onSceneLevelChange(scene.id, levelDb)}
                    disabled={sceneLevelsDisabled}
                    meters={sceneMeters}
                    testId={`${testIdPrefix}-level`}
                  />
                </div>
              )}

              {/* Playback Progress Bar - always rendered for stable height.
                  With loop-bracket editing enabled the track stays visible on
                  every row (dimmed when inactive) so markers are settable on
                  non-playing scenes; otherwise legacy active-only visibility. */}
              <div
                className={`mt-2 w-full ${
                  showsProgress
                    ? 'opacity-100'
                    : onSceneLoopRangeChange
                      ? 'opacity-60'
                      : 'opacity-0'
                }`}
              >
                <SceneBarTrack
                  bars={scene.bars || 4}
                  progress={playbackProgress}
                  showProgress={showsProgress}
                  loopRange={sceneLoopRanges?.[scene.id] ?? null}
                  onLoopRangeChange={
                    onSceneLoopRangeChange
                      ? (range, commit) => onSceneLoopRangeChange(scene.id, range, commit)
                      : undefined
                  }
                  testId={`${testIdPrefix}-bar-track`}
                />
              </div>
            </div>
          );
        })}
      </div>

      {/* Current Playing Scene Box - only show on right deck (Main Out) */}
      {showCurrentPlayingBox && currentPlayingScene && (
        <CurrentPlayingSceneBox
          scene={currentPlayingScene}
          playbackProgress={playbackProgress}
          testIdPrefix={testIdPrefix}
          headerLabel={headerLabel}
          projectTempo={projectTempo}
        />
      )}

      {/* Placeholder when no current playing scene on right deck */}
      {showCurrentPlayingBox && !currentPlayingScene && (
        <div
          data-testid={`${testIdPrefix}-current-playing-placeholder`}
          className="scene-picker-current-playing"
        >
          <div className="text-[10px] uppercase tracking-wider text-sas-muted font-medium mb-1.5">
            {headerLabel}
          </div>
          <div className="scene-picker-item opacity-50">
            <div className="scene-picker-item-content">
              <span className="text-sm text-sas-muted italic">
                {noSelectionText}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Add scene button at bottom (hidden on right deck) */}
      {showAddButton && (
        <div className="scene-picker-footer">
          <button
            data-testid={`${testIdPrefix}-add-btn`}
            className="scene-picker-add-btn min-h-[36px] sm:min-h-0"
            onClick={onSceneCreate}
            title="Create new scene"
          >
            <svg
              className="w-4 h-4"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
            </svg>
            <span>Add Scene</span>
          </button>
          {onAnchorMix && (
            <button type="button" data-testid={`${testIdPrefix}-anchor-mix-btn`} className="scene-picker-add-btn min-h-[36px] disabled:opacity-40" disabled={anchorMixDisabled} onClick={onAnchorMix} title="Anchor Mix: set a reference track to a target peak and move every fader with it">
              <Anchor className="w-4 h-4" />
              <span>Anchor Mix</span>
            </button>
          )}
        </div>
      )}

      {/* Delete-scene confirmation (styled modal, mirrors track/crossfade/fade delete) */}
      <ConfirmDialog
        open={scenePendingDelete !== null}
        title="Delete scene?"
        message={
          <>
            <span className="text-sas-text">{scenePendingDelete?.name?.trim() || 'This scene'}</span>{' '}
            will be deleted, with its chords and its tracks. Undo brings it back.
          </>
        }
        confirmLabel="Delete"
        onConfirm={() => {
          if (scenePendingDelete) {
            onSceneDelete?.(scenePendingDelete.id);
          }
          setScenePendingDelete(null);
        }}
        onCancel={() => setScenePendingDelete(null)}
        testIdPrefix="scene-delete-confirm"
      />
    </div>
  );
}

export default VerticalSceneNavigator;
