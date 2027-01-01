import { tempoHeldByScenes } from '../utils/tempo-held';
import { coreContractViewFields } from '../../music-engine/services/core-scene-contract-view';
import { cutText } from '../../shared/cut-text';
import { writeContractWhole } from './loop-workstation/contract-write';
import { newPageUndoStep } from '../../shared/utils/page-undo-step';
import { recordDiagnostic } from '../services/browserDiagnostics';
import type { CoreSceneContractView } from '../../shared/types/core-scene-contract';
/**
 * Loop Workstation Component
 * Displays below the existing NLP command bar
 * Feature-flagged and only visible when ENABLE_LOOP_WORKSTATION is true
 * Force rebuild: 2024-09-20 16:32
 */

import React, { useEffect, useState, useRef, useMemo, useCallback } from 'react';
import { isFingerPage, useFingerPage } from '../utils/fingerPage';
import { whenQuiet } from '../utils/when-quiet';
import { abletonSent } from '../utils/ableton-sent';
import { subscribeCoreDocumentReload, windowDomainEvents } from '../utils/core-document-reload';
import { useDesktopSceneGlyphs } from '../hooks/useDesktopSceneGlyphs';
import { subscribePluginPanelRefresh } from '../utils/plugin-panel-refresh';
import { LoopProjectService } from '../../music-engine/services/loop-project-service';
import { LoopProject, LoopTrack, Scene, Key } from '../../music-engine/models/LoopProject';
import type { InstrumentType } from '../../music-engine/constants/instrument-classification';
import { generateChordProgression } from '../../music-engine/services/chord-progression-generator';
import { VerticalSceneNavigator } from './VerticalSceneNavigator';
import { Anchor } from 'lucide-react';
import { CreateTransitionModal } from './CreateTransitionModal';
import { AnchorMixModal } from './AnchorMixModal';
import type { AnchorMixPlan, AnchorMixSceneTrack } from '../../shared/types/anchor-mix.types';
import { AccordionSection } from './AccordionSection';
import { MasterStrip } from './MasterStrip';
import { MasterFxDrawer } from './MasterFxDrawer';
import { useArrangementPlaying, useMasterMonitor } from '../hooks/useMasterMonitor';
import { holdThreeGlyphs } from '../glyphs/three-glyph-bridge';
import { useConnection } from '../contexts/ConnectionContext';
import { useAppSelector } from '../store/hooks';
import type { AudioTrack } from '../../shared/types/audio-track.types';
import { createKeyedSingleFlight } from '../../shared/utils/keyed-single-flight';
import { chordSlotToString, collapseSlotRuns } from '../../shared/utils/chord-grid';
import { tryParseTimeSignature } from '../../shared/utils/time-signature';
import { getSceneDisplayName } from '../../shared/utils/scene-display-name';
import { ALLOWED_SCENE_BARS } from '../../music-engine/services/transition-bars';
import { SceneMeterSelect } from './SceneMeterSelect';
import { runTimeSignatureChange } from './loop-workstation/time-signature-change';
import { getSceneBarsButtonState, type SceneBarOption } from './loop-workstation/scene-bars-button';
import { ContractWords } from './loop-workstation/contract-input-restore';
import { describedWords } from './loop-workstation/contract-notice';
import { getTransitionButtonState, hostSupportsTransitions } from './loop-workstation/transition-button';
import { resolveEffectiveAuth } from '../services/browserModeAuth';
import { useAccordionState, AccordionSectionId } from '../hooks/useAccordionState';
import { consumeExpandSection } from '../orchestration/expand-section-buffer';
import { useDeck, type SceneDeckId } from '../contexts/DeckContext';
import { SceneSelectionSupersededError } from '../../music-engine/services/loop-project-mixins/scene-chord';
import { useDesktopTempo } from '../hooks/useDesktopTempo';
import { useBinding } from '../contexts/BindingContext';
import { isBrowserShimActive } from '../services/browserModeAuth';
import { uiDeckIdToEngineId } from '../../shared/types/deck.types';
import { useDeckBarIndex } from '../hooks/useDeckBarIndex';
import { useSceneQueue } from '../hooks/useSceneQueue';
import { CHOOSE_A_SCENE, useChosenScene } from '../hooks/useChosenScene';
import { useDeckFollowsActiveScene } from '../hooks/useDeckFollowsActiveScene';
import { useToast } from '../contexts/ToastContext';
import { reportTrackLoadResult } from '../utils/audio-track-load-report';
import { ChordProgressionBar } from './ChordProgressionBar';
import { SorceryProgressBar } from './SorceryProgressBar';
import { SceneTab } from './SceneTab';
import {
  compileLabSceneGlyph,
  type BrowserGlyphTrackInput,
  type CompiledLabGlyph,
} from '../glyphs/glyph-compiler';
import { getBrowserPluginStateStore } from '../services/browserPluginState';
import { ImportSamplesButton } from './ImportSamplesButton';
import { DownloadSampleLibraryButton } from './DownloadSampleLibraryButton';
import type { DbSample, DbSampleTrack } from '../../shared/types/sample-library.types';
import { PluginAccordionSection } from './PluginAccordionSection';
import { MissingPluginsBanner, type MissingPluginEntry } from './MissingPluginsBanner';
import { MissingPluginAccordionSection } from './MissingPluginAccordionSection';
import { RendererPluginHost } from '../services/renderer-plugin-host';
import type { GeneratorPlugin, PluginManifest, PluginSceneContext } from '../../shared/types/plugin-sdk.types';
// Manifests ride along with the plugin classes (same package roots the main
// process imports in src/plugins/index.ts) — the renderer needs each
// `supportedTimeSignatures` declaration for the panel meter gate.
import { StemsPlugin, stemsManifest } from '@signalsandsorcery/stems';
import { Prompt2AudioPlugin, prompt2AudioManifest } from '@signalsandsorcery/prompt2audio';
import { SynthGeneratorPlugin, synthManifest } from '@signalsandsorcery/synth-generator';
import { BassGeneratorPlugin, bassManifest } from '@signalsandsorcery/bass-generator';
import { EnsembleGeneratorPlugin, ensembleManifest } from '@signalsandsorcery/ensemble-generator';
import { Text2VoiceGeneratorPlugin, text2voiceManifest } from '@signalsandsorcery/text2voice-generator';
import { FreesoundPlugin, freesoundManifest } from '@signalsandsorcery/freesound';
import { ArpGeneratorPlugin, arpManifest } from '@signalsandsorcery/arp-generator';
import { PadGeneratorPlugin, padManifest } from '@signalsandsorcery/pad-generator';
import { DrumGeneratorPlugin, drumManifest } from '@signalsandsorcery/drum-generator';
import { InstrumentGeneratorPlugin, instrumentManifest } from '@signalsandsorcery/instrument-generator';
import { LoopsPlugin, loopsManifest } from '@signalsandsorcery/loops';
import { RecorderPlugin, recorderManifest } from '@signalsandsorcery/recorder';
import { isRecordingPanelManifest, storeRecordingLabInRenderer } from './RecordingPreviewNotice';
import { ChatPanelPlugin, chatManifest } from '@signalsandsorcery/chat-plugin';
import { AnimatePlugin, animateManifest } from '@signalsandsorcery/animate';
import { MixAssetsPlugin, mixAssetsManifest } from '@signalsandsorcery/mix-assets';
import { useActivePlugins } from '../hooks/useActivePlugins';
import { useArcaneBackgrounds } from '../hooks/useArcaneBackgrounds';
import { useTransitionRenderState } from '../hooks/useTransitionRenderState';
import { useFreezeOperationState } from '../hooks/useFreezeOperationState';
import { describeFreezeOperation } from '../../shared/types/freeze-operation.types';
import { applyLocalBarsChange, chordsFillScene, shouldFallbackToLocalBars, withChordAt, type LocalBarsChangeDeps } from './loop-workstation/bars-change-fallback';
import { showFreezeFailureToast } from '../utils/freeze-refusal-toast';
import { readLatestSceneFreezeStates, subscribeFreezeTrackChanged } from '../utils/scene-freeze-states';
import { ALL_SCENES, beginFreezeBatch, endFreezeBatch, offersUnfreezeAll, setScopeUnfreezer, type FreezeDirection } from '../utils/freeze-toggle';
import { runFreezeAllBatch } from '../utils/freeze-all-batch';
import { FreezeAllButton } from './FreezeAllButton';
import { PendingTakesPanel } from './PendingTakesPanel';
import { RecordedClipsFreezeConfirm } from './RecordedClipsFreezeConfirm';
import { confirmFreezeOverRecordedClips } from '../utils/store-recording-ui';
import { composeReveal } from '../services/compose-reveal';
import { useCommandTarget } from '../commands/registry';
import { useSceneLevels, useSceneMeters } from './scene-level/useSceneLevels';
import { contractFillMode } from '../../shared/utils/contract-fill-mode';
import { CHORDS_CLEARED } from '../orchestration/handlers/scene-handlers';
import { UnownedTracksSection } from './UnownedTracksSection';
import { isUnsupportedOnWeb } from '../services/unsupportedOnWeb';
import { degradedFor, needNotReady, PANEL_NEEDS, refusalFor, silentTracksNotice, type ReadinessAction } from '../contexts/system-readiness';
import { plainError } from '../../shared/plain-error';
import { isComposingKey } from '../services/edit-command-router';
import { offerCursor, showField } from '../utils/offer-cursor';

/** A scene was chosen while the project changed underneath, as when it was still opening. */
const SCENE_NOT_CHOSEN = 'The project was still opening or changing. Choose the scene again.';

/**
 * Props for LoopWorkstation component
 */
interface LoopWorkstationProps {
  /** Optional deck ID for dual-deck mode. When provided, uses deck's scene selection. */
  deckId?: SceneDeckId;
  /** Optional expand/collapse button to render in the first accordion header */
  expandButton?: React.ReactNode;
  /** S-228: false while this row is collapsed (kept mounted, hidden): the master meter rests. Default true. */
  visible?: boolean;
  /** Open the Transitions & Publish view (shown at bottom of Scenes when > 1 scene exists). */
  onOpenTransitions?: () => void;
}

// Debug flags to control verbose logging
const DEBUG_TRACK_FILTERING = false;  // Track filtering logs
const DEBUG_LOOP_WORKSTATION_LIFECYCLE = false;  // Component mounting/rendering logs

/**
 * Legacy `expandSection` names → current plugin-keyed accordion ids.
 *
 * The UIOrchestrator's handlers (src/renderer/orchestration/handlers/*) still
 * call `ctx.expandSection('synths' | 'samples' | 'audio')` — they predate the
 * migration of those panels from system sections to plugin sections. We map
 * here instead of editing the handlers so the orchestrator's API stays
 * semantic ("show synths") and only the workstation knows about plugin ids.
 *
 * Keep this in sync with the actual plugin IDs registered in the mutually-
 * exclusive accordion group below.
 */
export const LEGACY_SECTION_ALIASES: Record<string, string> = {
  synths: '@signalsandsorcery/synth-generator',
  // 'samples' and 'audio' are the historical orchestrator-handler section
  // names; 'loops' and 'stems' are the new brand-aligned aliases.
  samples: '@signalsandsorcery/loops',
  loops: '@signalsandsorcery/loops',
  audio: '@signalsandsorcery/stems',
  stems: '@signalsandsorcery/stems',
};

/**
 * Default display order of the built-in plugin panels. Mirrors the sortOrder
 * defaults in src/plugins/index.ts so first paint matches an uncustomized
 * install; the registry's (possibly user-reordered, via Settings → Plugins
 * ▲/▼ persisted in plugin_panel_order) order fetched at mount overrides it.
 */
const DEFAULT_BUILTIN_PANEL_ORDER: readonly string[] = [
  '@signalsandsorcery/drum-generator',
  '@signalsandsorcery/instrument-generator',
  '@signalsandsorcery/synth-generator',
  '@signalsandsorcery/bass-generator',
  '@signalsandsorcery/ensemble-generator',
  '@signalsandsorcery/arp-generator',
  '@signalsandsorcery/pad-generator',
  '@signalsandsorcery/animate',
  '@signalsandsorcery/mix-assets',
  '@signalsandsorcery/loops',
  '@signalsandsorcery/prompt2audio',
  '@signalsandsorcery/stems',
  '@signalsandsorcery/recorder',
  '@signalsandsorcery/chat-panel',
  '@signalsandsorcery/text2voice-generator',
  '@signalsandsorcery/freesound',
];

// Don't initialize at module level to avoid multiple instances
let loopService: LoopProjectService | null = null;

// Get or create singleton instance
// IMPORTANT: Only call this AFTER window.electronAPI is available!
function getLoopService(): LoopProjectService {
  if (!loopService) {
    loopService = new LoopProjectService();
  }
  return loopService;
}

export const LoopWorkstation: React.FC<LoopWorkstationProps> = ({ deckId, expandButton, visible = true, onOpenTransitions }) => {
  DEBUG_LOOP_WORKSTATION_LIFECYCLE && console.log('[LoopWorkstation] Component mounting/rendering, deckId:', deckId);
  const {
    isAllSystemsConnected,
    notReady,
    readiness,
    triggerConnectionFlash,
  } = useConnection();

  // Each guarded action asks for its own needs (system-readiness.ts): a scene edit needs the project document,
  // not the synth. A provider without the rule's input answers with the one rule for every action.
  const blockedFor = (action: ReadinessAction): string | null =>
    refusalFor(action, { readiness, isAllSystemsConnected, notReady });
  // The first engine load waits for the engine and for anything still being set up. It does not wait for a
  // synth or presets that are missing for good: the project opens and their tracks are silent (D-1013).
  const loadMissing = readiness ? degradedFor('project.openAndLoad', readiness) : [];
  const canLoadProject = blockedFor('project.openAndLoad') === null
    && !loadMissing.some(need => needNotReady(need, readiness)?.waiting);
  const loadMissingKey = loadMissing.join(',');
  const loadedWithout = useRef<string>('');

  // One refusal for every guarded action: flash the status pill and say why.
  // A repeated refusal replaces its toast instead of stacking another.
  const notReadyToast = useRef<string | null>(null);
  const refuseNotReady = (action: string, words: string): void => {
    triggerConnectionFlash();
    console.warn(`[LoopWorkstation] Cannot ${action}: ${words}`);
    if (!window.toast) return;
    if (notReadyToast.current) window.hideToast?.(notReadyToast.current);
    notReadyToast.current = window.toast.warning(`Cannot ${action} yet`, words, 5000);
  };

  // Deck context for dual-deck mode
  const deckContext = useDeck();
  const deckState = deckId ? deckContext.getDeck(deckId) : null;

  // CRITICAL: Keep a ref to the latest deckContext for use in setTimeout callbacks
  // Without this, closures capture stale deckContext and getDeck() returns old state
  const deckContextRef = useRef(deckContext);
  deckContextRef.current = deckContext;

  // R4.4 — disable the deck's play button while a render holds the global
  // lock (transition or scene-mastering). Mirrors the same disable applied
  // in PerformanceTransitionCard / PerformanceSceneCard.
  const renderLockState = useTransitionRenderState();
  // S-255 (Steve, D-104): a freeze operation blocks Play from its first track to its last —
  // the button says how far it is ("Freezing 2/3…"); main refuses a Play that slips through.
  const freezeOperation = useFreezeOperationState();

  // Master monitor — the global, MONITOR-ONLY output FX chain (room correction
  // / headphone virtualization). Global state, so it is mounted ONCE, on the
  // left deck. The meter poll is gated on the deck playing (D-674: Deck B,
  // loop-b, is retired; the chain sits downstream of the device sum).
  const [isPlaying, setIsPlaying] = useState(false);
  const anyDeckPlaying = deckContext.leftDeck.isPlaying || Boolean(deckState?.isPlaying) || isPlaying;
  const masterMonitor = useMasterMonitor({ playing: anyDeckPlaying, visible: visible && deckId === 'left' });
  const arrangementPlaying = useArrangementPlaying();
  const soundFirst = anyDeckPlaying || arrangementPlaying || Boolean(deckState?.isPlayLoading);
  React.useLayoutEffect(() => {
    holdThreeGlyphs(soundFirst);
    return () => holdThreeGlyphs(false);
  }, [soundFirst]);
  const [masterFxDrawerOpen, setMasterFxDrawerOpen] = useState(false);
  const showMasterStrip = deckId === 'left' && masterMonitor.available;

  // Persist whatever a plugin's own editor changed (e.g. a SoundID calibration
  // profile) when the drawer is dismissed — the engine broadcasts no event for
  // a plugin's internal state change, so this is the capture point.
  const handleToggleMasterFxDrawer = useCallback(
    (open: boolean): void => {
      setMasterFxDrawerOpen(open);
      if (!open) masterMonitor.captureState();
    },
    [masterMonitor]
  );

  // Toast notifications
  const { showToast } = useToast();

  // Use the same auth state as the signin button for consistency
  const { clerkUser } = useAppSelector((state) => state.auth);
  const isAuthenticated = !!clerkUser;

  // E2E test mode: bypass auth for Playwright tests
  // This allows automated UI testing without requiring real OAuth login
  // Check both direct window property (injected via page.evaluate) and contextBridge exposed value
  const isE2ETestMode = typeof window !== 'undefined' &&
    ((window as any).__E2E_TEST_MODE__ === true || window.__E2E_TEST_MODE__ === true);
  const effectiveIsAuthenticated = resolveEffectiveAuth({
    isE2ETestMode,
    isAuthenticated,
    electronAPI: typeof window !== 'undefined' ? window.electronAPI : undefined,
  });

  const [project, setProject] = useState<LoopProject | null>(null);
  const [generatingContractScenes, setGeneratingContractScenes] = useState<Set<string>>(new Set());
  const [pendingSceneBars, setPendingSceneBars] = useState<Record<string, SceneBarOption>>({});
  const [bulkGeneratingScenes, setBulkGeneratingScenes] = useState<Set<string>>(new Set());
  const bulkGeneratingScenesRef = useRef<Set<string>>(new Set());
  const [bulkAddTracksByScene] = useState<Map<string, LoopTrack[]>>(new Map());
  const [contractDescription, setContractDescription] = useState('');
  const [contractFailure, setContractFailure] = useState<{ sceneId: string; message: string } | null>(null);
  const [audioStoragePath, setAudioStoragePath] = useState<string | null>(null);
  const [pendingSceneId, setPendingSceneId] = useState<string | null>(null);
  const [pendingTrackLoadSceneId, setPendingTrackLoadSceneId] = useState<string | null>(null);
  const [playbackProgress, setPlaybackProgress] = useState<number>(0);
  // EPHEMERAL per-scene sub-loop windows (loop markers) mirrored from the
  // main-process scene-loop-range-service. Deliberately NOT part of
  // LoopProjectService's in-memory model — with no DB backing, project
  // reloads can't clobber it (avoids the updateSceneBars desync class).
  const [sceneLoopRanges, setSceneLoopRanges] = useState<
    Record<string, { startBar: number; endBar: number } | null>
  >({});
  // S-374 (D-166): each scene's level (the scene card's fader) and the cards' meters.
  const sceneLevelState = useSceneLevels(project?.id ?? null);
  const sceneMeters = useSceneMeters(sceneLevelState.support !== 'no');
  // S-921 (D-726): loop-a's playing scene vs its queued scene (the selection follows the click; the audio, and so the
  // progress bar, follow at the end of the playing scene's loop).
  const sceneQueue = useSceneQueue();
  const [structureViolation, setStructureViolation] = useState<{
    issues: string[];
    topLevelTracks: string[];
    nestedFolders: string[];
    message: string;
  } | null>(null);
  const serviceRef = useRef<LoopProjectService | null>(null);
  const { boundProject: tempoBinding } = useBinding();
  const coreOpening = tempoBinding?.kind === 'core' ? tempoBinding.bindingRevision ?? null : null;
  React.useLayoutEffect(() => {
    void serviceRef.current?.observeCoreOpening?.(coreOpening);
  }, [coreOpening]);
  const desktopTempo = useDesktopTempo(
    project?.id ?? '',
    tempoBinding?.kind === 'core' && tempoBinding.projectId === project?.id ? tempoBinding.bindingRevision ?? '' : '',
    (bpm, id, revision, undoStep) => undoStep === undefined
      ? window.electronAPI.projectBinding.saveTempo(bpm, id, revision)
      : window.electronAPI.projectBinding.saveTempo(bpm, id, revision, undoStep),
    (bpm, current) => {
      setProject(prev => current() && prev && prev.id === project?.id ? { ...prev, tempo: bpm } : prev);
      const service = serviceRef.current;
      if (service && service.getProject()?.id === project?.id) service.updateTempo(bpm);
      window.toast?.success('Tempo Updated', 'BPM set to ' + bpm);
    },
  );

  const currentSelection = useRef<object | null>(null);
  React.useLayoutEffect(() => () => { currentSelection.current = null; }, [deckId, project?.id, coreOpening]);
  const initialSceneFixAppliedRef = useRef<boolean>(false);

  // BPM conformance ref: tracks latest project tempo for concurrent contract generation
  // When multiple contracts generate concurrently, the first to complete sets BPM;
  // subsequent completions detect the change via this ref and conform.
  const projectTempoRef = useRef<number>(project?.tempo ?? 120);

  // Progress persistence Maps: store progress per scene so switching scenes doesn't reset bars
  const [contractProgressByScene, setContractProgressByScene] = useState<Map<string, number>>(new Map());
  // Retain the last token per scene so queued React updaters can still check
  // ownership after completion. A new opening invalidates even identical IDs.
  const contractRequests = useRef(new Map<string, { running: boolean }>());
  const invalidateContracts = useCallback((ids: string[]): void => {
    const pending = ids.filter(id => contractRequests.current.get(id)?.running);
    ids.forEach(id => contractRequests.current.delete(id));
    if (!pending.length) return;
    setPendingSceneBars(prev => {
      const next = { ...prev };
      pending.forEach(id => { delete next[id]; });
      return next;
    });
    setGeneratingContractScenes(prev => {
      const next = new Set(prev);
      pending.forEach(id => next.delete(id));
      return next;
    });
    setContractProgressByScene(prev => {
      const next = new Map(prev);
      pending.forEach(id => next.delete(id));
      return next;
    });
  }, []);
  // A new edit replaces only work for the same scene. Leave the last
  // identity available for queued React state updates after completion.
  const beginContractEdit = (id: string) => {
    invalidateContracts([id]);
    const request = { running: true };
    contractRequests.current.set(id, request);
    return { request, current: () => contractRequests.current.get(id) === request };
  };
  React.useLayoutEffect(() => {
    if (!contractRequests.current.size) return;
    const present = new Set(project?.scenes?.map(scene => scene.id));
    if (!present.size && project?.currentLoop) present.add('legacy_scene');
    invalidateContracts([...contractRequests.current.keys()].filter(id => !present.has(id)));
  }, [project?.scenes, project?.currentLoop, invalidateContracts]);
  React.useLayoutEffect(() => {
    const invalidate = (): void => invalidateContracts([...contractRequests.current.keys()]);
    window.addEventListener('edit:undo', invalidate);
    window.addEventListener('edit:redo', invalidate);
    const unsubscribe = window.electronAPI?.engineState?.onProjectLoadingState?.(({ loading }) => {
      if (loading) invalidate();
    });
    return () => {
      invalidate();
      window.removeEventListener('edit:undo', invalidate);
      window.removeEventListener('edit:redo', invalidate);
      unsubscribe?.();
    };
  }, [deckId, project?.id, tempoBinding?.projectId, tempoBinding?.bindingRevision, invalidateContracts]);

  const [composeProgressByScene, setComposeProgressByScene] = useState<Map<string, number>>(new Map());

  // Audio tracks state (Phase 1 - UI only, mock data)
  const [audioTracks, setAudioTracks] = useState<AudioTrack[]>([]);

  // Sample tracks state
  const [sampleTracks, setSampleTracks] = useState<Array<{ track: DbSampleTrack; sample: DbSample }>>([]);
  // Transition-as-scene (Migration 073): Create Transition modal visibility.
  const [isTransitionModalOpen, setIsTransitionModalOpen] = useState(false);
  const sceneEditOwner = useRef<object>({});
  /** The scene the Add Scene control is making active right now (its switch opens the Chords section). */
  const addedSceneId = useRef<string | null>(null);
  React.useLayoutEffect(() => {
    setIsTransitionModalOpen(false);
    return () => { sceneEditOwner.current = {}; };
  }, [deckId, project?.id, coreOpening]);
  // Anchor Mix (⚓ beside ❄) — modal visibility + the last target the user
  // picked, so re-opening starts where they left off.
  const [isAnchorMixOpen, setIsAnchorMixOpen] = useState(false);
  const [anchorMixTargetDb, setAnchorMixTargetDb] = useState(-8);
  // Sample library empty state - null means not yet checked
  const [isSampleLibraryEmpty, setIsSampleLibraryEmpty] = useState<boolean | null>(null);

  const [isDeviceDropdownOpen, setIsDeviceDropdownOpen] = useState(false);
  const deviceDropdownRef = useRef<HTMLDivElement>(null);
  const fingerPage = useFingerPage();
  const contractInputRef = useRef<HTMLInputElement>(null);

  // External plugins — loaded dynamically from ~/.signals-and-sorcery/plugins/.
  // Declared ahead of the accordion state so their ids can join the
  // mutually-exclusive group below.
  const { plugins: externalPlugins } = useActivePlugins();

  // Accordion state for collapsible sections.
  // All sections are mutually exclusive — expanding one collapses all others.
  //
  // The group is DERIVED, never hand-listed. Any panel missing from it takes
  // useAccordionState's "not in a group, just toggle" path, so clicking it
  // opens it *on top of* whatever was already open instead of replacing it.
  // The Timbre Graph panel (since unshipped) went out with exactly that bug:
  // the group used to be a hardcoded id list that every new plugin had to
  // remember to edit, and that one didn't. DEFAULT_BUILTIN_PANEL_ORDER is the
  // same list the sections render from, so the two can no longer drift apart.
  const mutuallyExclusiveGroups = useMemo(
    () => [[
      'scenes',
      'chords',
      ...DEFAULT_BUILTIN_PANEL_ORDER,
      ...externalPlugins.map((ep) => ep.info.id),
    ]],
    [externalPlugins]
  );
  const visibleSectionIdsRef = useRef<Set<string> | null>(null);
  const isSectionVisible = useCallback((id: AccordionSectionId): boolean => {
    const visible = visibleSectionIdsRef.current;
    return !visible || visible.has(id);
  }, []);
  const { expandedSections, toggleSection, openSection, expandSectionsTogether, isExpanded, setExpanded } = useAccordionState({
    mutuallyExclusiveGroups,
    isSectionVisible,
  });

  // UIOrchestrator bridge: react to `orchestrator:expand-section` window
  // events so AI/CLI commands can pop the relevant accordion. Only the
  // left deck (the workstation) handles this — right deck is performance.
  //
  // Aliases: the orchestrator handlers (src/renderer/orchestration/handlers/*)
  // were authored when the synth/sample/audio panels were "system sections"
  // with short IDs ('synths', 'samples', 'audio'). They've since migrated to
  // plugin-id-keyed accordions ('@signalsandsorcery/synth-generator', etc.),
  // but the handlers still emit the short names. Without the alias map,
  // `setExpanded('synths', true)` writes to a dead key, the actual plugin
  // accordion never opens, and the user can't see AI-created tracks because
  // the Chat panel (mutually-exclusive with these sections) stays in front.
  useEffect(() => {
    if (deckId !== 'left') return;
    const applySection = (section: string): void => {
      const resolved = LEGACY_SECTION_ALIASES[section] ?? section;
      openSection(resolved as AccordionSectionId);
    };
    const onExpand = (e: Event): void => {
      const detail = (e as CustomEvent<{ section: string }>).detail;
      if (!detail?.section) return;
      applySection(detail.section);
    };
    window.addEventListener('orchestrator:expand-section', onExpand);
    // Mount-race fix: a request fired BEFORE this listener existed (app
    // boot, project switch) is buffered by the orchestrator — consume it
    // now if it targets one of this workstation's sections. 'transitions'
    // is deliberately NOT claimed here; the right-deck PerformanceStack
    // handles it.
    const buffered = consumeExpandSection((section) => {
      const resolved = LEGACY_SECTION_ALIASES[section] ?? section;
      return resolved !== 'transitions';
    });
    if (buffered) applySection(buffered);
    return () => window.removeEventListener('orchestrator:expand-section', onExpand);
  }, [deckId, setExpanded]);

  // S-216 (D-091): Compose lends the arranger's track focus (compose-reveal.ts, which runs at idle)
  // its scene switch — the same path as a click on the scene — and its panel opening. Refs: the
  // reveal reads the latest values when it runs, never re-attaching per render.
  const revealSceneIdRef = useRef<string | null>(null);
  const revealSceneSwitchRef = useRef<((sceneId: string | null) => Promise<void>) | null>(null);
  const revealExpandedRef = useRef<(id: string) => boolean>(() => false);
  revealExpandedRef.current = isExpanded;
  useEffect(() => {
    if (deckId !== 'left') return undefined;
    return composeReveal().attach({
      currentSceneId: (): string | null => revealSceneIdRef.current,
      selectScene: (sceneId: string): void => {
        void revealSceneSwitchRef.current?.(sceneId).catch((err: unknown) => console.warn('[ComposeReveal] scene switch failed:', err));
      },
      openPanel: (panelId: string): boolean => {
        if (revealExpandedRef.current(panelId)) return false;
        openSection(panelId);
        return true;
      },
    });
  }, [deckId, setExpanded]);

  // S-390: the visible command layer reaches Compose and this deck through their OWN handlers (a ui.* command is the
  // click, performed): the scene click, the + button, the accordion, the Play button. Left (composition) deck only.
  // The handlers are declared further down; the target is read when a command runs (after this render), never here.
  useCommandTarget(
    'compose',
    deckId === 'left'
      ? {
          currentSceneId: (): string | null => effectiveSceneId ?? null,
          selectScene: (sceneId: string): Promise<void> => handleSceneSwitch(sceneId),
          createScene: (): Promise<void> => handleSceneCreate(),
          isPanelOpen: (panelId: string): boolean => isExpanded(LEGACY_SECTION_ALIASES[panelId] ?? panelId),
          openPanel: (panelId: string): void => openSection((LEGACY_SECTION_ALIASES[panelId] ?? panelId) as AccordionSectionId),
          closePanel: (panelId: string): void => setExpanded((LEGACY_SECTION_ALIASES[panelId] ?? panelId) as AccordionSectionId, false),
          expandedSections: (): string[] => Object.keys(expandedSections).filter((id: string): boolean => expandedSections[id] === true),
        }
      : null
  );
  useCommandTarget(
    'deck:loop-a',
    deckId === 'left'
      ? {
          isPlaying: (): boolean => deckState?.isPlaying ?? false,
          togglePlay: (): Promise<void> => handlePlayPause(),
          playButton: (): Element | null => document.querySelector('[data-testid="deck-play-button"]'),
        }
      : null
  );

  // Opens the Contract accordion and auto-focuses the description input
  const openContractWithFocus = useCallback((): void => {
    if (!isExpanded('chords')) toggleSection('chords');
    setTimeout(() => {
      const input = contractInputRef.current;
      if (input) showField(input);
    }, 350);
  }, [isExpanded, toggleSection]);

  // SDK-based built-in plugins
  const stemsPlugin = useMemo(() => new StemsPlugin(), []);
  const stemsHost = useMemo(() => new RendererPluginHost('@signalsandsorcery/stems'), []);
  const prompt2AudioPlugin = useMemo(() => new Prompt2AudioPlugin(), []);
  const prompt2AudioHost = useMemo(() => new RendererPluginHost('@signalsandsorcery/prompt2audio'), []);
  const synthGeneratorPlugin = useMemo(() => new SynthGeneratorPlugin(), []);
  const synthGeneratorHost = useMemo(() => new RendererPluginHost('@signalsandsorcery/synth-generator'), []);
  const bassGeneratorPlugin = useMemo(() => new BassGeneratorPlugin(), []);
  const bassGeneratorHost = useMemo(() => new RendererPluginHost('@signalsandsorcery/bass-generator'), []);
  const ensembleGeneratorPlugin = useMemo(() => new EnsembleGeneratorPlugin(), []);
  const ensembleGeneratorHost = useMemo(() => new RendererPluginHost('@signalsandsorcery/ensemble-generator'), []);
  const arpGeneratorPlugin = useMemo(() => new ArpGeneratorPlugin(), []);
  const arpGeneratorHost = useMemo(() => new RendererPluginHost('@signalsandsorcery/arp-generator'), []);
  const padGeneratorPlugin = useMemo(() => new PadGeneratorPlugin(), []);
  const padGeneratorHost = useMemo(() => new RendererPluginHost('@signalsandsorcery/pad-generator'), []);
  const drumGeneratorPlugin = useMemo(() => new DrumGeneratorPlugin(), []);
  const drumGeneratorHost = useMemo(() => new RendererPluginHost('@signalsandsorcery/drum-generator'), []);
  const instrumentGeneratorPlugin = useMemo(() => new InstrumentGeneratorPlugin(), []);
  const instrumentGeneratorHost = useMemo(() => new RendererPluginHost('@signalsandsorcery/instrument-generator'), []);
  const loopsPlugin = useMemo(() => new LoopsPlugin(), []);
  const loopsHost = useMemo(() => new RendererPluginHost('@signalsandsorcery/loops'), []);
  const recorderPlugin = useMemo(() => new RecorderPlugin(), []);
  const recorderHost = useMemo(() => new RendererPluginHost('@signalsandsorcery/recorder'), []);
  const chatPanelPlugin = useMemo(() => new ChatPanelPlugin(), []);
  const chatPanelHost = useMemo(() => new RendererPluginHost('@signalsandsorcery/chat-panel'), []);
  const animatePlugin = useMemo(() => new AnimatePlugin(), []);
  const animateHost = useMemo(() => new RendererPluginHost('@signalsandsorcery/animate'), []);
  const mixAssetsPlugin = useMemo(() => new MixAssetsPlugin(), []);
  const mixAssetsHost = useMemo(() => new RendererPluginHost('@signalsandsorcery/mix-assets'), []);
  const text2voicePlugin = useMemo(() => new Text2VoiceGeneratorPlugin(), []);
  const text2voiceHost = useMemo(() => new RendererPluginHost('@signalsandsorcery/text2voice-generator'), []);
  const freesoundPlugin = useMemo(() => new FreesoundPlugin(), []);
  const freesoundHost = useMemo(() => new RendererPluginHost('@signalsandsorcery/freesound'), []);

  // ── Built-in panel descriptors ────────────────────────────────────────
  // One entry per built-in PluginAccordionSection, keyed by plugin id. The
  // sections render by mapping `builtinOrder` over this table, so on-screen
  // order follows the registry (user-customizable via Settings → Plugins
  // ▲/▼, persisted in plugin_panel_order) instead of JSX position. Subtitle
  // functions receive the live scene id + context at render time so this
  // table stays referentially stable.
  const builtinPanelById = useMemo(() => {
    type SubtitleFn = (sceneId: string | null, ctx: PluginSceneContext | null) => string;
    const contractGated = (ready: string): SubtitleFn =>
      (sceneId: string | null, ctx: PluginSceneContext | null): string =>
        !sceneId ? 'select a scene first' : !ctx?.hasContract ? 'describe your scene first' : ready;
    const sceneGated = (ready: string): SubtitleFn =>
      (sceneId: string | null): string =>
        !sceneId ? 'select a scene first' : ready;

    const entries: Array<{
      id: string;
      testId: string;
      plugin: GeneratorPlugin;
      host: RendererPluginHost;
      subtitle: SubtitleFn;
      /** Manifest meter declaration (SDK 2.50.0). Absent ⇒ 4/4-only. */
      supportedTimeSignatures?: string[] | '*';
      /** S-871 P12 (D-714): the panel records (capabilities.audioCapture); the preview shows its refusal instead. */
      recordingRefused?: boolean;
      footer?: React.ReactNode;
    }> = [
      {
        id: '@signalsandsorcery/drum-generator',
        testId: 'accordion-section-drums',
        plugin: drumGeneratorPlugin,
        host: drumGeneratorHost,
        subtitle: contractGated('AI-composed drum patterns'),
        supportedTimeSignatures: (drumManifest as PluginManifest).supportedTimeSignatures,
      },
      {
        id: '@signalsandsorcery/instrument-generator',
        testId: 'accordion-section-instruments',
        plugin: instrumentGeneratorPlugin,
        host: instrumentGeneratorHost,
        subtitle: sceneGated('pitched sample-based instruments'),
        supportedTimeSignatures: (instrumentManifest as PluginManifest).supportedTimeSignatures,
      },
      {
        id: '@signalsandsorcery/synth-generator',
        testId: 'accordion-section-synths',
        plugin: synthGeneratorPlugin,
        host: synthGeneratorHost,
        subtitle: contractGated('AI-composed MIDI instruments'),
        supportedTimeSignatures: (synthManifest as PluginManifest).supportedTimeSignatures,
      },
      {
        id: '@signalsandsorcery/bass-generator',
        testId: 'accordion-section-bass',
        plugin: bassGeneratorPlugin,
        host: bassGeneratorHost,
        subtitle: contractGated('one prompt · multi-voice bassline'),
        supportedTimeSignatures: (bassManifest as PluginManifest).supportedTimeSignatures,
      },
      {
        id: '@signalsandsorcery/ensemble-generator',
        testId: 'accordion-section-ensemble',
        plugin: ensembleGeneratorPlugin,
        host: ensembleGeneratorHost,
        subtitle: contractGated('one prompt · 2-6 counterpoint voices'),
        supportedTimeSignatures: (ensembleManifest as PluginManifest).supportedTimeSignatures,
      },
      {
        id: '@signalsandsorcery/arp-generator',
        testId: 'accordion-section-arp',
        plugin: arpGeneratorPlugin,
        host: arpGeneratorHost,
        subtitle: contractGated('one pattern · split across 1-4 voices'),
        supportedTimeSignatures: (arpManifest as PluginManifest).supportedTimeSignatures,
      },
      {
        id: '@signalsandsorcery/pad-generator',
        testId: 'accordion-section-pads',
        plugin: padGeneratorPlugin,
        host: padGeneratorHost,
        subtitle: contractGated('chords rotating across 1-4 patches'),
        supportedTimeSignatures: (padManifest as PluginManifest).supportedTimeSignatures,
      },
      {
        id: '@signalsandsorcery/animate',
        testId: 'accordion-section-animate',
        plugin: animatePlugin,
        host: animateHost,
        subtitle: sceneGated('pump · pan · gate · sweep · fade · duck'),
        supportedTimeSignatures: (animateManifest as PluginManifest).supportedTimeSignatures,
      },
      {
        id: '@signalsandsorcery/mix-assets',
        testId: 'accordion-section-mix-assets',
        plugin: mixAssetsPlugin,
        host: mixAssetsHost,
        subtitle: sceneGated('one-shot hits · risers · shots'),
        supportedTimeSignatures: (mixAssetsManifest as PluginManifest).supportedTimeSignatures,
      },
      {
        id: '@signalsandsorcery/loops',
        testId: 'accordion-section-samples',
        plugin: loopsPlugin,
        host: loopsHost,
        subtitle: contractGated('loop library · auto time-stretch'),
        supportedTimeSignatures: (loopsManifest as PluginManifest).supportedTimeSignatures,
      },
      {
        id: '@signalsandsorcery/prompt2audio',
        testId: 'accordion-section-prompt2audio',
        plugin: prompt2AudioPlugin,
        host: prompt2AudioHost,
        subtitle: contractGated('Lyria 4 · prompt to audio'),
        supportedTimeSignatures: (prompt2AudioManifest as PluginManifest).supportedTimeSignatures,
      },
      {
        id: '@signalsandsorcery/stems',
        testId: 'accordion-section-audio',
        plugin: stemsPlugin,
        host: stemsHost,
        subtitle: contractGated('AI-generated audio · split into stems'),
        supportedTimeSignatures: (stemsManifest as PluginManifest).supportedTimeSignatures,
      },
      {
        id: '@signalsandsorcery/recorder',
        testId: 'accordion-section-recorder',
        plugin: recorderPlugin,
        host: recorderHost,
        subtitle: sceneGated('loop-aware microphone recording'),
        supportedTimeSignatures: (recorderManifest as PluginManifest).supportedTimeSignatures,
        // S-866 A1+A2: the store-recording lab switch mounts the panel (main: store-recording-lab.ts).
        // Web records with the browser's own microphone, so the preview's refusal is not for it.
        recordingRefused: isRecordingPanelManifest(recorderManifest as PluginManifest) && !storeRecordingLabInRenderer()
          && !isBrowserShimActive(window.electronAPI),
        // S-866 A3: the recording store's takes under the panel (renders nothing with the switch off).
        footer: storeRecordingLabInRenderer() ? <PendingTakesPanel /> : undefined,
      },
      {
        id: '@signalsandsorcery/chat-panel',
        testId: 'accordion-section-chat',
        plugin: chatPanelPlugin,
        host: chatPanelHost,
        subtitle: (): string => 'natural-language scene assistant',
        supportedTimeSignatures: (chatManifest as PluginManifest).supportedTimeSignatures,
      },
      {
        id: '@signalsandsorcery/text2voice-generator',
        testId: 'accordion-section-text2voice',
        plugin: text2voicePlugin,
        host: text2voiceHost,
        subtitle: sceneGated('paste text · sung by machine voices'),
        supportedTimeSignatures: (text2voiceManifest as PluginManifest).supportedTimeSignatures,
      },
      {
        id: '@signalsandsorcery/freesound',
        testId: 'accordion-section-freesound',
        plugin: freesoundPlugin,
        host: freesoundHost,
        subtitle: sceneGated('freesound.org · key/BPM-matched one-shots'),
        supportedTimeSignatures: (freesoundManifest as PluginManifest).supportedTimeSignatures,
      },
    ];
    return new Map(entries.map((e) => [e.id, e]));
  }, [
    drumGeneratorPlugin, drumGeneratorHost,
    instrumentGeneratorPlugin, instrumentGeneratorHost,
    synthGeneratorPlugin, synthGeneratorHost,
    bassGeneratorPlugin, bassGeneratorHost,
    ensembleGeneratorPlugin, ensembleGeneratorHost,
    arpGeneratorPlugin, arpGeneratorHost,
    padGeneratorPlugin, padGeneratorHost,
    loopsPlugin, loopsHost,
    prompt2AudioPlugin, prompt2AudioHost,
    stemsPlugin, stemsHost,
    recorderPlugin, recorderHost,
    chatPanelPlugin, chatPanelHost,
    animatePlugin, animateHost,
    mixAssetsPlugin, mixAssetsHost,
    text2voicePlugin, text2voiceHost,
    freesoundPlugin, freesoundHost,
  ]);

  // Enabled state + display order for the built-in plugin panels, queried
  // from the registry so the user's Settings → Plugins choices apply.
  // Defaults mirror src/plugins/index.ts so first paint matches the
  // persisted state of an uncustomized install and there's no flicker
  // before the IPC resolves.
  const isBrowserMode = typeof window !== 'undefined' && isBrowserShimActive(window.electronAPI);
  const [builtinEnabled, setBuiltinEnabled] = useState<Record<string, boolean>>({
    '@signalsandsorcery/synth-generator': true,
    '@signalsandsorcery/bass-generator': !isBrowserMode,
    '@signalsandsorcery/ensemble-generator': !isBrowserMode,
    '@signalsandsorcery/arp-generator': !isBrowserMode,
    '@signalsandsorcery/pad-generator': !isBrowserMode,
    '@signalsandsorcery/drum-generator': true,
    '@signalsandsorcery/instrument-generator': !isBrowserMode,
    '@signalsandsorcery/animate': false,
    // S-600: off, as src/plugins/index.ts ships it (defaultEnabled: false). `true` here mounted the panel before
    // plugin:list answered, and every one of its pluginHost:* calls hit a registration with no host ("No active
    // PluginHost for plugin @signalsandsorcery/mix-assets").
    '@signalsandsorcery/mix-assets': false,
    '@signalsandsorcery/loops': !isBrowserMode, // ships enabled on Desktop (2026-09-20); hidden on Web Lab pending manual test
    '@signalsandsorcery/prompt2audio': false,
    '@signalsandsorcery/stems': false,
    '@signalsandsorcery/recorder': false,
    '@signalsandsorcery/chat-panel': false,
  });
  const [builtinOrder, setBuiltinOrder] = useState<string[]>([...DEFAULT_BUILTIN_PANEL_ORDER]);
  useEffect(() => {
    let cancelled = false;
    const refresh = async (): Promise<void> => {
      try {
        const all = await window.electronAPI.pluginManager.list();
        if (cancelled) return;
        const next: Record<string, boolean> = {};
        // plugin:list is sorted by sortOrder, so collecting built-in ids in
        // iteration order yields the registry's (persisted) panel order.
        const ordered: string[] = [];
        for (const p of all) {
          if (p.builtIn) {
            next[p.id] = p.enabled;
            ordered.push(p.id);
          }
        }
        setBuiltinEnabled((prev) => {
          if (isBrowserShimActive(window.electronAPI)) {
            const strictWeb: Record<string, boolean> = {};
            for (const id of Object.keys(prev)) {
              strictWeb[id] = Boolean(next[id]);
            }
            for (const [id, val] of Object.entries(next)) {
              strictWeb[id] = val;
            }
            return strictWeb;
          }
          return { ...prev, ...next };
        });
        if (ordered.length > 0) {
          // Defensive: keep any known panel the registry didn't report at
          // the end, in default relative order, rather than dropping it.
          setBuiltinOrder((prev) => [
            ...ordered,
            ...prev.filter((id) => !ordered.includes(id)),
          ]);
        }
      } catch (err: unknown) {
        console.error('[LoopWorkstation] Failed to fetch builtin plugin enabled state:', err);
      }
    };
    void refresh();
    // A panel turned on or off, or reordered, anywhere (Settings, an agent tool, the CLI): read the list again.
    const off = subscribePluginPanelRefresh(windowDomainEvents(), () => { void refresh(); });
    return () => { cancelled = true; off(); };
  }, []);

  visibleSectionIdsRef.current = new Set([
    'scenes',
    'chords',
    ...builtinOrder.filter(
      (id) => !(isBrowserMode && id === '@signalsandsorcery/instrument-generator') && builtinEnabled[id],
    ),
    ...externalPlugins.map((ep) => ep.info.id),
  ]);

  const { getBackgroundStyle } = useArcaneBackgrounds();

  // Plugins referenced by this project but not installed on this machine.
  // Populated from the synth-track:load-to-engine response. Drives the
  // missing-plugins banner and placeholder accordion sections.
  const [missingPlugins, setMissingPlugins] = useState<MissingPluginEntry[]>([]);
  // #585: the "Other tracks" section (tracks no panel shows), open by default.
  const [unownedExpanded, setUnownedExpanded] = useState<boolean>(true);

  // Missing-plugin cards use their own expand state since their ids aren't
  // part of AccordionSectionId. Default-expanded so the "plugin not installed"
  // message is visible without an extra click.
  const [expandedMissingPlugins, setExpandedMissingPlugins] = useState<Set<string>>(new Set());
  useEffect(() => {
    // Expand any newly-seen missing plugins by default.
    setExpandedMissingPlugins((prev) => {
      const next = new Set(prev);
      for (const m of missingPlugins) next.add(m.pluginId);
      return next;
    });
  }, [missingPlugins]);
  const dismissedMissingPlugins = useRef<Set<string>>(new Set());
  const visibleMissingPlugins = useMemo(
    () => missingPlugins.filter((m: MissingPluginEntry) => !dismissedMissingPlugins.current.has(m.pluginId)),
    [missingPlugins]
  );

  // Helper: Get active scene (Migration 005)
  // Falls back to currentLoop for backward compatibility during migration
  // In deck mode, uses the deck's selected scene instead of project's activeSceneId
  // IMPORTANT: Must be memoized to prevent infinite re-renders in useEffect dependencies
  const getActiveScene = useCallback((): Scene | null => {
    if (project?.scenes && project.scenes.length > 0) {
      // CRITICAL: In deck mode, ONLY use deck's selected scene - no fallback to project.activeSceneId
      // This prevents users from adding tracks/samples when no scene is explicitly selected on the deck
      let sceneId: string | null = null;
      if (deckId) {
        // Deck mode: Only use the deck's explicitly selected scene
        sceneId = deckState?.selectedSceneId ?? null;
      } else {
        // Non-deck mode (legacy): Use project's activeSceneId
        sceneId = project.activeSceneId ?? null;
      }
      // NO FALLBACK: Return null if no scene is explicitly selected
      // This prevents users from adding tracks/samples when no scene is selected
      if (!sceneId) return null;
      const activeScene = project.scenes.find(s => s.id === sceneId);
      return activeScene || null;
    }
    // Backward compatibility: Convert currentLoop to a scene-like object. Never for a deck: a song without scenes has
    // none to play or to describe, and what is written to a made-up one is lost.
    if (!deckId && project?.currentLoop) {
      return {
        id: 'legacy_scene',
        name: 'Scene 1',
        position: 0,
        color: '#3B82F6',
        chordProgression: project.currentLoop.chordProgression,
        bars: project.currentLoop.bars,
        startBar: project.currentLoop.startBar,
        engineFolderId: null,
        collapsed: false,
        createdAt: new Date(),
      };
    }
    return null;
  }, [project?.scenes, project?.activeSceneId, project?.currentLoop, deckId, deckState?.selectedSceneId]);

  // Keep the deck's selected scene in sync with project.activeSceneId (left deck follows; right deck
  // restores on load). S-254: a user switch in flight is not pulled back — see useDeckFollowsActiveScene.
  const followSceneIds = useMemo(() => project?.scenes?.map((s) => s.id), [project?.scenes]);
  const deckFollow = useDeckFollowsActiveScene({
    deckId,
    selectedSceneId: deckState?.selectedSceneId,
    activeSceneId: project?.activeSceneId,
    sceneIds: followSceneIds,
    followDeckScene: deckContext.followDeckScene,
  });

  // Unified effective scene ID for dual-deck mode
  // This is the single source of truth for which scene is "active" in this deck
  // FIX: Only use deck's selected scene - no fallbacks to prevent visual mismatch
  // When nothing is selected, show nothing as selected (prevents confusing first-play failures)
  const effectiveSceneId = useMemo(() => {
    // Only use deck's explicitly selected scene ID
    const deckSelectedSceneId = deckId ? deckState?.selectedSceneId : null;
    if (!deckSelectedSceneId) return null;

    // Validate that the scene exists in current project
    const sceneExists = project?.scenes?.some(s => s.id === deckSelectedSceneId);
    return sceneExists ? deckSelectedSceneId : null;
  }, [deckId, deckState?.selectedSceneId, project?.scenes]);
  revealSceneIdRef.current = effectiveSceneId; // S-216
  // Only Play is there without a scene: the contract's controls are drawn with one.
  const playPauseRef = useRef<() => Promise<void>>(async () => undefined);
  const withChosenScene = useChosenScene({
    sceneId: effectiveSceneId,
    toldSceneId: deckId ? deckState?.selectedSceneId ?? null : null,
    song: JSON.stringify([tempoBinding?.projectId, tempoBinding?.bindingRevision]),
    reload: async () => { await getLoopService()?.reloadTracks({ withChords: true }); },
  });
  const contractOpenedForProject = useRef<string | undefined>(undefined);
  const userSelectedMobileStageForProject = useRef<string | undefined>(undefined);
  const liveHasContractRef = useRef<boolean>(false);
  const [isNarrowMobileViewport, setIsNarrowMobileViewport] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    if (typeof window.matchMedia === 'function') {
      return window.matchMedia('(max-width: 639px)').matches;
    }
    return window.innerWidth < 640;
  });
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const mq = typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 639px)') : null;
    const update = (): void => {
      setIsNarrowMobileViewport(mq ? mq.matches : window.innerWidth < 640);
    };
    update();
    if (mq && typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', update);
      return () => mq.removeEventListener('change', update);
    }
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);
  const isMobileStageMode = isBrowserMode && deckId === 'left' && isNarrowMobileViewport;
  const openedProjectId = project?.id;
  const [mobileScenesFocused, setMobileScenesFocused] = useState(false);
  const openContractForScene = useCallback((): void => {
    if (isMobileStageMode) {
      setMobileScenesFocused(false);
      openSection('chords' as AccordionSectionId);
      return;
    }
    // Desktop layout: keep Scenes open alongside Contract when Scenes is currently expanded
    // so new projects and '+ Add Scene' leave multiple scenes visible above Contract while
    // closing unrelated plugin panels.
    if (revealExpandedRef.current('scenes')) {
      expandSectionsTogether(['scenes', 'chords']);
    } else {
      openSection('chords' as AccordionSectionId);
    }
  }, [isMobileStageMode, openSection, expandSectionsTogether]);
  const accordionActionsRef = useRef({ openSection, setExpanded, openContractForScene });
  accordionActionsRef.current = { openSection, setExpanded, openContractForScene };
  const [mobilePanelCounts, setMobilePanelCounts] = useState<{ drums: number; synths: number }>({
    drums: 0,
    synths: 0,
  });

  // Live per-panel track counts for the mobile single-operation stage pills
  useEffect(() => {
    if (!isBrowserMode || deckId !== 'left' || !effectiveSceneId || !window.electronAPI?.projectBinding?.getTracks) {
      setMobilePanelCounts({ drums: 0, synths: 0 });
      return undefined;
    }
    let cancelled = false;
    const refreshCounts = (): void => {
      void window.electronAPI.projectBinding
        .getTracks()
        .then((res) => {
          if (cancelled) return;
          const allTracks = (res?.tracks ?? []) as Array<{ sceneId?: string; pluginId?: string; name?: string }>;
          const sceneTracks = allTracks.filter(
            (t) => t.sceneId === effectiveSceneId && !(t.name ?? '').startsWith('Fill '),
          );
          setMobilePanelCounts({
            drums: sceneTracks.filter((t) => t.pluginId === '@signalsandsorcery/drum-generator').length,
            synths: sceneTracks.filter((t) => t.pluginId === '@signalsandsorcery/synth-generator').length,
          });
        })
        .catch(() => {});
    };
    refreshCounts();
    const offDoc = subscribeCoreDocumentReload(windowDomainEvents(), () => refreshCounts());
    return () => {
      cancelled = true;
      offDoc();
    };
  }, [isBrowserMode, deckId, effectiveSceneId, openedProjectId]);

  const selectMobileStage = useCallback(
    (stage: 'scenes' | 'chords' | 'drums' | 'synths' | 'recorder' | 'animate'): void => {
      if (openedProjectId) {
        userSelectedMobileStageForProject.current = openedProjectId;
        contractOpenedForProject.current = openedProjectId;
      }
      if (stage === 'scenes') {
        setMobileScenesFocused(true);
        accordionActionsRef.current.openSection('scenes' as AccordionSectionId);
        return;
      }
      setMobileScenesFocused(false);
      const sectionId =
        stage === 'drums'
          ? ('@signalsandsorcery/drum-generator' as AccordionSectionId)
          : stage === 'synths'
            ? ('@signalsandsorcery/synth-generator' as AccordionSectionId)
            : stage === 'recorder'
              ? ('@signalsandsorcery/recorder' as AccordionSectionId)
              : stage === 'animate'
                ? ('@signalsandsorcery/animate' as AccordionSectionId)
                : ('chords' as AccordionSectionId);
      accordionActionsRef.current.openSection(sectionId);
    },
    [openedProjectId],
  );

  useEffect(() => {
    if (!isExpanded('scenes') && mobileScenesFocused) {
      setMobileScenesFocused(false);
    }
  }, [isExpanded, mobileScenesFocused]);

  const onlyScenesExpanded =
    isExpanded('scenes') &&
    !isExpanded('chords') &&
    !isExpanded('@signalsandsorcery/drum-generator') &&
    !isExpanded('@signalsandsorcery/synth-generator') &&
    !(builtinEnabled['@signalsandsorcery/recorder'] && isExpanded('@signalsandsorcery/recorder')) &&
    !(builtinEnabled['@signalsandsorcery/animate'] && isExpanded('@signalsandsorcery/animate'));

  const activeMobileStage: 'scenes' | 'chords' | 'drums' | 'synths' | 'recorder' | 'animate' =
    (mobileScenesFocused && isExpanded('scenes')) || onlyScenesExpanded
      ? 'scenes'
      : builtinEnabled['@signalsandsorcery/recorder'] && isExpanded('@signalsandsorcery/recorder')
        ? 'recorder'
        : builtinEnabled['@signalsandsorcery/animate'] && isExpanded('@signalsandsorcery/animate')
          ? 'animate'
          : isExpanded('@signalsandsorcery/drum-generator')
            ? 'drums'
            : isExpanded('@signalsandsorcery/synth-generator')
              ? 'synths'
              : 'chords';

  // Ensure single-stage mobile mode (<640px) is never left blank when every visible section is collapsed.
  // Never runs in desktop layout (>=640px), where accordion panels expand/collapse freely.
  useEffect(() => {
    if (!isMobileStageMode || activeMobileStage === 'scenes') return;
    const visibleIds = visibleSectionIdsRef.current;
    const hasAnyVisibleExpanded = visibleIds
      ? [...visibleIds].some((id) => isExpanded(id))
      : Object.values(expandedSections).some(Boolean);
    if (!hasAnyVisibleExpanded) {
      accordionActionsRef.current.openSection('chords' as AccordionSectionId);
    }
  }, [isMobileStageMode, activeMobileStage, isExpanded, expandedSections]);

  useEffect(() => {
    if (deckId !== 'left' || !visible || !openedProjectId || openedProjectId === 'default' || !effectiveSceneId) return;
    if (
      contractOpenedForProject.current === openedProjectId ||
      userSelectedMobileStageForProject.current === openedProjectId
    ) {
      return;
    }
    const isNarrowMobile =
      typeof window !== 'undefined' &&
      (typeof window.matchMedia === 'function'
        ? window.matchMedia('(max-width: 639px)').matches
        : window.innerWidth < 640);
    if (isNarrowMobile && isBrowserMode && window.electronAPI?.projectBinding?.getTracks) {
      let cancelled = false;
      void window.electronAPI.projectBinding
        .getTracks()
        .then((res) => {
          if (
            cancelled ||
            contractOpenedForProject.current === openedProjectId ||
            userSelectedMobileStageForProject.current === openedProjectId
          ) {
            return;
          }
          contractOpenedForProject.current = openedProjectId;
          const allTracks = (res?.tracks ?? []) as Array<{ sceneId?: string; pluginId?: string }>;
          const sceneTracks = allTracks.filter((t) => t.sceneId === effectiveSceneId);
          setMobileScenesFocused(false);
          accordionActionsRef.current.setExpanded('scenes' as AccordionSectionId, false);
          if (sceneTracks.length > 0) {
            const preferredPanel =
              (sceneTracks.some((t) => t.pluginId === '@signalsandsorcery/synth-generator')
                ? '@signalsandsorcery/synth-generator'
                : null) ??
              (sceneTracks.some((t) => t.pluginId === '@signalsandsorcery/drum-generator')
                ? '@signalsandsorcery/drum-generator'
                : null);
            if (preferredPanel) {
              accordionActionsRef.current.openSection(preferredPanel as AccordionSectionId);
              return;
            }
          }
          accordionActionsRef.current.openSection('chords' as AccordionSectionId);
        })
        .catch(() => {
          if (
            cancelled ||
            contractOpenedForProject.current === openedProjectId ||
            userSelectedMobileStageForProject.current === openedProjectId
          ) {
            return;
          }
          contractOpenedForProject.current = openedProjectId;
          setMobileScenesFocused(false);
          accordionActionsRef.current.setExpanded('scenes' as AccordionSectionId, false);
          accordionActionsRef.current.openSection('chords' as AccordionSectionId);
        });
      return () => {
        cancelled = true;
      };
    }
    contractOpenedForProject.current = openedProjectId;
    accordionActionsRef.current.openContractForScene();
    offerCursor(() => contractInputRef.current, 350);
  }, [deckId, visible, openedProjectId, effectiveSceneId, isBrowserMode]);

  // S-921: the queue state is loop-a's (this workstation's deck when it is the composition deck).
  const queueOnThisDeck = !deckId || uiDeckIdToEngineId(deckId) === 'loop-a';
  const queuePlayingSceneId = queueOnThisDeck && sceneQueue?.playing ? sceneQueue.playingSceneId : null;
  const queuePlayingSceneIdRef = useRef<string | null>(null);
  queuePlayingSceneIdRef.current = queuePlayingSceneId;
  useEffect(() => {
    serviceRef.current?.setPlayingSceneId?.(queuePlayingSceneId);
  }, [queuePlayingSceneId]);
  useEffect(() => {
    if (sceneQueue && !sceneQueue.queuedSceneId) setPendingSceneId(null);
  }, [sceneQueue?.playingSceneId, sceneQueue?.queuedSceneId]);

  // Get the selected scene name for the SceneTab display
  // Prefer displayName, fall back to position-based label (e.g. "Scene 1")
  const selectedSceneName = useMemo((): string | null => {
    if (!effectiveSceneId || !project?.scenes) return null;
    const scene = project.scenes.find(s => s.id === effectiveSceneId);
    if (!scene) return null;
    if (scene.displayName) return scene.displayName;
    return `Scene ${scene.position + 1}`;
  }, [effectiveSceneId, project?.scenes]);

  // Per-scene derived state for contract generation and bulk add
  const contractProgressSceneId = deckId ? effectiveSceneId : getActiveScene()?.id;
  const isGeneratingContractForCurrentScene = contractProgressSceneId
    ? generatingContractScenes.has(contractProgressSceneId) : false;
  const isBulkGeneratingForCurrentScene = effectiveSceneId
    ? bulkGeneratingScenes.has(effectiveSceneId) : false;
  const currentSceneBulkTracks = effectiveSceneId
    ? (bulkAddTracksByScene.get(effectiveSceneId) ?? []) : [];

  // Live chord highlight: poll this deck's current bar ONLY while the Contract
  // section is open AND the composition deck (loop-a / left) is playing. Feeds
  // the chord grid's existing highlight; zero work when collapsed or stopped.
  const livePlaybackBarIndex = useDeckBarIndex({
    deckId: deckId ? uiDeckIdToEngineId(deckId) : 'loop-a',
    barCount: getActiveScene()?.bars ?? 4,
    enabled: deckId === 'left' && isPlaying && isExpanded('chords') && (!queuePlayingSceneId || queuePlayingSceneId === effectiveSceneId),
  });

  // Helper: Get tracks for active scene (Migration 005)
  const getActiveSceneTracks = (): LoopTrack[] => {
    const rawTracks = project?.currentLoop?.tracks || [];

    // Filter out audio tracks - they should only appear in the audio section (Migration 010)
    // Use both trackType field (from database) and name prefix (fallback for unmigrated tracks)
    const allTracks = rawTracks.filter(track => {
      if (track.trackType === 'audio') return false;
      const trackName = track.name || '';
      return !trackName.startsWith('sas_audio_');
    });

    DEBUG_TRACK_FILTERING && console.log('🔍 [TRACK FILTER DEBUG] ==========================================');
    DEBUG_TRACK_FILTERING && console.log('🔍 [TRACK FILTER DEBUG] Raw tracks:', rawTracks.length, '-> Synth tracks:', allTracks.length);
    DEBUG_TRACK_FILTERING && console.log('🔍 [TRACK FILTER DEBUG] Total tracks in project:', allTracks.length);
    DEBUG_TRACK_FILTERING && console.log('🔍 [TRACK FILTER DEBUG] Project has scenes:', !!project?.scenes);
    DEBUG_TRACK_FILTERING && console.log('🔍 [TRACK FILTER DEBUG] Scene count:', project?.scenes?.length || 0);
    DEBUG_TRACK_FILTERING && console.log('🔍 [TRACK FILTER DEBUG] Active scene ID:', project?.activeSceneId);

    // Tagged log for Claude Code analysis
    if (DEBUG_TRACK_FILTERING && window.electronAPI?.logging?.tag) {
      window.electronAPI.logging.tag('SCENE_SELECTION', 'Active scene check', {
        totalTracks: allTracks.length,
        hasScenes: !!project?.scenes,
        sceneCount: project?.scenes?.length || 0,
        activeSceneId: project?.activeSceneId,
        scenes: project?.scenes?.map(s => ({ id: s.id, name: s.name }))
      });
    }

    // Multi-scene mode: Filter tracks by sceneId
    // Uses the unified effectiveSceneId computed via useMemo above
    if (project?.scenes && project.scenes.length > 0 && effectiveSceneId) {
      const activeScene = project.scenes.find(s => s.id === effectiveSceneId);
      DEBUG_TRACK_FILTERING && console.log('🔍 [TRACK FILTER DEBUG] Active scene found:', !!activeScene);
      if (activeScene) {
        DEBUG_TRACK_FILTERING && console.log('🔍 [TRACK FILTER DEBUG] Active scene name:', activeScene.name);
      }

      DEBUG_TRACK_FILTERING && console.log('🔍 [TRACK FILTER DEBUG] All tracks before filtering:');
      DEBUG_TRACK_FILTERING && allTracks.forEach((track, idx) => {
        console.log(`🔍 [TRACK FILTER DEBUG]   Track ${idx}: id="${track.id}", name="${track.name}", sceneId="${track.sceneId}"`);
      });

      // Filter tracks by sceneId - this is the most reliable way to determine which tracks belong to which scene
      // NOTE: Tracks without sceneId are considered "orphaned" and should NOT show in any scene
      //       They are displayed separately via the orphaned tracks warning banner
      const trackFilterResults: Array<{track: string; sceneId: string | undefined; decision: string; reason: string}> = [];

      const filtered = allTracks.filter(track => {
        const hasNoSceneId = !track.sceneId || track.sceneId === 'undefined';
        const matchesActiveScene = track.sceneId === effectiveSceneId;
        // FIX: Only show tracks that explicitly belong to the active scene
        // Tracks without sceneId are orphaned and should NOT appear in any scene
        const shouldShow = matchesActiveScene;

        const matchSymbol = shouldShow ? '✅' : '❌';
        const reason = hasNoSceneId ? 'NO_SCENE_ID (orphaned)' : (matchesActiveScene ? 'MATCHES_SCENE' : 'WRONG_SCENE');
        DEBUG_TRACK_FILTERING && console.log(`🔍 [TRACK FILTER DEBUG] ${matchSymbol} Track "${track.name}" (id: ${track.id}): sceneId="${track.sceneId}" vs activeSceneId="${effectiveSceneId}" → ${shouldShow ? 'SHOW' : 'HIDE'} (${reason})`);

        trackFilterResults.push({
          track: track.name ?? '',
          sceneId: track.sceneId,
          decision: shouldShow ? 'SHOW' : 'HIDE',
          reason
        });

        return shouldShow;
      });

      DEBUG_TRACK_FILTERING && console.log(`🔍 [TRACK FILTER DEBUG] RESULT: ${filtered.length} of ${allTracks.length} tracks will be shown`);
      DEBUG_TRACK_FILTERING && console.log('🔍 [TRACK FILTER DEBUG] Filtered track names:', filtered.map(t => t.name).join(', '));
      DEBUG_TRACK_FILTERING && console.log('🔍 [TRACK FILTER DEBUG] ==========================================');

      // Tagged log showing filtering results
      if (DEBUG_TRACK_FILTERING && window.electronAPI?.logging?.tag) {
        window.electronAPI.logging.tag('TRACK_FILTERING', 'Filtered tracks by scene', {
          activeSceneId: effectiveSceneId,
          totalTracks: allTracks.length,
          shownTracks: filtered.length,
          hiddenTracks: allTracks.length - filtered.length,
          filterResults: trackFilterResults,
          shownTrackNames: filtered.map(t => t.name)
        });
      }

      return filtered;
    }

    // No valid scene context - return empty to avoid showing stale tracks
    // This prevents locked state from being incorrectly computed during initialization
    // or when project data is still loading
    DEBUG_TRACK_FILTERING && console.log(`🔍 [TRACK FILTER DEBUG] No valid scene context (scenes: ${project?.scenes?.length || 0}, effectiveSceneId: ${effectiveSceneId}) - returning empty`);
    DEBUG_TRACK_FILTERING && console.log('🔍 [TRACK FILTER DEBUG] ==========================================');
    return [];
  };

  // Helper: Count active scene tracks across both core/loop state and Web BrowserPluginStateStore
  // (in Web Lab, project.currentLoop.tracks does not mirror BrowserPluginStateStore edits until reload).
  const getActiveSceneTrackCount = (): number => {
    const loopCount = getActiveSceneTracks().length;
    if (!effectiveSceneId || typeof window === 'undefined' || !isBrowserShimActive(window.electronAPI)) {
      return loopCount;
    }
    try {
      const browserCount = getBrowserPluginStateStore()
        .listSceneTracks(effectiveSceneId)
        .filter((t) => !(t.name ?? '').startsWith('Fill ')).length;
      return Math.max(loopCount, browserCount);
    } catch {
      return loopCount;
    }
  };

  // #585: the contract description is locked by the scene's tracks unless the scene has no contract yet (fill mode).
  const contractInputLocked = contractFillMode(getActiveScene(), getActiveSceneTrackCount()) === 'locked';

  // Helper: Get audio tracks for active scene
  // Uses the unified effectiveSceneId computed via useMemo above
  const getActiveSceneAudioTracks = (): AudioTrack[] => {
    // Filter audio tracks by effective scene ID
    if (effectiveSceneId) {
      return audioTracks.filter(track => track.sceneId === effectiveSceneId);
    }
    return audioTracks;
  };

  // Scene context for the synth generator plugin (contract state, chords, BPM, etc.)
  const synthSceneContext: PluginSceneContext | null = useMemo((): PluginSceneContext | null => {
    const scene = getActiveScene();
    if (!scene || !effectiveSceneId) return null;
    const cp = scene.chordProgression;
    const hasTracks = getActiveSceneTrackCount() > 0 || currentSceneBulkTracks.length > 0;
    const hasContract = !!(scene.genre || scene.contractPrompt) && !!(cp?.chords?.length);
    // SDK contract: `chords` is the COLLAPSED progression the listener hears
    // (["A:min", "F:maj", ...]), not the raw per-slot grid (the array is stored
    // one entry per slot, so passing it raw handed panels 64 entries for a
    // 16-bar scene). Sub-bar changes keep their own label; `chordTiming`
    // carries the same segments WITH their quarter-note ranges for panels
    // that render harmony against time. The stored run indices are SLOTS
    // (one per denominator beat of the scene's meter); the ×qnPerSlot below
    // is the renderer's ONE slots→quarter-notes conversion boundary (×1 for
    // 4/4 — a uniform unit change, never a structural stretch).
    const rawChords = cp?.chords ?? [];
    const qnPerSlot = tryParseTimeSignature(scene.timeSignature ?? '4/4')?.qnPerSlot ?? 1;
    const chordRuns = collapseSlotRuns(rawChords.length, (i) => chordSlotToString(rawChords[i]))
      .filter((run): run is { value: string; startQn: number; endQn: number } =>
        typeof run.value === 'string' && run.value.length > 0);
    const collapsedChords = chordRuns.map((run) => run.value);
    return {
      hasContract,
      contractPrompt: scene.contractPrompt ?? null,
      genre: scene.genre ?? null,
      key: cp?.key ? { tonic: cp.key.tonic, mode: cp.key.mode } : null,
      chords: collapsedChords,
      chordTiming: chordRuns.map((run) => ({
        symbol: run.value,
        startQn: run.startQn * qnPerSlot,
        endQn: run.endQn * qnPerSlot,
      })),
      bpm: project?.tempo ?? 120,
      bars: scene.bars ?? 4,
      hasTracks,
      isBulkGenerating: isBulkGeneratingForCurrentScene,
      // Transition-as-scene fields — already on the Scene object (VerticalSceneNavigator
      // reads them); thread them through so panels can unlock the crossfade UI.
      sceneType: scene.sceneType ?? 'scene',
      transitionFromSceneId: scene.transitionFromSceneId ?? null,
      transitionToSceneId: scene.transitionToSceneId ?? null,
      // Scene meter (SDK 2.50.0) — drives the panel meter gate + panel-core
      // clip-window math. '4/4' fallback covers pre-078 hydration paths.
      timeSignature: scene.timeSignature ?? '4/4',
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveSceneId, project?.tempo, isBulkGeneratingForCurrentScene, project?.scenes, project?.currentLoop?.tracks, bulkAddTracksByScene]);
  liveHasContractRef.current = Boolean(synthSceneContext?.hasContract);

  // Track Web Lab plugin-store changes (Drums & Synths tracks/presets/MIDI) so Scene Glyphs stay live 1:1
  const [browserPluginGlyphRev, setBrowserPluginGlyphRev] = useState(0);
  useEffect(() => {
    if (typeof window === 'undefined' || !isBrowserShimActive(window.electronAPI)) return undefined;
    const onChanged = (): void => setBrowserPluginGlyphRev((r) => r + 1);
    window.addEventListener('sas:browser-plugin-state-changed', onChanged);
    return () => window.removeEventListener('sas:browser-plugin-state-changed', onChanged);
  }, []);

  const desktopGlyphs = useDesktopSceneGlyphs(isBrowserMode ? null : openedProjectId ?? null);

  // Compile deterministic Runepact Glyphs for every scene & transition (pure O(tracks + chords), 0 WebGL)
  const sceneGlyphsById = useMemo((): Record<string, CompiledLabGlyph> => {
    const scenes = project?.scenes ?? [];
    if (scenes.length === 0) return {};
    // The Web's loop tracks are the panel tracks that are read below: counting both draws another Glyph than the published one.
    const allMidiTracks = isBrowserMode ? [] : project?.currentLoop?.tracks ?? [];
    const sampleHints = sampleTracks.map(({ track, sample }) => ({
      sceneId: track.sceneId ?? undefined,
      label: `${sample.category ?? ''} ${track.displayName || sample.filename}`,
    }));
    let browserTracks: BrowserGlyphTrackInput[] = [];
    if (typeof window !== 'undefined' && isBrowserShimActive(window.electronAPI)) {
      try {
        const pluginStore = getBrowserPluginStateStore();
        browserTracks = pluginStore.listAllTracks().map((bt) => {
          const clip = pluginStore.get(bt.pluginId, `track:${bt.id}:midi`, bt.sceneId) as { notes?: unknown[] } | null;
          const noteCount = Array.isArray(clip?.notes) ? clip.notes.length : undefined;
          const presetHint = typeof bt.meta?.presetName === 'string' && bt.meta.presetName
            ? bt.meta.presetName
            : typeof bt.meta?.presetId === 'string'
              ? bt.meta.presetId
              : undefined;
          return {
            id: bt.id,
            sceneId: bt.sceneId,
            pluginId: bt.pluginId,
            name: bt.name,
            role: bt.role,
            presetHint,
            noteCount,
          };
        });
      } catch {
        browserTracks = [];
      }
    }
    const out: Record<string, CompiledLabGlyph> = {};
    for (const sc of scenes) {
      out[sc.id] = desktopGlyphs[sc.id] ?? compileLabSceneGlyph(sc, allMidiTracks, audioTracks, scenes, sampleHints, browserTracks);
    }
    return out;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project?.scenes, project?.currentLoop?.tracks, audioTracks, sampleTracks, browserPluginGlyphRev, desktopGlyphs]);

  // ============================================
  // Sample Track Handlers
  // ============================================

  // Load sample tracks for the active scene
  /** S-254: the scene whose sample tracks are being loaded — a newer scene stops the older load. */
  const sampleLoadTargetRef = useRef<string | null>(null);
  const loadSampleTracksForScene = useCallback(async (sceneId: string): Promise<void> => {
    sampleLoadTargetRef.current = sceneId;
    try {
      const result = await window.electronAPI.invoke('sample-track:get-for-scene', sceneId) as {
        success: boolean;
        tracks?: DbSampleTrack[];
        error?: string;
      };
      if (result.success && result.tracks) {
        // Load the associated sample data for each track
        const tracksWithSamples: Array<{ track: DbSampleTrack; sample: DbSample }> = [];
        for (const track of result.tracks) {
          // Debug: Log track state loaded from database
          console.log(`[LoopWorkstation] Track from DB: id=${track.id}, volume=${track.volume}, pan=${track.pan}`);

          const sampleResult = await window.electronAPI.invoke('sample-library:get-by-id', track.sampleId) as {
            success: boolean;
            sample?: DbSample;
            error?: string;
          };
          // S-254: the user switched on — only the target scene's tracks load (S-256: 263 loads for 9 tracks).
          if (sampleLoadTargetRef.current !== sceneId) return;
          if (sampleResult.success && sampleResult.sample) {
            // Load each sample track to the audio engine
            // This ensures audio playback works when switching scenes
            let updatedTrack = track;
            try {
              const loadResult = await window.electronAPI.invoke('sample-track:load-to-engine', track.id) as {
                success: boolean;
                engineTrackId?: string;
                error?: string;
              };
              if (loadResult.success && loadResult.engineTrackId) {
                // Update track with the engine track ID so controls work
                updatedTrack = { ...track, engineTrackId: loadResult.engineTrackId };
                console.log(`[LoopWorkstation] Loaded sample track to engine: ${track.id} -> ${loadResult.engineTrackId}`);
              } else {
                console.log(`[LoopWorkstation] Sample track load returned no engineTrackId: ${track.id}`);
              }
            } catch (engineError) {
              console.error(`[LoopWorkstation] Failed to load sample track to engine:`, track.id, engineError);
            }
            tracksWithSamples.push({ track: updatedTrack, sample: sampleResult.sample });
          }
        }
        if (sampleLoadTargetRef.current !== sceneId) return; // a newer scene's list wins
        setSampleTracks(tracksWithSamples);
      }
    } catch (error) {
      console.error('[LoopWorkstation] Error loading sample tracks:', error);
    }
  }, []);

  // Load sample tracks when scene changes
  // Use effectiveSceneId (memoized) instead of getActiveScene function to prevent infinite loops
  const lastLoadedSceneIdRef = useRef<string | null>(null);

  // P2 — synth-track load coalescer. The renderer fires synth-track:load-to-engine
  // from several reactive effects (deferred-load on playback-stop, mount/scene-change,
  // mutation-broadcast reload). Concurrently they produced a ~25×/scene re-trigger
  // storm, and a re-entrant projectLoad racing those in-flight loads corrupted engine
  // ids (NULL engine_track_id → dead meters). Routing every synth load through one
  // keyed single-flight collapses concurrent same-scene loads into ONE shared engine
  // load (callers still get the result), shrinking both the storm and the race window.
  type SynthTrackApi = NonNullable<NonNullable<typeof window.electronAPI>['synthTrack']>;
  type SynthLoadResult = Awaited<ReturnType<NonNullable<SynthTrackApi['loadToEngine']>>>;
  const synthLoadFlightRef = useRef(createKeyedSingleFlight<SynthLoadResult>());
  const loadSynthTracksToEngine = useCallback(
    (sceneId: string | undefined, opts?: { fresh?: boolean }): Promise<SynthLoadResult | undefined> => {
      const api = window.electronAPI?.synthTrack?.loadToEngine;
      if (!api) return Promise.resolve(undefined);
      // Only coalesce explicit scene ids. The "active scene" (undefined) variant
      // resolves its scene server-side at execution time, so coalescing it could
      // hand a caller a result for a different active scene if it changed mid-flight.
      // S-458 R-3: one report per real engine load (inside the single-flight, never per waiting caller).
      const reported = (id: string | undefined) => (): Promise<SynthLoadResult> =>
        api(id).then((r: SynthLoadResult): SynthLoadResult => {
          reportTrackLoadResult(r, 'synth', id, 'synth load');
          return r;
        });
      if (!sceneId) return reported(undefined)();
      // Post-mutation callers (add-track, undo resync, pre-regeneration) pass
      // fresh: plain coalescing could hand them a load that STARTED before
      // their DB change committed — reporting "synced" while the change never
      // reached the engine. runFresh chains one follow-up load instead.
      return opts?.fresh
        ? synthLoadFlightRef.current.runFresh(sceneId, reported(sceneId))
        : synthLoadFlightRef.current.run(sceneId, reported(sceneId));
    },
    [],
  );

  // Keep projectTempoRef in sync with project state for concurrent BPM conformance
  useEffect(() => { projectTempoRef.current = project?.tempo ?? 120; }, [project?.tempo]);

  useEffect(() => {
    // Only load if scene ID actually changed
    if (effectiveSceneId && effectiveSceneId !== lastLoadedSceneIdRef.current) {
      lastLoadedSceneIdRef.current = effectiveSceneId;
      loadSampleTracksForScene(effectiveSceneId);
    } else if (!effectiveSceneId) {
      lastLoadedSceneIdRef.current = null;
      setSampleTracks([]);
    }
  }, [effectiveSceneId, loadSampleTracksForScene]);

  // Restore persisted contract prompt when scene changes
  // IMPORTANT: Only depends on effectiveSceneId — NOT project.scenes.
  // project.scenes reference changes on every project state update (periodic sync, track changes, etc.)
  // which would wipe out the user's in-progress typing in the contract description input.
  const activeContractView = project?.scenes.find((s: Scene) => s.id === effectiveSceneId)?.coreContract;
  const contractUnavailable = !!activeContractView && !['ready', 'absent'].includes(activeContractView.status);
  const storedContractPrompt = project?.scenes.find((s: Scene) => s.id === effectiveSceneId)?.contractPrompt ?? '';
  const contractWordsRef = useRef<ContractWords | null>(null);
  const contractWords = (contractWordsRef.current ??= new ContractWords());
  useEffect(() => {
    const text = contractWords.show({
      projectId: openedProjectId && openedProjectId !== 'default' ? openedProjectId : null,
      sceneId: effectiveSceneId ?? null, view: activeContractView ?? null, stored: storedContractPrompt,
    });
    if (text !== null) setContractDescription(text);
  }, [contractWords, effectiveSceneId, openedProjectId, storedContractPrompt, activeContractView]);

  // Check if sample library is empty on mount
  useEffect(() => {
    const checkSampleLibrary = async (): Promise<void> => {
      try {
        const result = await window.electronAPI.invoke('sample-library:get-all') as {
          success: boolean;
          samples?: DbSample[];
          error?: string;
        };
        if (result.success && result.samples) {
          setIsSampleLibraryEmpty(result.samples.length === 0);
        }
      } catch (error) {
        console.error('[LoopWorkstation] Failed to check sample library:', error);
        // On error, assume not empty to avoid showing download button inappropriately
        setIsSampleLibraryEmpty(false);
      }
    };
    checkSampleLibrary();
  }, []);

  // Clear pending scene when active scene changes (quantized switch completed)
  useEffect(() => {
    if (pendingSceneId && project?.activeSceneId === pendingSceneId) {
      setPendingSceneId(null);
    }
  }, [project?.activeSceneId, pendingSceneId]);

  // Deferred track loading: when playback stops and there's a pending track load,
  // trigger the actual track loading that was deferred during scene switch
  useEffect(() => {
    if (!isPlaying && pendingTrackLoadSceneId) {
      const sceneId = pendingTrackLoadSceneId;
      setPendingTrackLoadSceneId(null);
      console.log(`[LoopWorkstation] Playback stopped — loading deferred tracks for scene: ${sceneId}`);

      void (async () => {
        try {
          if (typeof window.electronAPI?.synthTrack?.loadToEngine === 'function') {
            const synthResult = await loadSynthTracksToEngine(sceneId);
            console.log('[LoopWorkstation] Deferred synth tracks loaded:', synthResult);
            setMissingPlugins(synthResult?.missingPlugins ?? []);
          }
          if (window.electronAPI?.audioTrack?.loadToEngine) {
            const audioResult = await window.electronAPI.audioTrack.loadToEngine(sceneId);
            console.log('[LoopWorkstation] Deferred audio tracks loaded:', audioResult);
            reportTrackLoadResult(audioResult, 'audio', sceneId, 'deferred load');
          }
        } catch (error) {
          console.error('[LoopWorkstation] Failed to load deferred tracks:', error);
        }
      })();
    }
  }, [isPlaying, pendingTrackLoadSceneId]);

  // Reset initial scene fix when project changes OR component mounts
  // This ensures tracks are loaded to engine when reopening the same project
  const lastProjectIdRef = useRef<string | null>(null);
  useEffect(() => {
    // Reset on mount (component re-entry) to reload tracks to engine
    initialSceneFixAppliedRef.current = false;
    console.log('[LoopWorkstation] Component mounted - reset initialSceneFixAppliedRef for engine load');

    return () => {
      // Reset on unmount so next mount triggers engine load
      initialSceneFixAppliedRef.current = false;
    };
  }, []); // Empty deps = runs on mount only

  useEffect(() => {
    if (project?.id && project.id !== lastProjectIdRef.current) {
      initialSceneFixAppliedRef.current = false;
      lastProjectIdRef.current = project.id;
      console.log('[LoopWorkstation] Project changed - reset initialSceneFixAppliedRef');
    }
  }, [project?.id]);

  // Listen for project:reset from main process (new project created)
  // This ensures loadToEngine retries when the new project binds
  useEffect(() => {
    const cleanup = window.electronAPI?.engine?.onProjectReset?.(() => {
      initialSceneFixAppliedRef.current = false;
      lastProjectIdRef.current = null;
      console.log('[LoopWorkstation] Project reset event - cleared initialSceneFixAppliedRef for new project');
    });
    return () => { cleanup?.(); };
  }, []);

  // Undo / redo (Cmd/Ctrl+Z + nav button). The keyboard hook and the nav
  // button both dispatch edit:undo / edit:redo; we own the project service +
  // engine, so we execute the undo here and drive the right refresh:
  //   - midi/clear undo is resynced SURGICALLY in main (single-track re-clip).
  //   - structural undeletes (track/scene) rebuild the affected scene in the
  //     engine, then we reload the renderer model from the (restored) DB.
  useEffect(() => {
    const run = async (action: 'undo' | 'redo') => {
      const api = window.electronAPI?.undo;
      if (!api) return;
      try {
        const res = action === 'undo' ? await api.undo() : await api.redo();
        if (res?.ok) {
          const sceneId = res.affectedIds?.sceneId;
          const structural = res.op === 'track.remove' || res.op === 'scene.delete';
          if (structural && sceneId) {
            try {
              await window.electronAPI?.synthTrack?.invalidateEngineMap?.();
              await loadSynthTracksToEngine(sceneId, { fresh: true });
              reportTrackLoadResult(await window.electronAPI?.audioTrack?.loadToEngine?.(sceneId), 'audio', sceneId, 'undo resync');
            } catch (e) {
              console.warn('[LoopWorkstation] undo engine resync failed (non-fatal):', e);
            }
          }
          const service = getLoopService();
          try {
            await service?.reloadTracks({ withChords: true });
          } catch (e) {
            console.error('[LoopWorkstation] undo/redo reload failed:', e);
          }
          window.toast?.success(action === 'undo' ? 'Undone' : 'Redone', res.label);
        } else if (res?.notice) {
          window.toast?.info('Nothing to undo', res.notice);
        } else if (res?.error && !['nothing_to_undo', 'nothing_to_redo', 'no_project'].includes(res.error)) {
          console.warn(`[LoopWorkstation] ${action} refused:`, res.error);
          window.toast?.error(action === 'undo' ? 'Undo failed' : 'Redo failed', plainError(res.error, 'Nothing was changed. Try again.'));
        }
      } catch (e) {
        console.error(`[LoopWorkstation] ${action} failed:`, e);
        window.toast?.error(action === 'undo' ? 'Undo failed' : 'Redo failed', plainError(e instanceof Error ? e.message : String(e), 'Nothing was changed. Try again.'));
      } finally {
        // Refresh the nav button enabled/disabled state.
        window.dispatchEvent(new CustomEvent('edit:undo-changed'));
      }
    };
    const onUndo = () => { void run('undo'); };
    const onRedo = () => { void run('redo'); };
    window.addEventListener('edit:undo', onUndo);
    window.addEventListener('edit:redo', onRedo);
    return () => {
      window.removeEventListener('edit:undo', onUndo);
      window.removeEventListener('edit:redo', onRedo);
    };
  }, []);

  // Listen for AI agent mutations (via API server) and trigger debounced UI reload.
  // When an external agent (MCP/HTTP) creates scenes/tracks, this ensures
  // the UI reflects the changes without waiting for the 30-second scanner poll.
  //
  // Two channels (coexist during Phase 1a rollout — see Section 22 of
  // docs-ai-planning/ai-orchestration-design.md):
  //   1. Legacy `mutations:tool-executed` → full reload once the tools are quiet, or after a second (resync fallback)
  //   2. Typed `domain:event` → granular patch (preferred, logs unpatched events)
  useEffect(() => {
    const reload = whenQuiet(async () => { await getLoopService()?.reloadTracks({ withChords: true }); });
    const scheduleFullReload = (reason: string): void => {
      if (bulkGeneratingScenesRef.current.size === 0) reload.changed(reason);
    };

    // Legacy `mutations:tool-executed` is kept as a safety-net resync —
    // any tool whose domain events the UIOrchestrator doesn't know how to
    // handle still triggers a debounced full reload, so the UI never goes
    // stale. The UIOrchestrator (mounted in WorkstationPage) consumes the
    // typed `domain:event` channel and applies granular UI side-effects
    // (navigation, accordion expansion, toasts).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cleanupLegacy = (window.electronAPI as any)?.mutations?.onToolExecuted?.((data: { action: string }) => {
      console.log(`[LoopWorkstation] mutations:tool-executed received: action=${data.action}`);
      scheduleFullReload(`mutation:${data.action}`);
      // Loop markers are ephemeral main-process state — the full reload above
      // only refetches DB-backed data, so agent-driven marker changes need
      // their own re-hydrate.
      if (data.action === 'scene_set_loop_range' || data.action === 'scene_set_bars') {
        refreshSceneLoopRangesRef.current();
      }
    });

    // S-485 (L5 S3, doc 12 §2.3): a core project's document changed (an intent from any actor: this UI, an agent,
    // MCP, the CLI, or a session change). The same debounced reload re-reads it through get-current-project.
    const cleanupCore = subscribeCoreDocumentReload(windowDomainEvents(), scheduleFullReload);

    return () => {
      cleanupLegacy?.();
      cleanupCore();
      reload.stop();
    };
  }, []);

  // ── Scene loop markers (ephemeral sub-loop windows) ───────────────────────
  // Hydrate from the main process on mount / project switch / scene-list
  // change (the ranges live in main-process memory, so a fresh renderer
  // starts empty), and expose a ref-based refresh for the mutations listener
  // above (its effect deliberately has [] deps).
  const sceneIdsKey = (project?.scenes ?? [])
    .map((s) => s.id)
    .sort()
    .join('|');
  const refreshSceneLoopRangesRef = useRef<() => void>(() => {});
  refreshSceneLoopRangesRef.current = (): void => {
    const ids = (project?.scenes ?? []).map((s) => s.id);
    if (ids.length === 0) {
      setSceneLoopRanges({});
      return;
    }
    void window.electronAPI?.scene
      ?.getLoopRanges?.(ids)
      .then((res) => {
        if (res?.success && res.ranges) setSceneLoopRanges(res.ranges);
      })
      .catch((err: unknown) => {
        console.warn('[LoopWorkstation] scene:getLoopRanges failed:', err);
      });
  };
  useEffect(() => {
    refreshSceneLoopRangesRef.current();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project?.id, sceneIdsKey]);

  /**
   * Bracket drag callback from the Scenes panel. Every move updates local
   * state (optimistic visual); only commit=true (drop / double-click clear)
   * persists to the main process, which applies the window to the live
   * transport when the scene is playing on LOOP-A.
   */
  const handleSceneLoopRangeChange = useCallback(
    (sceneId: string, range: { startBar: number; endBar: number } | null, commit: boolean): void => {
      setSceneLoopRanges((prev) => ({ ...prev, [sceneId]: range }));
      if (!commit) return;
      void window.electronAPI?.scene
        ?.setLoopRange?.(sceneId, range)
        .then((res) => {
          if (res?.success) {
            // Adopt the main process's normalized value (full range → null).
            setSceneLoopRanges((prev) => ({ ...prev, [sceneId]: res.range ?? null }));
          } else {
            console.warn('[LoopWorkstation] scene:setLoopRange rejected:', res?.error);
            refreshSceneLoopRangesRef.current();
          }
        })
        .catch((err: unknown) => {
          console.warn('[LoopWorkstation] scene:setLoopRange failed:', err);
          refreshSceneLoopRangesRef.current();
        });
    },
    []
  );

  // Listen for project switch with scene data from the main process polling scanner.
  // This directly resets the deck scene selection so effectiveSceneId updates to the
  // new project's scene — without waiting for LoopProjectService to discover the change.
  useEffect(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cleanup = window.electronAPI?.engine?.onProjectLoaded?.((data: any) => {
      if (data.switchedProject) {
        console.log(`[LoopWorkstation] Project switch event: → ${data.switchedProject.name}, scene=${data.switchedProject.activeSceneId}`);
        // Force deck to clear old scene and select the new project's active scene
        deckContext.initializeDeckScenes(data.switchedProject.scenes);
        // Reset so loadToEngine fires for the new scene
        initialSceneFixAppliedRef.current = false;
        lastProjectIdRef.current = null;
      }
    });
    return () => { cleanup?.(); };
  }, [deckContext]);

  // Fetch audio storage path on mount and when project changes
  useEffect(() => {
    const fetchAudioStoragePath = async (): Promise<void> => {
      try {
        const result = await window.electronAPI.audioTexture.getStoragePath();
        if (result.success && result.path) {
          setAudioStoragePath(result.path);
        }
      } catch (error) {
        console.error('[LoopWorkstation] Failed to fetch audio storage path:', error);
      }
    };
    void fetchAudioStoragePath();
  }, [project?.id]); // Re-fetch when project changes

  // Fix invalid activeSceneId on project load
  // This ensures the first scene is properly activated if activeSceneId is null/invalid
  useEffect(() => {
    console.log('[LoopWorkstation] Engine load useEffect triggered:', {
      initialSceneFixApplied: initialSceneFixAppliedRef.current,
      hasScenes: !!(project?.scenes && project.scenes.length > 0),
      hasService: !!serviceRef.current,
      canLoadProject,
      loadMissing: loadMissingKey,
      activeSceneId: project?.activeSceneId
    });

    // A load that ran without the synth or its presets runs again when one of them arrives: now, or when
    // playback stops (the deferred load above).
    const stillMissing = loadMissingKey.split(',');
    const arrived = loadedWithout.current.split(',').some(need => need !== '' && !stillMissing.includes(need));
    if (initialSceneFixAppliedRef.current && arrived && canLoadProject && project?.activeSceneId) {
      loadedWithout.current = loadMissingKey;
      setPendingTrackLoadSceneId(project.activeSceneId);
    }
    // Only run this fix once per project load
    if (initialSceneFixAppliedRef.current) {
      console.log('[LoopWorkstation] Skipping engine load - already applied');
      return;
    }
    if (!project?.scenes || project.scenes.length === 0) {
      console.log('[LoopWorkstation] Skipping engine load - no scenes');
      return;
    }
    if (!serviceRef.current) {
      console.log('[LoopWorkstation] Skipping engine load - no service');
      return;
    }
    if (!canLoadProject) {
      console.log('[LoopWorkstation] Skipping engine load - systems not connected');
      return; // Wait for connection before switching
    }
    loadedWithout.current = loadMissingKey;

    const activeSceneExists = project.activeSceneId && project.scenes.some(s => s.id === project.activeSceneId);

    // Helper to load tracks and refresh UI state
    // Returns true if the engine had a bound project and tracks loaded successfully
    const loadTracksForScene = async (sceneId: string): Promise<boolean> => {
      const service = serviceRef.current as any;
      let loadSucceeded = false;

      console.log('[LoopWorkstation] Initial load - loading tracks to engine for scene:', sceneId);

      // Load synth tracks
      if (typeof window.electronAPI?.synthTrack?.loadToEngine === 'function') {
        try {
          const result = await loadSynthTracksToEngine(sceneId);
          console.log('[LoopWorkstation] Initial synth tracks loaded to engine:', result);
          if (result?.success) {
            loadSucceeded = true;
          }
          setMissingPlugins(result?.missingPlugins ?? []);
        } catch (error) {
          console.error('[LoopWorkstation] Failed to load initial synth tracks to engine:', error);
        }
      }

      // Load audio tracks
      if (window.electronAPI?.audioTrack?.loadToEngine) {
        try {
          const result = await window.electronAPI.audioTrack.loadToEngine(sceneId);
          console.log('[LoopWorkstation] Initial audio tracks loaded to engine:', result);
          reportTrackLoadResult(result, 'audio', sceneId, 'initial load');
        } catch (error) {
          console.error('[LoopWorkstation] Failed to load initial audio tracks to engine:', error);
        }
      }

      // Reload tracks to update UI state - this triggers the 'project-updated' event
      if (service?.reloadTracks) {
        try {
          await service.reloadTracks();
          console.log('[LoopWorkstation] Initial tracks reloaded to UI');
        } catch (error) {
          console.error('[LoopWorkstation] Failed to reload tracks on initial load:', error);
        }
      }

      return loadSucceeded;
    };

    if (!activeSceneExists) {
      const firstSceneId = project.scenes[0]?.id;
      if (firstSceneId) {
        console.log('[LoopWorkstation] Active scene invalid/missing, switching to first scene:', firstSceneId);

        // Update the project's activeSceneId and trigger scene loading
        const service = serviceRef.current as any;
        if (service?.switchActiveScene) {
          service.switchActiveScene(firstSceneId)
            .then(() => loadTracksForScene(firstSceneId))
            .then((succeeded: boolean) => {
              // Only mark as applied if engine had a bound project
              // If load failed (no project bound yet), allow retry on next useEffect trigger
              initialSceneFixAppliedRef.current = succeeded;
              if (!succeeded) {
                console.log('[LoopWorkstation] Initial load failed (no project bound?) - will retry on next update');
              }
            })
            .catch((error: Error) => {
              console.error('[LoopWorkstation] Failed to auto-switch to first scene:', error);
            });
        }
      }
    } else {
      // Load synth and audio tracks to engine for the valid active scene
      // This ensures existing project data is loaded to the audio engine on startup
      if (project.activeSceneId) {
        loadTracksForScene(project.activeSceneId)
          .then((succeeded: boolean) => {
            // Only mark as applied if engine had a bound project
            // If load failed (no project bound yet), allow retry on next useEffect trigger
            initialSceneFixAppliedRef.current = succeeded;
            if (!succeeded) {
              console.log('[LoopWorkstation] Initial load failed (no project bound?) - will retry on next update');
            }
          })
          .catch((error: Error) => {
            console.error('[LoopWorkstation] Failed initial scene load:', error);
          });
      }
    }
  }, [project?.scenes, project?.activeSceneId, canLoadProject, loadMissingKey]);

  // Initialize deck scenes when project loads (for dual-deck mode)
  // Only runs once per project load, skips if decks already have scenes
  // Migration 016: Pass targetSceneId for right deck initialization
  // FIX: Pass activeSceneId so left deck shows the scene that's actually loaded in the engine
  useEffect(() => {
    if (project?.scenes && project.scenes.length > 0) {
      console.log('[LoopWorkstation] Project scenes available, initializing deck scenes');
      console.log('[LoopWorkstation] Active scene from project:', project.activeSceneId);
      deckContext.initializeDeckScenes(project.scenes);
    }
  }, [project?.scenes, project?.activeSceneId, deckContext]);

  // Subscribe to playback stalled events from the watchdog
  useEffect(() => {
    if (!window.electronAPI?.engine?.onPlaybackStalled) return;

    const cleanup = window.electronAPI.engine.onPlaybackStalled((data: { deckId: string; reason: string }) => {
      console.warn(`[LoopWorkstation] Playback stalled: deck=${data.deckId}, reason=${data.reason}`);
      setIsPlaying(false);
      // If there's a pending track load, clear it — the deferred load useEffect
      // will trigger since isPlaying just became false
    });

    return cleanup;
  }, []);

  // Subscribe to engine track state changes for real-time UI sync
  // This ensures UI reflects actual engine state (not just optimistic updates)
  useEffect(() => {
    if (!window.electronAPI?.engine?.onTrackStateChanged) {
      return;
    }

    const cleanup = window.electronAPI.engine.onTrackStateChanged((data) => {
      const { trackId, property, value } = data;
      console.log('[LoopWorkstation] Received trackStateChanged:', { trackId, property, value });

      // Update audio tracks state
      setAudioTracks(prev => prev.map(track => {
        if (track.id !== trackId) return track;

        // Update the relevant property
        switch (property) {
          case 'muted':
            return { ...track, ui: { ...track.ui, muted: Boolean(value) } };
          case 'solo':
            return { ...track, ui: { ...track.ui, soloed: Boolean(value) } };
          case 'volume':
            return { ...track, ui: { ...track.ui, volume: Number(value) } };
          case 'pan':
            // AudioTrack doesn't have pan in UI state currently
            return track;
          default:
            return track;
        }
      }));

      // Also try to update synth tracks through the service
      if (serviceRef.current) {
        const synthTrack = serviceRef.current.getTrack(trackId);
        if (synthTrack) {
          console.log('[LoopWorkstation] Updating synth track from engine event:', { trackId, property, value });
          switch (property) {
            case 'muted':
              serviceRef.current.updateTrackUI(trackId, { muted: Boolean(value) });
              break;
            case 'solo':
              serviceRef.current.updateTrackUI(trackId, { soloed: Boolean(value) });
              break;
            case 'volume':
              serviceRef.current.updateTrackUI(trackId, { volume: Number(value) });
              break;
            case 'pan':
              serviceRef.current.updateTrackUI(trackId, { pan: Number(value) });
              break;
          }
        }
      }
    });

    return cleanup;
  }, []);

  // Close audio device dropdown when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent): void => {
      if (deviceDropdownRef.current && !deviceDropdownRef.current.contains(event.target as Node)) {
        setIsDeviceDropdownOpen(false);
      }
    };

    if (isDeviceDropdownOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }

    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [isDeviceDropdownOpen]);

  // Listen for scanner events to reload when project changes
  useEffect(() => {
    let unsubscribe: (() => void) | undefined;
    let retryCount = 0;
    const maxRetries = 10;

    const setupListener = () => {
      if (window.electronAPI?.scanner) {
        const handleScanComplete = async (data: any) => {
          // Safety check for data
          if (!data) {
            console.warn('[LoopWorkstation] Scan complete received with no data');
            return;
          }

          // Skip scanner reloads during bulk generation to prevent duplicates
          if (bulkGeneratingScenesRef.current.size > 0) return;

          // Reload tracks from database on every scan
          if (!window.electronAPI) return;

          const service = getLoopService();
          if (service) {
            try {
              // Small delay to ensure database has been updated
              await new Promise(resolve => setTimeout(resolve, 100));
              await service.reloadTracks({ withChords: true });
            } catch (error) {
              console.error('[LoopWorkstation] Error reloading tracks:', error);
            }
          }
        };

        unsubscribe = window.electronAPI.scanner.onScanComplete(handleScanComplete);
        return true;
      }
      return false;
    };

    // Try to set up the listener immediately
    if (!setupListener()) {
      // If not available, retry with a delay
      const retryInterval = setInterval(() => {
        retryCount++;
        if (setupListener() || retryCount >= maxRetries) {
          clearInterval(retryInterval);
          if (retryCount >= maxRetries) {
            console.error('[LoopWorkstation] ❌ Failed to set up scanner listener after max retries');
          }
        }
      }, 500); // Try every 500ms

      // Cleanup on unmount
      return () => {
        clearInterval(retryInterval);
        if (unsubscribe) unsubscribe();
      };
    }

    // Cleanup if listener was set up immediately
    return () => {
      if (unsubscribe) unsubscribe();
    };
  }, []);

  // Listen for structure violation events
  useEffect(() => {
    let unsubscribeViolation: (() => void) | undefined;
    let unsubscribeValid: (() => void) | undefined;

    if (window.electronAPI?.scanner) {
      unsubscribeViolation = window.electronAPI.scanner.onStructureViolation?.((data) => {
        setStructureViolation({
          issues: data.issues,
          topLevelTracks: data.topLevelTracks,
          nestedFolders: data.nestedFolders,
          message: data.message
        });
      });

      unsubscribeValid = window.electronAPI.scanner.onStructureValid?.(() => {
        setStructureViolation(null);
      });
    }

    return () => {
      unsubscribeViolation?.();
      unsubscribeValid?.();
    };
  }, []);

  useEffect(() => {
    // Get or create service instance
    try {
      if (!serviceRef.current) {
        serviceRef.current = getLoopService();
      }
      serviceRef.current.setPlayingSceneId?.(queuePlayingSceneIdRef.current); // S-921 (optional: test doubles of the service)
      const service = serviceRef.current;

      // Get initial project
      const initialProject = service.getProject();
      if (!initialProject) {
        console.error('[LoopWorkstation] Service returned null project!');
      }

      setProject(initialProject ? { ...initialProject } : initialProject);
      void service.observeCoreOpening?.(coreOpening);

      // Initialize audio tracks from project (Migration 009: Audio track persistence)
      if (initialProject?.audioTracks && initialProject.audioTracks.length > 0) {
        setAudioTracks(initialProject.audioTracks);
      }

      // Subscribe to updates
      const handleProjectUpdate = (updatedProject: LoopProject, freshOpening = false) => {
        // CRITICAL: Create a deep copy to ensure React detects the change
        const projectCopy = {
          ...updatedProject,
          // Explicitly include activeSceneId to ensure it's updated
          activeSceneId: updatedProject.activeSceneId,
          // Deep copy audioTracks array with nested ui object (Migration 009)
          audioTracks: updatedProject.audioTracks?.map(t => ({
            ...t,
            ui: { ...t.ui },  // Deep copy ui to detect generating flag changes
          })) || [],
          // Deep copy scenes array with nested chord progressions
          scenes: updatedProject.scenes?.map(scene => ({
            ...scene,
            chordProgression: scene.chordProgression ? {
              ...scene.chordProgression,
              key: { ...scene.chordProgression.key },
              chords: [...scene.chordProgression.chords]
            } : scene.chordProgression
          })) || [],
          currentLoop: {
            ...updatedProject.currentLoop,
            // Deep copy tracks with nested ui object to detect generating flag changes
            tracks: updatedProject.currentLoop.tracks.map(t => ({
              ...t,
              ui: { ...t.ui },
              params: { ...t.params },
              plugin: { ...t.plugin },
              engineTrack: t.engineTrack ? { ...t.engineTrack } : undefined,
            })),
            // Deep copy chordProgression including nested arrays and objects
            chordProgression: {
              ...updatedProject.currentLoop.chordProgression,
              key: { ...updatedProject.currentLoop.chordProgression.key },
              chords: [...updatedProject.currentLoop.chordProgression.chords]
            }
          }
        };

        // Use functional update to preserve scene.genre: managed via contract prompt, saved directly to DB, so the
        // service's currentProject may hold a stale one. The tempo is the song's: an agent's change, a change through
        // the page API, Undo and Redo reach the display.
        setProject(prev => {
          const isProjectSwitch = freshOpening || (prev?.id && projectCopy.id && prev.id !== projectCopy.id);

          // Preserve genre and contractPrompt from scenes if set in React state
          const scenesWithPreservedGenre = projectCopy.scenes?.map(scene => {
            const prevScene = isProjectSwitch ? undefined : prev?.scenes?.find(s => s.id === scene.id);
            return {
              ...scene,
              // Use service genre if set, otherwise preserve React state's genre
              genre: scene.genre ?? prevScene?.genre,
              contractPrompt: scene.contractPrompt ?? prevScene?.contractPrompt,
              ...coreContractViewFields(scene)
            };
          }) || [];

          return {
            ...projectCopy,
            scenes: scenesWithPreservedGenre
          };
        });

        // Sync audioTracks state from project updates (Migration 009)
        // Use the deep-copied version from projectCopy to ensure React detects changes
        if (projectCopy.audioTracks && projectCopy.audioTracks.length > 0) {
          setAudioTracks(projectCopy.audioTracks);
        }
      };

      service.on('project-updated', handleProjectUpdate);

      // Subscribe to transport state changes
      const handleTransportStateChange = (playing: boolean) => {
        setIsPlaying(playing);
      };
      service.on('transport-state-changed', handleTransportStateChange);

      // Subscribe to playback position updates
      const handlePlaybackPositionUpdate = (progress: number, playing: boolean) => {
        setPlaybackProgress(progress);
        setIsPlaying(playing);
      };
      service.on('playback-position-updated', handlePlaybackPositionUpdate);

      // Refresh playback progress immediately on loop wrap or scene-queue handover so Bar 1 highlights without delay.
      const pollImmediate = () => {
        void (service as unknown as { pollTransportState?: () => Promise<void> }).pollTransportState?.();
      };
      const offLoopBoundary = window.electronAPI?.deck?.onLoopBoundary?.(() => pollImmediate());
      const offSceneQueue = window.electronAPI?.deck?.onSceneQueueChanged?.(() => pollImmediate());

      return () => {
        offLoopBoundary?.();
        offSceneQueue?.();
        service.off('project-updated', handleProjectUpdate);
        service.off('transport-state-changed', handleTransportStateChange);
        service.off('playback-position-updated', handlePlaybackPositionUpdate);
      };
    } catch (error) {
      console.error('[LoopWorkstation] CRITICAL ERROR during initialization:', error);
      // Try to at least render with a default project
      const defaultProject = {
        id: 'default',
        name: 'Loop Workstation',
        currentLoop: {
          id: 'default-loop',
          name: 'Loop 1',
          bars: 4,
          chordProgression: {
            key: { tonic: 'C', mode: 'major' as const },
            chords: ['C:maj', 'Am:min', 'F:maj', 'G:maj'] as any[],
            barsPerChord: 1,
            locked: false,
            seed: 12345
          },
          tracks: []
        },
        tempo: 120,
        createdAt: new Date(),
        updatedAt: new Date()
      };
      setProject(defaultProject as unknown as LoopProject);
    }
  }, []);

  // Listen for project switch events to trigger immediate track reload
  // This allows tracks to load instantly when switching projects via Project menu
  // instead of waiting for the next scanner poll interval
  useEffect(() => {
    const handleProjectSwitched = async (): Promise<void> => {
      const service = getLoopService();
      if (service) {
        try {
          await service.reloadTracks({ withChords: true });
        } catch (error) {
          console.error('[LoopWorkstation] Error reloading tracks after project switch:', error);
        }
      }
    };

    window.addEventListener('projectSwitched', handleProjectSwitched);
    window.addEventListener('sas:project-switched', handleProjectSwitched);
    return () => {
      window.removeEventListener('projectSwitched', handleProjectSwitched);
      window.removeEventListener('sas:project-switched', handleProjectSwitched);
    };
  }, []);

  // Listen for new project scene data to immediately update scene IDs
  // This prevents race conditions where shuffle happens before reloadTracks() completes
  useEffect(() => {
    const handleNewProjectSceneData = (event: Event): void => {
      const customEvent = event as CustomEvent<{
        projectId: string;
        scene?: {
          id: string;
          name: string;
          position: number;
          color: string;
          chord_progression: {
            id?: string;
            key: { tonic: string; mode: string };
            chords: Array<{ root: string; quality: string; position: number }>;
            barsPerChord: number;
            locked: boolean;
            seed: number | null;
          } | null;
          length_bars: number;
          start_bar: number;
          engine_item_id?: string | null;
          engine_folder_id: string | null;
          collapsed: boolean;
          genre?: string | null;
          contract_prompt?: string | null; coreContract?: CoreSceneContractView;
        };
        activeSceneId?: string;
      }>;

      const { projectId, scene, activeSceneId } = customEvent.detail;

      if (scene && serviceRef.current) {
        console.log('[LoopWorkstation] Received newProjectSceneData, immediately updating scene:', scene.id);

        // CRITICAL: Check if this is a project switch (new project ID)
        // If so, we need to clear tracks to prevent showing stale data from previous project
        const currentProject = serviceRef.current.getProject();
        const currentProjectId = currentProject?.id;
        const isProjectSwitch = projectId && currentProjectId && projectId !== currentProjectId;
        if (isProjectSwitch) {
          console.log(`[LoopWorkstation] 🔄 PROJECT SWITCH DETECTED in newProjectSceneData: ${currentProjectId} → ${projectId}`);
          console.log('[LoopWorkstation] 🔄 Clearing stale tracks from UI state');
        }

        // Transform scene data to match Scene type
        const transformedScene = {
          id: scene.id,
          name: scene.name,
          position: scene.position,
          color: scene.color,
          chordProgression: scene.chord_progression ? {
            id: scene.chord_progression.id,
            key: scene.chord_progression.key as { tonic: string; mode: 'major' | 'minor' | 'dorian' | 'phrygian' | 'lydian' | 'mixolydian' | 'aeolian' | 'locrian' | 'blues' | 'chromatic' | 'none' },
            chords: scene.chord_progression.chords.map(c => `${c.root}:${c.quality}`),
            barsPerChord: scene.chord_progression.barsPerChord,
            locked: scene.chord_progression.locked,
            seed: scene.chord_progression.seed ?? undefined
          } : {
            key: { tonic: 'C', mode: 'major' as const },
            chords: ['C:maj', 'G:maj', 'Am:min', 'F:maj'],
            barsPerChord: 1,
            locked: false
          },
          bars: scene.length_bars || 4,
          startBar: scene.start_bar || 0,
          engineFolderId: scene.engine_item_id || scene.engine_folder_id,
          collapsed: scene.collapsed || false,
          genre: scene.genre ?? undefined,
          contractPrompt: scene.contract_prompt ?? undefined,
                ...coreContractViewFields(scene),
          createdAt: new Date()
        };

        // Update the service's current project with the correct scene data
        // We need to cast through unknown because currentProject is private but we need to update it directly
        // to ensure scenes are synced before reloadTracks() completes
        const service = serviceRef.current as unknown as { currentProject?: { id?: string; scenes: typeof transformedScene[]; activeSceneId: string | null; currentLoop?: { tracks: unknown[] } } };
        if (service.currentProject) {
          // Replace any existing scenes with the correct one from the database
          service.currentProject.scenes = [transformedScene];
          service.currentProject.activeSceneId = activeSceneId || scene.id;

          // CRITICAL: If this is a project switch, also update the project ID and clear tracks
          if (isProjectSwitch && projectId) {
            service.currentProject.id = projectId;
            if (service.currentProject.currentLoop) {
              service.currentProject.currentLoop.tracks = [];
            }
          }

          console.log('[LoopWorkstation] Updated service with correct scene ID:', scene.id);

          // Also update local state
          // CRITICAL: If project switched, clear tracks to prevent showing stale data
          setProject(prev => {
            if (!prev) return prev;

            const updatedProject = {
              ...prev,
              scenes: [transformedScene],
              activeSceneId: activeSceneId || scene.id
            };

            // If project switched, also update ID and clear tracks in React state
            if (isProjectSwitch && projectId) {
              updatedProject.id = projectId;
              updatedProject.currentLoop = {
                ...prev.currentLoop,
                tracks: []  // Clear stale tracks - reloadTracks() will populate with new project's tracks
              };
              console.log('[LoopWorkstation] 🔄 Cleared tracks from React state for project switch');
            }

            return updatedProject;
          });
        }

        // Auto-open Chords panel for new project's default scene (no contract yet)
        const cp = scene.chord_progression;
        const sceneHasContract = !!(scene.genre || scene.contract_prompt) && !!(cp?.chords?.length);
        if (!sceneHasContract) {
          const targetPid = projectId || serviceRef.current?.getProject()?.id;
          // Extra delay for new-project event — re-check when timer fires so we never yank the user
          // out of Drums/Synths after they already generated chords or manually chose a stage tab.
          setTimeout(() => {
            if (liveHasContractRef.current) return;
            if (targetPid && userSelectedMobileStageForProject.current === targetPid) return;
            accordionActionsRef.current.openContractForScene();
            offerCursor(() => contractInputRef.current, 400);
          }, 500);
        }
      }
    };

    window.addEventListener('newProjectSceneData', handleNewProjectSceneData);
    return () => {
      window.removeEventListener('newProjectSceneData', handleNewProjectSceneData);
    };
  }, [setExpanded]);

  // ── Scene freeze (deep-freeze-and-export.md §9) — batch over the
  // per-track primitive via freeze:scene IPC (same implementation as the
  // scene_freeze agent tool). Aggregates are derived, refetched whenever the
  // scene list changes (which the mutations broadcast already refreshes) and
  // after our own batch completes. Hooks live HERE, above the early return.
  const [sceneFreezeStates, setSceneFreezeStates] = useState<
    Record<string, { frozen: number; freezable: number }>
  >({});
  const [freezingSceneId, setFreezingSceneId] = useState<string | null>(null);
  /** Scene whose WAV bounce (audio:exportScene) is in flight — one at a time. */
  const [exportingSceneId, setExportingSceneId] = useState<string | null>(null);

  const refreshSceneFreezeStates = useCallback(async (): Promise<void> => {
    try {
      // S-124: reads overlap during a batch; an older answer never overwrites a newer one.
      const states = await readLatestSceneFreezeStates();
      if (states) setSceneFreezeStates(states);
    } catch {
      // Non-fatal — the ❄ controls simply don't render without aggregates.
    }
  }, []);

  const sceneListForFreeze = project?.scenes;
  useEffect(() => {
    void refreshSceneFreezeStates();
  }, [refreshSceneFreezeStates, sceneListForFreeze]);

  // A single track's ❄ toggle (panel row or drawer) moves the scene count and
  // the project rollup that are derived from it. The SDK hook dispatches the
  // same event the batch handlers below use, so listening here keeps all
  // three layers of the hierarchy in step from any entry point.
  useEffect(() => {
    const onFreezeChanged = (): void => {
      void refreshSceneFreezeStates();
    };
    window.addEventListener('sas:freeze-changed', onFreezeChanged);
    // S-124: main pushes after EACH track's freeze / unfreeze commits (scene ❄,
    // Freeze ALL, agents) — the counts and row badges tick per track (0/7 →
    // 1/7 → …) in step with its toast, instead of jumping when the batch ends.
    const unsubscribeTrackChanged = subscribeFreezeTrackChanged((): void => {
      window.dispatchEvent(new CustomEvent('sas:freeze-changed'));
    });
    return () => {
      window.removeEventListener('sas:freeze-changed', onFreezeChanged);
      unsubscribeTrackChanged();
    };
  }, [refreshSceneFreezeStates]);

  // §8.1 revision (2026-07-26): a sound edit on a frozen track auto-unfreezes
  // it in main. Surface WHY the ❄ vanished (toast) and refresh every freeze
  // surface (aggregates + row badges/drawer via the same CustomEvent the
  // batch handlers dispatch).
  useEffect(() => {
    const unsubscribe = window.electronAPI?.projectBinding?.onFreezeAutoUnfrozen?.((payload) => {
      window.toast?.info(
        'Track Unfrozen',
        `"${payload.trackName}" was frozen — unfroze it so your edit (${payload.editLabel}) is audible.`
      );
      void refreshSceneFreezeStates();
      window.dispatchEvent(new CustomEvent('sas:freeze-changed'));
    });
    return () => {
      unsubscribe?.();
    };
  }, [refreshSceneFreezeStates]);

  // Freezing/unfreezing swaps the track's audio on the engine, so main stops
  // playback before it starts (freeze-playback-guard.ts). Without this the
  // user just sees their audition die for no visible reason.
  useEffect(() => {
    const unsubscribe = window.electronAPI?.projectBinding?.onFreezePlaybackStopped?.((payload) => {
      window.toast?.info(
        'Playback Stopped',
        `Stopped playback to ${payload.operation} "${payload.label}" — swapping a track's audio ` +
          `while the decks run can glitch or double it. Press play again when it finishes.`
      );
    });
    return () => {
      unsubscribe?.();
    };
  }, []);

  // Project-level ❄ rollup for the Scenes title-bar button — the third layer
  // of the freeze hierarchy (all ⊃ scene ⊃ track), each level derived from
  // the one below, never stored.
  const [freezingAll, setFreezingAll] = useState(false);
  const projectFreezeTotals = useMemo((): { frozen: number; freezable: number } => {
    let frozen = 0;
    let freezable = 0;
    for (const agg of Object.values(sceneFreezeStates)) {
      frozen += agg.frozen;
      freezable += agg.freezable;
    }
    return { frozen, freezable };
  }, [sceneFreezeStates]);

  if (!project) {
    return <div className="bg-sas-panel border-t border-sas-border p-3 text-sas-muted text-xs font-mono">
      Loop Workstation failed to initialize. Check console for errors.
    </div>;
  }

  // Shuffle a scene's chord progression via the AI composer (the SAME path as
  // the prompt box) for genuine harmonic variety, with an INSTANT offline
  // fallback so the button never dead-ends. `rerollKey:true` = the 🎲 next to the
  // key (new key + chords); `rerollKey:false` = the 🎲 next to the chords (keep
  // the current key, new chords). Routing through the AI is what fixes the
  // "same handful of transposed templates" problem; the offline engine (now
  // itself far more varied) is the fallback when the AI is unavailable.
  const shuffleViaAI = async (opts: { rerollKey: boolean }): Promise<void> => {
    const { rerollKey } = opts;
    const scene = getActiveScene();
    if (!scene) {
      window.toast?.warning(CHOOSE_A_SCENE);
      return;
    }
    if (!serviceRef.current) {
      console.warn('[LoopWorkstation] Cannot shuffle - serviceRef.current is null');
      return;
    }
    // Changing chords invalidates already-generated audio — same guard as the
    // contract prompt box (the 🎲 buttons are also disabled when locked).
    if (getActiveSceneTracks().length > 0) {
      window.toast?.warning('Chords Locked', 'Delete all tracks in this scene to change chords', 5000);
      return;
    }

    const deckSelectedSceneId = deckId && deckState?.selectedSceneId
      ? deckState.selectedSceneId
      : undefined;

    // Resolve the target scene's current key (deck-aware).
    let currentKey = project?.currentLoop?.chordProgression.key;
    if (deckSelectedSceneId && project?.scenes) {
      const targetScene = project.scenes.find(s => s.id === deckSelectedSceneId);
      if (targetScene?.chordProgression?.key) currentKey = targetScene.chordProgression.key;
    }
    if (!currentKey) currentKey = scene.chordProgression?.key;

    const contractSceneId = deckSelectedSceneId ?? scene.id;
    const bars = (scene.bars ?? 4) as 2 | 4 | 8 | 16;
    // Use the clean genre label as context — NOT contractPrompt, which is
    // freeform and may carry a bar count / key that would fight the shuffle's
    // fixed length. Sibling-scene context (via sceneId) still biases key choice.
    const genreText = scene.genre || 'a fresh chord progression';

    // Offline fallback — instant, deterministic, NEVER throws (so callers can
    // invoke it freely on any AI failure path).
    const applyOffline = async (): Promise<void> => {
      try {
        const keyString = !rerollKey && currentKey ? `in ${currentKey.tonic} ${currentKey.mode}` : '';
        // Chord-grid stride = the scene meter's slots per bar (Migration 078;
        // 4 for legacy 4/4 scenes — byte-identical).
        const shuffleSlotsPerBar = tryParseTimeSignature(scene.timeSignature ?? '4/4')?.slotsPerBar ?? 4;
        const offline = generateChordProgression(keyString, bars, shuffleSlotsPerBar);
        const newKey = rerollKey
          ? { tonic: offline.key.tonic, mode: offline.key.mode as Key['mode'] }
          : undefined;
        await serviceRef.current!.updateChordProgression(offline.chords, newKey, deckSelectedSceneId);
        window.toast?.info('Offline chords', 'AI unavailable — used offline chords');
      } catch (offlineError) {
        console.error('[LoopWorkstation] Offline shuffle fallback failed:', offlineError);
        window.toast?.error(
          rerollKey ? 'Key Change Failed' : 'Chord Change Failed',
          offlineError instanceof Error ? offlineError.message : 'Unknown error'
        );
      }
    };

    setGeneratingContractScenes(prev => new Set(prev).add(contractSceneId));
    try {
      // Chord shuffle pins the key in the prompt; key shuffle lets the AI choose.
      const prompt = !rerollKey && currentKey
        ? `${genreText} in ${currentKey.tonic} ${currentKey.mode}`
        : genreText;

      // barsAuthority 'caller': the shuffle regenerates chords for the scene's
      // EXISTING length — stray bar-count text in the genre label must never
      // resize the progression.
      const result = await window.electronAPI.contractPrompt.generate({
        prompt,
        bars,
        sceneId: contractSceneId,
        barsAuthority: 'caller',
        shuffle: true,
        rerollKey,
      });

      if ((!result.success && !result.usedDefaults) || !result.parameters || !result.chords) {
        console.warn('[LoopWorkstation] Shuffle AI returned no chords; using offline:', result.error);
        await applyOffline();
        return;
      }

      const { parameters, chords } = result;
      // Adopt the AI's key so key + chords always stay consistent. For a chord
      // shuffle the prompt pins the key, so this is normally the same key.
      const appliedKey = { tonic: parameters.key.tonic, mode: parameters.key.mode as Key['mode'] };
      await serviceRef.current.updateChordProgression(chords, appliedKey, deckSelectedSceneId);

      // Optimistically reflect the new progression in renderer state (mirrors
      // handleContractPromptSubmit — updateChordProgression does not setProject).
      const targetSceneId = deckSelectedSceneId || project?.activeSceneId;
      if (targetSceneId) {
        setProject(prev => {
          if (!prev) return prev;
          return {
            ...prev,
            scenes: prev.scenes.map(s =>
              s.id === targetSceneId
                ? {
                    ...s,
                    chordProgression: {
                      key: appliedKey,
                      chords,
                      barsPerChord: s.chordProgression?.barsPerChord ?? 1,
                      locked: false,
                      seed: s.chordProgression?.seed,
                    },
                  }
                : s
            ),
          };
        });
      }

      if (window.toast && !isAllSystemsConnected) {
        window.toast.success(
          rerollKey ? 'Key Changed' : 'Chords Changed',
          'Saved (will sync on reconnect)'
        );
      }
    } catch (error) {
      // IPC threw (timeout/abort/auth) or applying the AI result failed → offline.
      console.warn('[LoopWorkstation] Shuffle failed; using offline chords:', error);
      await applyOffline();
    } finally {
      setGeneratingContractScenes(prev => {
        const next = new Set(prev);
        next.delete(contractSceneId);
        return next;
      });
    }
  };

  const handleKeyRefresh = async (): Promise<void> => {
    await shuffleViaAI({ rerollKey: true });
  };

  const handleChordRefresh = async (): Promise<void> => {
    await shuffleViaAI({ rerollKey: false });
  };

  const handleChordChange = async (
    barIndex: number,
    newChord: string,
    beatRange?: [number, number],
  ): Promise<void> => {
    if (!getActiveScene()) {
      window.toast?.warning(CHOOSE_A_SCENE);
      return;
    }
    if (!serviceRef.current) return;

    const currentProg = getActiveScene()?.chordProgression || project.currentLoop?.chordProgression;
    if (!currentProg) return;

    // One call, one Undo step.
    const updatedChords = withChordAt(currentProg.chords, barIndex, newChord, getActiveScene()?.timeSignature, beatRange);

    const sceneId = deckId && deckState?.selectedSceneId ? deckState.selectedSceneId : undefined;
    try {
      await serviceRef.current.updateChordProgression(updatedChords, undefined, sceneId);
    } catch (error) {
      if (error instanceof SceneSelectionSupersededError) return;
      window.toast?.error('Chord Update Failed', 'The chord change could not be applied.');
    }
  };

  // Scene Management Handlers (Migration 005)
  const handleSceneCreate = async () => {
    // Check if all systems are connected before creating scene
    const blocked = blockedFor('scene.add');
    if (blocked) {
      refuseNotReady('add a scene', blocked);
      return;
    }

    if (serviceRef.current) {
      try {
        const service = serviceRef.current as any;

        // Scene name will be set to first 6 chars of ID by the service
        // Pass empty string to trigger default naming
        const sceneName = '';

        const owner = sceneEditOwner.current;
        const createdScene = await service.createScene(sceneName);
        if (sceneEditOwner.current !== owner) return;
        await service.reloadTracks();
        if (sceneEditOwner.current !== owner) return;

        // While the deck plays, making the new scene active would switch what is heard: it is listed and nothing
        // else changes. (The Chords section stays as it is too: its input belongs to the active scene.)
        if (!createdScene?.id || (deckId ? deckContextRef.current.getDeck(deckId)?.isPlaying : isPlaying)) return;

        // Stopped: the new scene becomes the active one the way a click on it does. Setting only the deck's scene
        // did not last: the project's active scene stayed, the deck followed it back, and the Contract input
        // then wrote to the previous scene. The switch opens the Chords section when it has finished (a
        // scene without a contract), so the section never opens onto a scene the switch did not reach.
        addedSceneId.current = createdScene.id;
        try {
          await handleSceneSwitch(createdScene.id);
        } finally {
          addedSceneId.current = null;
        }
      } catch (error) {
        console.error('[LoopWorkstation] Failed to create scene:', error);
      }
    }
  };

  // Create a transition SCENE (transition-as-scene, Migration 073). Throws on
  // failure so CreateTransitionModal surfaces the error inline and stays open.
  const handleCreateTransition = async (
    fromSceneId: string,
    toSceneId: string,
    barLength: number
  ): Promise<void> => {
    const blocked = blockedFor('transition.createScene');
    if (blocked) {
      triggerConnectionFlash();
      throw new Error(blocked);
    }
    if (!serviceRef.current) {
      throw new Error('Workstation service not ready');
    }
    const service = serviceRef.current as any;
    const owner = sceneEditOwner.current;
    await service.createTransitionScene(fromSceneId, toSceneId, barLength);
    if (sceneEditOwner.current !== owner) throw new SceneSelectionSupersededError('Transition creation superseded.');
    await service.reloadTracks();
    if (sceneEditOwner.current !== owner) throw new SceneSelectionSupersededError('Transition refresh superseded.');
  };

  const runSceneSwitch = async (sceneId: string | null, request: object): Promise<void> => {
    // Tagged log helper for debugging scene switches
    const logSceneSwitch = (message: string, data?: Record<string, unknown>) => {
      console.log(`[LoopWorkstation] ${message}`, data);
      if (window.electronAPI?.logging?.tag) {
        window.electronAPI.logging.tag('SCENE_SWITCH_DEBUG', message, data);
      }
    };

    logSceneSwitch('handleSceneSwitch called', { sceneId, deckId, isAllSystemsConnected });

    // Handle scene deselection (user clicked active scene to deselect)
    if (sceneId === null) {
      logSceneSwitch('Scene deselection requested');
      if (deckId) {
        // Stop playback if playing before deselecting
        const freshDeckState = deckContext.getDeck(deckId);
        if (freshDeckState?.isPlaying) {
          logSceneSwitch('Stopping deck before deselection');
          await deckContext.stopDeck(deckId);
        }
        // Deselect the scene in the deck
        deckContext.setDeckScene(deckId, null);
        logSceneSwitch('Scene deselected - deck now has no scene');
      }
      return;
    }

    // Check if all systems are connected before switching scene
    const blocked = blockedFor('scene.switch');
    if (blocked) {
      refuseNotReady('switch scenes', blocked);
      logSceneSwitch('Cannot switch scene - not all systems connected');
      return;
    }

    const bound = deckId && serviceRef.current && !isBrowserShimActive(window.electronAPI)
      && typeof window.electronAPI?.projectBinding?.switchActiveScene === 'function'
      && typeof deckContext.selectBoundScene === 'function';
    // A bound desktop selection is confirmed by the service below.
    if (deckId) {
      deckFollow.beginUserSwitch(sceneId, request);
    }
    if (deckId && !bound) {
      // Capture the playing state BEFORE the scene switch
      // IMPORTANT: Use getDeck() for fresh state instead of deckState from closure (which may be stale)
      const freshDeckState = deckContext.getDeck(deckId);
      const wasPlaying = freshDeckState?.isPlaying ?? false;
      logSceneSwitch('Deck state before scene switch', {
        deckId,
        sceneId,
        wasPlaying,
        freshDeckState: {
          isPlaying: freshDeckState?.isPlaying,
          selectedSceneId: freshDeckState?.selectedSceneId
        }
      });

      // S-254: the deck must not follow the project's still-old activeSceneId back while this switch
      // runs (that flipped every panel A→B→A→B); it follows again when the switch settles (finally).
      // Update the deck's selected scene (this calls deck.setActiveScene IPC)
      deckContext.setDeckScene(deckId, sceneId);

      // CRITICAL: If the deck was playing, ensure playback continues with the new scene
      // The backend's setActiveContent should handle this, but we call playDeck to be safe
      // This ensures seamless scene switching without requiring the user to click play again
      if (wasPlaying) {
        logSceneSwitch('Deck was playing - scheduling playback check', { deckId });
        // Small delay to ensure setDeckScene's IPC call completes first
        // Then check actual deck state and restart if needed
        setTimeout(async () => {
          // CRITICAL: Use deckContextRef.current to get FRESH deck context
          // The deckContext from closure is stale - it was captured when handleSceneSwitch was called
          const freshContext = deckContextRef.current;
          const currentDeckState = freshContext.getDeck(deckId);
          const stillPlaying = currentDeckState?.isPlaying ?? false;
          logSceneSwitch('setTimeout callback - checking deck state', {
            deckId,
            stillPlaying,
            currentDeckState: {
              isPlaying: currentDeckState?.isPlaying,
              selectedSceneId: currentDeckState?.selectedSceneId
            }
          });
          if (!stillPlaying) {
            logSceneSwitch('Deck stopped after scene switch - restarting playback', { deckId });
            await freshContext.playDeck(deckId);
          } else {
            logSceneSwitch('Deck is still playing after scene switch - no action needed', { deckId });
          }
        }, 150);
      } else {
        logSceneSwitch('Deck was NOT playing - skipping playback check', { deckId, wasPlaying });
      }
    } else {
      logSceneSwitch('Not in deck mode - skipping deck operations', { deckId });
    }

    // Overtaken by a newer click: that one is shown, and so is its mark. Lost to a project that was opening: it is said.
    const notChosen = (): void => {
      if (currentSelection.current !== request && currentSelection.current !== null) return;
      setPendingSceneId(null);
      window.toast?.info('One moment', SCENE_NOT_CHOSEN, 4000);
    };

    if (serviceRef.current) {
      try {
        const service = serviceRef.current as any;
        const previousSceneId = project?.activeSceneId;

        // OPTIMIZATION: Skip if clicking the same scene AND UI effectiveSceneId already matches
        // This prevents unnecessary mute/unmute operations while still switching back cleanly after queued boundary handovers
        if (sceneId === previousSceneId && sceneId === effectiveSceneId) {
          console.log('[LoopWorkstation] Same scene clicked, no changes needed:', sceneId);
          return;
        }

        // Tagged log for scene switching
        if (window.electronAPI?.logging?.tag) {
          window.electronAPI.logging.tag('SCENE_SWITCH', 'User switching scene', {
            from: previousSceneId,
            to: sceneId,
            sceneName: project?.scenes?.find(s => s.id === sceneId)?.name,
            isPlaying,
            timestamp: new Date().toISOString()
          });
        }

        // Set pending scene if playing (for visual feedback during quantized switching)
        if (isPlaying) {
          console.log('[LoopWorkstation] 🎵 PLAYING - Setting pending scene for visual feedback:', sceneId);
          setPendingSceneId(sceneId);
        } else {
          console.log('[LoopWorkstation] ⏸️ STOPPED - No pending scene, switching immediately');
        }

        // Switch the active scene (mutes / unmutes the scene folders)
        // If playing, this will queue the switch; if stopped, it executes immediately
        if (deckId && bound) {
          const accepted = await deckContext.selectBoundScene(
            deckId, sceneId, owner => service.switchActiveScene(sceneId, owner),
            () => currentSelection.current === request && serviceRef.current === service,
          );
          if (!accepted) return notChosen();
        } else {
          await service.switchActiveScene(sceneId);
        }

        // Load synth and audio tracks from database to the legacy engine
        // This ensures the audio engine has the MIDI data, plugins, and audio clips for this scene
        //
        // DEFERRED LOADING: During active playback, track creation and plugin loading
        // overwhelms the engine's audio thread. Defer heavy loading until playback stops.
        // activateScene() (called by setActiveContent) handles instant mute/unmute switching.
        if (isPlaying && !isBrowserShimActive(window.electronAPI)) {
          console.log('[LoopWorkstation] Deferring track loading during playback — will load when stopped:', sceneId);
          setPendingTrackLoadSceneId(sceneId);
          showToast({ type: 'info', title: 'Scene tracks will load when playback stops', duration: 3000 });
        } else if (!isPlaying) {
          console.log('[LoopWorkstation] Loading scene tracks into the legacy engine:', sceneId);

          // Load synth tracks
          if (typeof window.electronAPI?.synthTrack?.loadToEngine === 'function') {
            try {
              const synthResult = await loadSynthTracksToEngine(sceneId);
              console.log('[LoopWorkstation] Synth tracks loaded to engine:', synthResult);
              setMissingPlugins(synthResult?.missingPlugins ?? []);
            } catch (loadError) {
              console.error('[LoopWorkstation] Failed to load synth tracks to engine:', loadError);
            }
          }

          // Load audio tracks
          if (window.electronAPI?.audioTrack?.loadToEngine) {
            try {
              const audioResult = await window.electronAPI.audioTrack.loadToEngine(sceneId);
              console.log('[LoopWorkstation] Audio tracks loaded to engine:', audioResult);
              reportTrackLoadResult(audioResult, 'audio', sceneId, 'scene load');
            } catch (loadError) {
              console.error('[LoopWorkstation] Failed to load audio tracks to engine:', loadError);
            }
          }
        }

        // If stopped, clear pending immediately (switch happened instantly)
        if (!isPlaying) {
          setPendingSceneId(null);
        }

        console.log('[LoopWorkstation] 📊 State after switch call:', {
          isPlaying,
          pendingSceneId: isPlaying ? sceneId : null,
          targetSceneId: sceneId
        });

        // Reload project to reflect active scene change
        await service.reloadTracks();

        // Log after switch completes
        if (window.electronAPI?.logging?.tag) {
          const tracksAfterSwitch = project?.currentLoop?.tracks || [];
          window.electronAPI.logging.tag('SCENE_SWITCH', 'Scene switch complete', {
            newActiveSceneId: sceneId,
            totalTracksInProject: tracksAfterSwitch.length,
            tracksWithMatchingScene: tracksAfterSwitch.filter(t => t.sceneId === sceneId).length,
            wasPending: isPlaying
          });
        }
        // Auto-open Chords panel if the newly selected scene has no contract yet.
        // This guides the user to describe a mood before adding tracks.
        // (A scene Add Scene has just made is not in this render's project yet, and has no contract.)
        const switchedScene = project?.scenes?.find(s => s.id === sceneId);
        const deckNowPlaying = deckId ? Boolean(deckContextRef.current.getDeck(deckId)?.isPlaying) : isPlaying;
        let hasSceneTracks = (project?.currentLoop?.tracks ?? []).some(t => t.sceneId === sceneId);
        if (!hasSceneTracks && typeof window !== 'undefined' && isBrowserShimActive(window.electronAPI)) {
          try {
            hasSceneTracks = getBrowserPluginStateStore().listSceneTracks(sceneId).length > 0;
          } catch {
            // ignore
          }
        }
        if (
          (switchedScene || addedSceneId.current === sceneId) &&
          !(isMobileStageMode && addedSceneId.current !== sceneId && (deckNowPlaying || hasSceneTracks))
        ) {
          const cp = switchedScene?.chordProgression;
          const sceneHasContract = !!(switchedScene?.genre || switchedScene?.contractPrompt) && !!(cp?.chords?.length);
          if (!sceneHasContract) {
            openContractForScene();
            offerCursor(() => contractInputRef.current, 400);
          }
        }
      } catch (error) {
        if (error instanceof SceneSelectionSupersededError) return notChosen();
        console.error('[LoopWorkstation] Failed to switch scene:', error);
        setPendingSceneId(null); // Clear pending on error
      }
    }
  };
  const handleSceneSwitch = async (sceneId: string | null): Promise<void> => {
    const request = {};
    currentSelection.current = request;
    try {
      await runSceneSwitch(sceneId, request);
    } finally {
      // S-254: the switch settled — done, failed, refused or thrown: the deck follows the project's
      // active scene again (the user's, the old one after a failure, or an external activation).
      if (sceneId) deckFollow.endUserSwitch(sceneId, request);
    }
  };
  revealSceneSwitchRef.current = handleSceneSwitch; // S-216: the reveal switches scenes the way a click does

  const handleSceneDelete = async (sceneId: string) => {
    // Check if all systems are connected before deleting scene
    const blocked = blockedFor('scene.delete');
    if (blocked) {
      refuseNotReady('delete the scene', blocked);
      return;
    }

    if (serviceRef.current && project?.scenes && project.scenes.length > 1) {
      const owner = sceneEditOwner.current;
      try {
        const service = serviceRef.current as any;

        // Delete scene via IPC (handles chord progression, the scene folder, and tracks)
        invalidateContracts([sceneId]);
        const result = await window.electronAPI.projectBinding.deleteScene(sceneId);
        if (owner !== sceneEditOwner.current) return;

        if (result.success) {
          console.log('[LoopWorkstation] 🗑️ Scene deleted successfully');
          console.log('[LoopWorkstation] 🗑️ New active scene from backend:', result.newActiveSceneId);

          // Reload project to reflect deletion
          await service.reloadTracks();
          if (owner !== sceneEditOwner.current) return;

          // Programmatically switch to the new active scene (same as clicking the scene button)
          // The desktop engine names none when the open scene was deleted: then the first one left, so the page never stands empty.
          const next = result.newActiveSceneId ?? project.scenes.find(scene => scene.id !== sceneId)?.id;
          if (next) {
            console.log('[LoopWorkstation] 🗑️ Programmatically switching to scene:', next);
            await handleSceneSwitch(next);
          }
        } else {
          console.error('[LoopWorkstation] Failed to delete scene:', result.error);
          showToast({ type: 'error', title: 'The scene was not deleted', message: result.error || 'Try again.' });
        }
      } catch (error) {
        if (owner !== sceneEditOwner.current) return;
        console.error('[LoopWorkstation] Failed to delete scene:', error);
        showToast({ type: 'error', title: 'The scene was not deleted', message: error instanceof Error ? error.message : String(error) });
      }
    }
  };

  const handleExportSceneToAbleton = async (sceneId: string): Promise<void> => {
    if (!project?.id) return;
    try {
      const result = await window.electronAPI.binding.exportSceneToAbleton(project.id, sceneId);
      if (result.canceled) return;
      if (result.success) {
        const tracks = result.trackCount ?? 0;
        showToast(abletonSent(`${tracks} track${tracks === 1 ? '' : 's'}`, result));
      } else if (isUnsupportedOnWeb(result)) {
        showToast({ type: 'info', title: 'Ableton export is in the desktop app', message: result.error });
      } else {
        showToast({ type: 'error', title: 'Ableton export failed', message: result.error || '' });
      }
    } catch (err) {
      showToast({
        type: 'error',
        title: 'Ableton export failed',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };

  // Bounce one scene to a user-chosen .wav. The IPC handler reuses the cached
  // render when present and otherwise renders fresh at the device sample rate;
  // the save dialog is shown main-side. Mirrors handleExportSceneToAbleton.
  const handleExportSceneAudio = async (sceneId: string): Promise<void> => {
    if (exportingSceneId) return;
    const scene = project?.scenes?.find((s: Scene) => s.id === sceneId);
    setExportingSceneId(sceneId);
    try {
      const result = await window.electronAPI.audio.exportScene({
        sceneId,
        defaultFilename: scene ? getSceneDisplayName(scene) : undefined,
      });
      if (result.canceled) return;
      if (result.success && result.filePath) {
        const filename = result.filePath.split(/[\\/]/).pop() || result.filePath;
        showToast(result.warning
          ? { type: 'warning', title: 'Audio exported', message: `${filename}: ${result.warning}`, duration: 12_000 }
          : { type: 'success', title: 'Audio exported', message: filename });
      } else {
        showToast({ type: 'error', title: 'Export failed', message: result.error || '' });
      }
    } catch (err) {
      showToast({
        type: 'error',
        title: 'Export failed',
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setExportingSceneId(null);
    }
  };

  const handleSceneFreeze = async (sceneId: string, unfreeze: boolean): Promise<void> => {
    if (freezingSceneId) return;
    // S-866 A3: a scene whose tracks hold recorded clips asks first (lab switch only); cancel freezes nothing.
    if (!unfreeze && !(await confirmFreezeOverRecordedClips({ sceneIds: [sceneId] }))) return;
    // S-157: the batch's direction (the busy button says "Freezing n/m…") and its outcome (a
    // freeze pass that changed nothing because tracks refused makes the next click unfreeze).
    const direction = unfreeze ? 'unfreeze' : 'freeze';
    let outcome: Parameters<typeof endFreezeBatch>[1] = { direction, done: 0, failed: 0 };
    beginFreezeBatch(sceneId, direction);
    setFreezingSceneId(sceneId);
    try {
      const result = await window.electronAPI.projectBinding.freezeScene(sceneId, unfreeze);
      outcome = { direction, done: result.done?.length ?? 0, failed: result.failed?.length ?? 0 };
      // S-158: stuck is known before the toast offers its way out (for this scene's track set).
      endFreezeBatch(sceneId, outcome, sceneFreezeStates[sceneId]?.freezable ?? null);
      if (result.success) {
        const n = result.done?.length ?? 0;
        window.toast?.success(
          unfreeze ? 'Scene Unfrozen' : 'Scene Frozen',
          `${n} track(s) ${unfreeze ? 'unfrozen' : 'frozen'}` +
            ((result.skipped?.length ?? 0) > 0 ? ` · ${result.skipped!.length} already done` : '')
        );
      } else {
        const detail = result.failed?.length ? result.failed.join(' · ') : result.error || 'The track was not frozen. Try again.';
        const frozenAfter = (sceneFreezeStates[sceneId]?.frozen ?? 0) + outcome.done;
        showFreezeFailureToast(
          unfreeze ? 'Unfreeze Failed' : 'Freeze Failed',
          detail,
          !unfreeze && offersUnfreezeAll(sceneId, frozenAfter) ? sceneId : null
        );
      }
    } catch (error) {
      window.toast?.error('Freeze Failed', error instanceof Error ? error.message : String(error));
    } finally {
      endFreezeBatch(sceneId, outcome, sceneFreezeStates[sceneId]?.freezable ?? null);
      setFreezingSceneId(null);
      void refreshSceneFreezeStates();
      // Poke every mounted track-row badge/drawer (SDK useTrackFreeze listens).
      window.dispatchEvent(new CustomEvent('sas:freeze-changed'));
    }
  };

  // Freeze/unfreeze EVERY scene — sequential over the same per-scene batch
  // (renders serialize on the render lock anyway); freezingSceneId cascades
  // down the navigator as each scene processes.
  const handleFreezeAll = async (forced?: FreezeDirection): Promise<void> => {
    if (freezingAll || freezingSceneId || !project?.scenes) return;
    // S-157/S-158: the toggle rule (or the toast's forced "Unfreeze all"); the batch records the
    // per-scene and project-wide outcome (stuck) before it returns — freeze-all-batch.ts.
    try {
      const outcome = await runFreezeAllBatch({
        scenes: project.scenes,
        states: sceneFreezeStates,
        totals: projectFreezeTotals,
        direction: forced,
        freezeScene: (sceneId: string, unfreeze: boolean, operationId?: string) =>
          window.electronAPI.projectBinding.freezeScene(sceneId, unfreeze, operationId),
        // S-255 (D-104): Play stays blocked across the whole Freeze ALL, between scenes too.
        beginOperation: async (label: string, scenes: number): Promise<string | null> =>
          (await window.electronAPI.projectBinding.beginFreezeOperation({ label, total: scenes })).operationId ?? null,
        endOperation: async (operationId: string): Promise<void> => {
          await window.electronAPI.projectBinding.endFreezeOperation(operationId);
        },
        confirm: (sceneIds: string[]) => confirmFreezeOverRecordedClips({ sceneIds }),
        onStart: () => setFreezingAll(true),
        onScene: (sceneId: string) => setFreezingSceneId(sceneId),
      });
      if (!outcome) return;
      const unfreezeAll = outcome.direction === 'unfreeze';
      if (outcome.failures.length === 0) {
        window.toast?.success(
          unfreezeAll ? 'Project Unfrozen' : 'Project Frozen',
          `${outcome.done} track(s) across ${outcome.scenes} scene(s)`
        );
      } else {
        showFreezeFailureToast(
          unfreezeAll ? 'Unfreeze All — partial' : 'Freeze All — partial',
          `${outcome.done} ok · ${outcome.failures.length} failed: ${outcome.failures.join(' · ')}`,
          !unfreezeAll && offersUnfreezeAll(ALL_SCENES, outcome.frozenAfter) ? ALL_SCENES : null
        );
      }
    } catch (error) {
      window.toast?.error('Freeze All Failed', error instanceof Error ? error.message : String(error));
    } finally {
      setFreezingSceneId(null);
      setFreezingAll(false);
      void refreshSceneFreezeStates();
      // Poke every mounted track-row badge/drawer (SDK useTrackFreeze listens).
      window.dispatchEvent(new CustomEvent('sas:freeze-changed'));
    }
  };
  // S-158: the partial toast's "Unfreeze all" runs the latest handlers (fresh state + busy guards).
  // A plain assignment each render, not a hook.
  setScopeUnfreezer((scope: string): void => {
    if (scope === ALL_SCENES) void handleFreezeAll('unfreeze');
    else void handleSceneFreeze(scope, true);
  });

  // ── Anchor Mix ───────────────────────────────────────────────────────────
  // The modal owns the two-phase flow (measure once, preview locally); these
  // two thin handlers just unwrap the IPC envelope into resolve/reject so the
  // modal can render the failure inline.

  // Anchor picker options. Plain const, not a hook — it is only read while
  // the modal is open, and a fresh array identity each render is harmless
  // (the modal keys its measurement off `open`, never off this list).
  const anchorMixTracks: AnchorMixSceneTrack[] = getActiveSceneTracks().map((t) => ({
    trackDbId: t.id,
    name: t.name || t.role || 'Track',
    role: t.role ?? null,
  }));

  // These two get a FRESH IDENTITY on every render — they live below the
  // `if (!project)` early return above, so they cannot be useCallback'd
  // (rules-of-hooks). AnchorMixModal must therefore never key a measurement
  // off callback identity; it reads both through refs. See the ref comment
  // there — an identity-sensitive effect fired one stop-the-world bounce per
  // meter tick.
  const handleAnchorMixPlan = async (params: {
    targetPeakDb: number;
    anchorTrackId?: string;
  }): Promise<AnchorMixPlan> => {
    const result = await window.electronAPI.projectBinding.anchorMixPlan(params);
    if (!result.success || !result.plan) {
      throw new Error(result.error ?? 'Failed to measure the anchor track');
    }
    return result.plan;
  };

  const handleAnchorMixApply = async (params: {
    targetPeakDb: number;
    anchorTrackId?: string;
  }): Promise<void> => {
    const result = await window.electronAPI.projectBinding.anchorMixApply(params);
    if (!result.success) {
      const failures = (result.failed ?? []).join(' · ');
      throw new Error(result.error || failures || 'The mix was not anchored. Try again.');
    }
    setAnchorMixTargetDb(params.targetPeakDb);
    const delta = result.plan?.deltaDb ?? 0;
    const moved = result.moved?.length ?? 0;
    // The move is one uniform delta and the headroom clamp guarantees nothing
    // hit a rail, so re-anchoring to the PRE-move level is an exact undo.
    // Toasts carry no action buttons, so name the number instead of implying
    // a one-click revert that does not exist.
    const anchorName = result.plan?.anchor.name ?? 'the anchor';
    const priorPeakDb = result.plan?.anchor.effectivePeakDb;
    window.toast?.success(
      'Mix Anchored',
      `${moved} track${moved === 1 ? '' : 's'} moved ${delta > 0 ? '+' : ''}${delta.toFixed(1)} dB.` +
        (typeof priorPeakDb === 'number'
          ? ` To put it back, anchor ${anchorName} to ${priorPeakDb.toFixed(1)} dB.`
          : '')
    );
  };

  const handleSceneDuplicate = async (sceneId: string): Promise<void> => {
    const blocked = blockedFor('scene.duplicate');
    if (blocked) {
      refuseNotReady('duplicate the scene', blocked);
      return;
    }

    if (serviceRef.current) {
      const owner = sceneEditOwner.current;
      try {
        const service = serviceRef.current as any;
        const result = await window.electronAPI.projectBinding.duplicateScene(sceneId);
        if (owner !== sceneEditOwner.current) return;

        if (result.success && result.dbScene) {
          console.log('[LoopWorkstation] Scene duplicated successfully:', result.dbScene.id);
          await service.reloadTracks();
          if (owner !== sceneEditOwner.current) return;
          await handleSceneSwitch(result.dbScene.id);
          if (owner !== sceneEditOwner.current) return;
          window.toast?.success(
            'Scene Duplicated',
            result.dbScene.displayName ?? 'New scene created'
          );
        } else {
          const msg = result.error || 'The scene was not duplicated. Try again.';
          console.error('[LoopWorkstation] Failed to duplicate scene:', msg);
          window.toast?.error('Duplicate Failed', msg);
        }
      } catch (error) {
        if (owner !== sceneEditOwner.current) return;
        console.error('[LoopWorkstation] Failed to duplicate scene:', error);
        window.toast?.error(
          'Duplicate Failed',
          error instanceof Error ? error.message : String(error)
        );
      }
    }
  };

  /**
   * Handle scene display name change (user-editable name)
   * Migration 017: Scene display names
   */
  const handleSceneDisplayNameChange = async (sceneId: string, displayName: string | null, valid: () => boolean = () => true, undoStep?: string): Promise<boolean> => {
    const owner = sceneEditOwner.current;
    const current = () => owner === sceneEditOwner.current && valid();
    try {
      console.log('[LoopWorkstation] Updating scene display name:', { sceneId, displayName });
      const result = undoStep === undefined
        ? await window.electronAPI.loopProject.updateSceneDisplayName(sceneId, displayName)
        : await window.electronAPI.loopProject.updateSceneDisplayName(sceneId, displayName, undoStep);
      if (!current()) return false;
      if (result.success) {
        // Update local state with setProject to trigger React re-render. The name that was saved can differ from the
        // one asked for: a cleared name becomes the scene's default one.
        const savedName = (result as { displayName?: string }).displayName ?? displayName ?? undefined;
        setProject(prev => {
          if (!prev || !current()) return prev;
          return {
            ...prev,
            scenes: prev.scenes.map(s =>
              s.id === sceneId ? { ...s, displayName: savedName } : s
            )
          };
        });
        console.log('[LoopWorkstation] Scene display name updated successfully');
        return true;
      } else {
        console.error('[LoopWorkstation] Failed to update scene display name:', result.error);
        window.toast?.error('Rename Failed', result.error || 'Could not save the scene name.');
      }
    } catch (error) {
      if (!current()) return false;
      console.error('[LoopWorkstation] Error updating scene display name:', error);
      window.toast?.error('Rename Failed', 'Could not save the scene name.');
    }
    return false;
  };



  const handlePlayPause = async () => {
    console.log(`[LoopWorkstation] handlePlayPause called - deckId=${deckId}, deckState.isPlaying=${deckState?.isPlaying}, isPlaying=${isPlaying}, timestamp=${Date.now()}`);

    // Unlock AudioContext synchronously within the user's touch/click gesture on mobile browsers (Android Chrome)
    // before any async checks or stem preparation run.
    const currentlyPlayingNow = deckId ? (deckState?.isPlaying ?? false) : isPlaying;
    if (!currentlyPlayingNow && isBrowserMode) {
      void window.electronAPI?.connection?.reconnect?.('api');
    }

    // The app can have a scene that this page has not read yet: ask, then press again with it.
    // What is playing can always be stopped.
    if (!getActiveScene() && !deckState?.isPlaying) {
      await withChosenScene(() => { void playPauseRef.current(); });
      return;
    }

    // Check if all systems are connected before toggling playback
    const blocked = blockedFor('transport.play');
    if (blocked) {
      refuseNotReady('play', blocked);
      return;
    }

    // Check for tracks that have prompts but haven't been generated
    // Only warn when starting playback, not when stopping
    const currentlyPlaying = deckId ? (deckState?.isPlaying ?? false) : isPlaying;
    if (!currentlyPlaying) {
      const ungeneratedTracks = getActiveSceneTracks().filter(
        track => track.prompt?.trim() && !track.role
      );
      if (ungeneratedTracks.length > 0) {
        const trackNames = ungeneratedTracks.map(t => t.prompt || 'untitled').join(', ');
        console.warn('[LoopWorkstation] Found ungenerated tracks:', ungeneratedTracks.map(t => t.id));
        window.toast?.warning(
          'Ungenerated Tracks',
          `${ungeneratedTracks.length} track(s) have prompts but no MIDI: ${trackNames}. ${isFingerPage() ? 'Press Create' : 'Press Enter'} in each track to generate.`
        );
        // Don't block playback, just warn
      }
    }

    // Use deck-specific playback if deckId is provided
    if (deckId) {
      const currentlyPlaying = deckState?.isPlaying ?? false;
      if (currentlyPlaying) {
        await deckContext.stopDeck(deckId);
      } else {
        // Play runs without the synth: say how many tracks are silent, and why.
        const synthTracks = await deckContext.playDeck(deckId);
        const notice = readiness ? silentTracksNotice(synthTracks, readiness) : null;
        if (notice) window.toast?.warning(...notice, 5000);
      }
      return;
    }

    // Fallback to global playback if no deckId (shouldn't happen in dual-deck mode)
    if (serviceRef.current) {
      await serviceRef.current.togglePlayback();
    }
  };

  playPauseRef.current = handlePlayPause;

  /**
   * Handle BPM/tempo change from the editable BPM display
   * Only callable when no tracks exist for the current scene
   * Updates the legacy engine via deck.setGlobalBPM, which also auto-saves the .sas file
   * ALWAYS saves to database, even if engine connection fails
   * BPM is locked when scenes/transitions exist to maintain audio consistency
   */
  const handleBarsChange = async (newBars: 2 | 4 | 8 | 16): Promise<void> => {
    const scene = getActiveScene();
    if (!scene) {
      window.toast?.warning(CHOOSE_A_SCENE);
      return;
    }
    // A scene with tracks changes length too: its notes stay and its chords are cleared. New chords are never composed
    // under tracks that were written for others: the musician describes the scene again, or undoes.
    const hasTracks = getActiveSceneTrackCount() > 0 || getActiveSceneAudioTracks().length > 0;
    // When the scene has a stored contractPrompt (Migration 043), re-run the
    // LLM with the prompt + appended bar count so the new chord progression
    // is sized for the new length. Without a stored prompt we fall back to
    // the original path: scene:setBars clears the chord progression and the
    // user re-prompts to fill it.
    const storedPrompt = hasTracks ? undefined : scene.contractPrompt?.trim();

    // Re-clicking the ALREADY-selected bar count is a no-op only when there's
    // nothing to regenerate from. With a stored prompt, re-clicking the current
    // length re-sends the prompt (length embedded) to compose a FRESH
    // progression at that length — the user-facing "regenerate at N bars".
    if (scene.bars === newBars && !storedPrompt) return;

    const { request, current } = beginContractEdit(scene.id);
    const applyBarsToState = (id: string, bars: number, chordsCleared = false): void =>
      setProject(prev =>
        current() && prev && prev.id === project?.id
          ? {
              ...prev,
              scenes: prev.scenes.map(s => s.id !== id ? s : {
                ...s,
                bars,
                ...(chordsCleared ? { chordProgression: { ...s.chordProgression, chords: [], seed: undefined } } : {}),
              }),
            }
          : prev
      );
    const tellChordsCleared = (): void => {
      if (current()) window.toast?.info('Bars Updated', CHORDS_CLEARED);
    };
    const localFallback: LocalBarsChangeDeps = {
      sceneId: scene.id,
      bars: newBars,
      setBars: (id, bars) => window.electronAPI.scene.setBars(id, bars),
      updateServiceBars: (id, bars, chordProgressionCleared) => {
        if (current()) serviceRef.current?.updateSceneBars(id, bars, { chordProgressionCleared });
      },
      applyStateBars: applyBarsToState,
      onChordsCleared: tellChordsCleared,
      onErrorToast: (title, msg) => { if (current()) window.toast?.error(title, msg); },
    };

    if (storedPrompt) {
      setPendingSceneBars(prev => ({ ...prev, [scene.id]: newBars }));
      setGeneratingContractScenes(prev => new Set(prev).add(scene.id));
      try {
        const augmentedPrompt = `${storedPrompt} (${newBars} bars)`;
        console.log('[LoopWorkstation] Regenerating chords for new bar count:', augmentedPrompt);
        // barsAuthority 'caller': the user just picked newBars on the selector —
        // that choice is authoritative. The STORED prompt text may carry a stale
        // bar count from a previous length (e.g. "8 bars in f minor" regenerated
        // at 16); without 'caller' the service would compose to the stale count
        // and leave bars 9-16 without chords (riff-daddy bug, 2026-07-04).
        const genResult = await window.electronAPI.contractPrompt.generate({
          prompt: augmentedPrompt,
          bars: newBars,
          sceneId: scene.id,
          barsAuthority: 'caller',
          // The scene keeps its meter too, whatever the stored words say.
          meterAuthority: 'caller',
          timeSignature: scene.timeSignature ?? '4/4',
        });

        if (!current()) return;
        if (
          (!genResult.success && !genResult.usedDefaults) ||
          !genResult.parameters ||
          !genResult.chords
        ) {
          if (shouldFallbackToLocalBars(window.electronAPI, genResult.refused)) {
            await applyLocalBarsChange(localFallback);
            return;
          }
          console.error('[LoopWorkstation] Bar-change regen failed:', genResult.error);
          if (window.toast && genResult.refused !== 'SIGNED_OUT') {
            window.toast.error('Set Bars Failed', genResult.error || 'The chords for the new length were not made. Try again.');
          }
          return; // bars unchanged
        }

        // A progression that does not fill the new length in the scene's meter is never stored.
        if (!chordsFillScene(genResult.chords, newBars, scene.timeSignature)) {
          console.error(`[LoopWorkstation] ${genResult.chords.length} chords came back for ${newBars} bars of ${scene.timeSignature ?? '4/4'}`);
          window.toast?.error('Set Bars Failed', 'The new chords did not fit the new length, so the scene was not changed. Try again.');
          return;
        }

        const setBarsResult = await window.electronAPI.scene.setBars(scene.id, newBars);
        if (!current()) return;
        if (!setBarsResult.success) {
          window.toast?.error('Set Bars Failed', setBarsResult.error || 'The number of bars was not changed. Try again.');
          return;
        }
        // Keep the service's in-memory model in sync so a later project-updated
        // emit doesn't rebuild this scene from a stale bar count (see updateSceneBars).
        serviceRef.current?.updateSceneBars(scene.id, newBars);

        if (serviceRef.current) {
          await serviceRef.current.updateChordProgression(
            genResult.chords,
            { tonic: genResult.parameters.key.tonic, mode: genResult.parameters.key.mode as Key['mode'] },
            scene.id
          );
        }

        if (!current()) return;
        // Optimistically reflect both the new bar length AND the freshly
        // generated chord progression in renderer state. Without the chord
        // progression update here, the Compose gate (`hasContract`) reads a
        // stale/empty chordProgression and disables the button after regen.
        setProject(prev => {
          if (!current() || !prev || prev.id !== project?.id) return prev;
          return {
            ...prev,
            scenes: prev.scenes.map(s =>
              s.id === scene.id
                ? {
                    ...s,
                    bars: newBars,
                    chordProgression: {
                      key: {
                        tonic: genResult.parameters!.key.tonic,
                        mode: genResult.parameters!.key.mode as Key['mode'],
                      },
                      chords: genResult.chords!,
                      barsPerChord: s.chordProgression?.barsPerChord ?? 1,
                      locked: false,
                      seed: s.chordProgression?.seed,
                    },
                  }
                : s
            ),
          };
        });

        window.toast?.success('Bars Updated', `Scene set to ${newBars} bars`);
      } catch (err) {
        if (!current()) return;
        const errMsg = err instanceof Error ? err.message : String(err);
        console.error('[LoopWorkstation] handleBarsChange regen error:', err);
        window.toast?.error('Set Bars Failed', errMsg);
      } finally {
        if (current()) {
          request.running = false;
          setPendingSceneBars(prev => {
            const next = { ...prev };
            delete next[scene.id];
            return next;
          });
          setGeneratingContractScenes(prev => {
            const next = new Set(prev);
            next.delete(scene.id);
            return next;
          });
        }
      }
      return;
    }

    // Fallback: no stored prompt — original "set bars + clear chords" path.
    //
    // Reflect the new length in renderer state OPTIMISTICALLY, BEFORE awaiting
    // the IPC round-trip. handleContractPromptSubmit reads the active scene's
    // `bars` at submit time, so a quick "click 16 → type prompt → Enter" would
    // otherwise race the setBars persist and generate the contract at the stale
    // (default 4) length. Applying the pick to state first makes the bar button
    // take effect immediately and the subsequent prompt order-independent; we
    // roll the optimistic value back if the persist fails.
    const prevBars = scene.bars;
    applyBarsToState(scene.id, newBars);
    try {
      const result = await window.electronAPI.scene.setBars(scene.id, newBars);
      if (!current()) return;
      if (!result.success) {
        applyBarsToState(scene.id, prevBars);
        window.toast?.error('Set Bars Failed', result.error || 'The number of bars was not changed. Try again.');
        return;
      }
      // Mirror the persisted length into the service so a later project-updated
      // emit doesn't clobber the optimistic value back (see updateSceneBars).
      const chordProgressionCleared = result.chordProgressionCleared === true;
      serviceRef.current?.updateSceneBars(scene.id, newBars, { chordProgressionCleared });
      if (chordProgressionCleared) {
        applyBarsToState(scene.id, newBars, true);
        tellChordsCleared();
      }
    } catch (err) {
      if (!current()) return;
      applyBarsToState(scene.id, prevBars);
      console.error('[LoopWorkstation] handleBarsChange error:', err);
      window.toast?.error('Set Bars Failed', err instanceof Error ? err.message : String(err));
    } finally {
      request.running = false;
    }
  };

  /**
   * Handle a Meter (time signature) pick from the Contract panel's select
   * (Migration 078). Mirrors handleBarsChange: locked → toast; else persist
   * via scene:setTimeSignature (which clears the chord progression when the
   * meter changes), sync the service + local state, then — when the scene
   * has a stored contractPrompt — regenerate the contract at the new meter
   * with barsAuthority+meterAuthority 'caller'. The flow body lives in
   * runTimeSignatureChange (loop-workstation/time-signature-change.ts) with
   * the state appliers bound here.
   */
  const handleTimeSignatureChange = async (newMeter: string): Promise<void> => {
    const scene = getActiveScene();
    const locked = getActiveSceneTracks().length > 0 || getActiveSceneAudioTracks().length > 0;
    const edit = scene && !locked && (scene.timeSignature ?? '4/4') !== newMeter
      ? beginContractEdit(scene.id) : null;
    const current = edit?.current ?? (() => true);
    try {
      await runTimeSignatureChange(newMeter, {
        scene: scene
          ? {
              id: scene.id,
              bars: scene.bars,
              timeSignature: scene.timeSignature,
              contractPrompt: scene.contractPrompt,
            }
          : null,
        locked,
        current,
        service: serviceRef.current,
        applyMeterToState: (sceneId, timeSignature, chordProgressionCleared) => {
          setProject(prev => {
            if (!current() || !prev || prev.id !== project?.id) return prev;
            return {
              ...prev,
              scenes: prev.scenes.map(s =>
                s.id === sceneId
                  ? {
                      ...s,
                      timeSignature,
                      // setTimeSignature dropped the progression row — reflect
                      // the cleared grid (empty chords, key retained) so the
                      // panel doesn't keep showing a grid shaped for the old
                      // meter (mirrors how the DB now reads).
                      ...(chordProgressionCleared
                        ? {
                            chordProgression: {
                              ...s.chordProgression,
                              chords: [],
                              seed: undefined,
                            },
                          }
                        : {}),
                    }
                  : s
              ),
            };
          });
        },
        applyContractToState: (sceneId, timeSignature, key, chords) => {
          // Mirrors handleBarsChange's stored-prompt setProject block: reflect
          // meter + the freshly generated progression so the Compose gate
          // (`hasContract`) sees the new chords immediately.
          setProject(prev => {
            if (!current() || !prev || prev.id !== project?.id) return prev;
            return {
              ...prev,
              scenes: prev.scenes.map(s =>
                s.id === sceneId
                  ? {
                      ...s,
                      timeSignature,
                      chordProgression: {
                        key: { tonic: key.tonic, mode: key.mode },
                        chords,
                        barsPerChord: s.chordProgression?.barsPerChord ?? 1,
                        locked: false,
                        seed: s.chordProgression?.seed,
                      },
                    }
                  : s
              ),
            };
          });
        },
        setGenerating: (sceneId, generating) => {
          setGeneratingContractScenes(prev => {
            const next = new Set(prev);
            if (generating) next.add(sceneId);
            else next.delete(sceneId);
            return next;
          });
        },
      });
    } finally {
      if (edit) edit.request.running = false;
    }
  };

  const handleTempoChange = async (newBpm: number, undoStep?: string): Promise<boolean> => {
    if (!isBrowserShimActive(window.electronAPI)) {
      try {
        return await desktopTempo(newBpm, undoStep);
      } catch (error) {
        window.toast?.error('Tempo Update Failed', 'Could not change the project tempo.');
        throw error;
      }
    }
    console.log('[LoopWorkstation] Changing tempo to:', newBpm);

    let engineUpdateFailed = false;
    let bpmLocked = false;

    // Try to update the legacy engine if connected
    if (blockedFor('project.setTempo') === null) {
      try {
        // Update the legacy engine tempo via deck.setGlobalBPM
        // This also saves the project to persist the change to .sas file
        // The IPC handler will check BPM lock status and return an error if locked
        const result = undoStep === undefined
          ? await window.electronAPI.deck.setGlobalBPM(newBpm)
          : await window.electronAPI.deck.setGlobalBPM(newBpm, undoStep);

        if (!result.success) {
          console.error('[LoopWorkstation] Failed to set tempo in engine:', result.error);
          // Check if BPM is locked (scenes/transitions exist)
          if (result.bpmLocked) {
            bpmLocked = true;
            if (window.toast) {
              window.toast.warning('BPM Locked', result.error || 'BPM cannot be changed with existing scenes/transitions');
            }
            return false; // Don't save to database either
          }
          engineUpdateFailed = true;
        } else {
          console.log('[LoopWorkstation] Tempo updated in the legacy engine');
        }
      } catch (error) {
        console.error('[LoopWorkstation] Engine tempo update error:', error);
        engineUpdateFailed = true;
      }
    } else {
      console.warn('[LoopWorkstation] Engine not connected, skipping engine tempo update');
      engineUpdateFailed = true;
    }

    // Don't update if BPM was locked
    if (bpmLocked) {
      return false;
    }

    // ALWAYS update local project state immediately for responsive UI
    // Use functional update to avoid race conditions with other setProject calls
    setProject(prev => prev ? { ...prev, tempo: newBpm } : prev);

    // ALWAYS save tempo to database - this is the source of truth on project reload
    // Pass project.id to prevent race condition when scanner switches projects
    // The IPC handler will also check BPM lock status
    try {
      const saveResult = undoStep === undefined
        ? await window.electronAPI.projectBinding.saveTempo(newBpm, project?.id)
        : await window.electronAPI.projectBinding.saveTempo(newBpm, project?.id, undefined, undoStep);
      if (!saveResult.success) {
        // Check if BPM is locked
        if ((saveResult as { bpmLocked?: boolean }).bpmLocked) {
          console.log('[LoopWorkstation] BPM save blocked - locked');
          if (window.toast) {
            window.toast.warning('BPM Locked', saveResult.error || 'BPM cannot be changed with existing scenes/transitions');
          }
          // Revert local state
          setProject(prev => prev ? { ...prev, tempo: project?.tempo ?? prev.tempo } : prev);
          return false;
        }
        throw new Error(saveResult.error);
      }
      console.log('[LoopWorkstation] Tempo saved to database:', newBpm, 'for project:', project?.id);
      // Sync renderer-side service's in-memory project tempo
      // Ensures subsequent project-updated events carry correct BPM
      if (serviceRef.current) {
        serviceRef.current.updateTempo(newBpm);
      }
    } catch (dbError) {
      console.error('[LoopWorkstation] Failed to save tempo to database:', dbError);
      if (window.toast) {
        window.toast.error('Tempo not changed', 'The tempo was not saved. Set it again.');
      }
      throw dbError;
    }

    // Show appropriate toast
    if (window.toast) {
      if (engineUpdateFailed) {
        window.toast.success('Tempo Saved', `BPM set to ${newBpm} (heard once the audio engine is connected again)`);
      } else if (undoStep === undefined) {
        // A description says its tempo in the one notice at its end.
        window.toast.success('Tempo Updated', `BPM set to ${newBpm}`);
      }
    }
    return true;
  };

  /**
   * Handle contract prompt submission - AI-powered musical parameter generation
   * Uses lightweight LLM to extract BPM, key, and style from natural language,
   * then generates appropriate chord progression.
   */
  const handleContractPromptSubmit = async (prompt: string): Promise<void> => {
    recordDiagnostic('contract_submit');
    // Guard: require scene selection
    if (!getActiveScene()) {
      window.toast?.warning(CHOOSE_A_SCENE);
      return;
    }

    // Check if tracks exist - contract changes would invalidate existing audio. #585: a scene that got tracks before a
    // contract may have the MISSING contract filled in (the same rule as set_musical_context): its bars, meter, tempo
    // and any chords it already has stay; a description that would change them is refused before anything is written.
    const fillMode = contractFillMode(getActiveScene(), getActiveSceneTrackCount());
    if (fillMode === 'locked') {
      if (window.toast) {
        window.toast.warning(
          'Chords Locked',
          'Delete all tracks in this scene to change the chords',
          5000
        );
      }
      return;
    }

    console.log('[LoopWorkstation] Generating contract from prompt:', prompt);
    const contractSceneId = getActiveScene()!.id;
    const { request, current } = beginContractEdit(contractSceneId);
    // One action by the musician, one Undo (D-1013, #683 row 85): every save of this description carries one token,
    // so the length, the meter, the tempo, the key with its chords and genre, the prompt, the scene's first name and
    // the audit are ONE step of the history. `wrote` is true once a save of this description changed the project.
    const undoStep = newPageUndoStep();
    let wrote = false;
    let settled = false;
    // The contract is written whole or not at all: a save refused after others were taken takes them back, and
    // because they are one step that is one Undo.
    const takeBack = async (): Promise<boolean> => {
      if (!wrote) return true;
      wrote = false;
      try {
        const undone = await window.electronAPI.undo.undo();
        await serviceRef.current?.reloadTracks({ withChords: true });
        return undone?.ok === true;
      } catch (undoError) {
        console.warn('[LoopWorkstation] Could not take back the unfinished contract:', undoError);
        return false;
      }
    };
    setContractFailure(null);
    setGeneratingContractScenes(prev => new Set(prev).add(contractSceneId));
    const sendKey = isFingerPage() ? 'Send' : 'Enter'; // A phone's keyboard has no Enter that a musician would look for
    const showContractFailure = (message: string, signedOut = false): void => {
      setContractFailure({
        sceneId: contractSceneId,
        message: signedOut ? `Sign in again and press ${sendKey}.` : message,
      });
    };

    // Capture tempo at start for concurrent BPM conformance.
    // If another contract changes tempo while this one is awaiting LLM,
    // the ref will reflect the new tempo and we conform instead of overwriting.
    const tempoAtStart = projectTempoRef.current;

    try {
      const sceneBars = (getActiveScene()?.bars ?? 4) as 2 | 4 | 8 | 16;
      const sceneMeter = getActiveScene()?.timeSignature ?? '4/4';
      // meterAuthority defaults to 'prompt': an explicit "N/D" in the typed
      // text (e.g. "a waltz in 3/4") may override the scene's stored meter,
      // reported back as `effectiveTimeSignature` (applied below). The main
      // process resolves the scene's stored meter itself via sceneId.
      const result = await window.electronAPI.contractPrompt.generate({
        prompt,
        bars: sceneBars,
        sceneId: contractSceneId,
      });
      if (!current()) return;

      if ((!result.success && !result.usedDefaults) || !result.parameters || !result.chords) {
        console.error('[LoopWorkstation] Contract generation failed:', result.error);
        if (window.toast && result.refused !== 'SIGNED_OUT') {
          window.toast.error('Generation Failed', result.error || 'Nothing was made from the description. Try again.');
        }
        showContractFailure(plainError(result.error, `Nothing was made from the description. Press ${sendKey} to try again.`), result.refused === 'SIGNED_OUT');
        return;
      }

      const { parameters, chords } = result;
      console.log('[LoopWorkstation] Generated contract:', parameters);
      if (fillMode !== 'free') {
        const askedBars = result.effectiveBars ?? sceneBars;
        const askedMeter = result.effectiveTimeSignature ?? sceneMeter;
        if (askedBars !== sceneBars || askedMeter !== sceneMeter) {
          window.toast?.warning(
            'Chords Locked',
            `The description asks for ${askedBars} bars in ${askedMeter}; this scene's tracks keep it at ${sceneBars} bars in ${sceneMeter}. Nothing was changed.`,
            6000
          );
          return;
        }
      }
      console.log('[LoopWorkstation] Extracted BPM:', parameters.bpm, 'Current project tempo:', project?.tempo);

      // If the prompt explicitly mentioned a bar count and it differs from the
      // scene's current bars, apply the new length BEFORE writing chords —
      // scene:setBars clears the existing chord_progression row when length_bars
      // changes, so writing chords first would just lose them. The chord array
      // returned by the service is already sized for `effectiveBars`.
      const effectiveBars = result.effectiveBars ?? sceneBars;
      if (effectiveBars !== sceneBars) {
        console.log(
          `[LoopWorkstation] Prompt extracted bars=${effectiveBars}, scene was ${sceneBars} — updating length`
        );
        const setBarsResult = await window.electronAPI.scene.setBars(contractSceneId, effectiveBars, undoStep);
        if (!current()) return;
        if (setBarsResult.success) wrote = true;
        if (!setBarsResult.success) {
          console.error('[LoopWorkstation] Could not apply prompt bars:', setBarsResult.error);
          if (window.toast) {
            window.toast.error('Bars Update Failed', setBarsResult.error || 'The number of bars was not changed. Set it in the scene.');
          }
          return;
        }
        // Keep the service's in-memory model in sync with the new length so a
        // later project-updated emit doesn't rebuild from the stale bar count.
        serviceRef.current?.updateSceneBars(contractSceneId, effectiveBars);
        setProject(prev => {
          if (!prev || !current() || prev.id !== project?.id) return prev;
          return {
            ...prev,
            scenes: prev.scenes.map(s =>
              s.id === contractSceneId ? { ...s, bars: effectiveBars } : s
            ),
          };
        });
      }

      // Meter twin of the bars block above (Migration 078): when the prompt
      // named a time signature and the meterAuthority gate let it win, the
      // result carries effectiveTimeSignature ≠ the scene's meter. The
      // RENDERER owns applying it (the contract-prompt IPC only reports it)
      // — and it MUST be applied BEFORE writing chords: scene:setTimeSignature
      // clears the chord_progression row when the meter changes, so writing
      // chords first would just lose them. The chord array returned by the
      // service is already shaped for effectiveTimeSignature.
      const effectiveMeter = result.effectiveTimeSignature ?? sceneMeter;
      if (effectiveMeter !== sceneMeter) {
        console.log(
          `[LoopWorkstation] Prompt extracted meter=${effectiveMeter}, scene was ${sceneMeter} — updating time signature`
        );
        const setTsResult = await window.electronAPI.scene.setTimeSignature(
          contractSceneId,
          effectiveMeter,
          undoStep
        );
        if (!current()) return;
        if (setTsResult.success) wrote = true;
        if (!setTsResult.success) {
          await takeBack();
          console.error('[LoopWorkstation] Could not apply prompt meter:', setTsResult.error);
          if (window.toast) {
            window.toast.error(
              'Time Signature Update Failed',
              setTsResult.error || 'The time signature was not changed. Set it in the scene.'
            );
          }
          return;
        }
        // Keep the service's in-memory model in sync so a later
        // project-updated emit doesn't rebuild from the stale meter (the
        // cleared-progression flag is irrelevant here — the fresh chords are
        // written immediately below).
        serviceRef.current?.updateSceneTimeSignature(contractSceneId, effectiveMeter);
        setProject(prev => {
          if (!prev || !current() || prev.id !== project?.id) return prev;
          return {
            ...prev,
            scenes: prev.scenes.map(s =>
              s.id === contractSceneId ? { ...s, timeSignature: effectiveMeter } : s
            ),
          };
        });
      }

      // BPM conformance: detect if another concurrent contract already changed BPM
      const currentTempo = projectTempoRef.current;
      const tempoChangedDuringGeneration = currentTempo !== tempoAtStart;
      let bpmIsLocked = false;

      if (tempoChangedDuringGeneration) {
        // Another concurrent contract already set BPM → conform to it
        console.log('[LoopWorkstation] BPM already changed during generation, conforming to:', currentTempo);
        bpmIsLocked = true;
        if (parameters.bpm !== currentTempo && window.toast) {
          window.toast.info(
            'BPM Locked',
            `The description suggested ${parameters.bpm} BPM but using ${currentTempo} BPM (set by another scene). All scenes share one tempo.`
          );
        }
      } else {
        // No concurrent change — check standard BPM lock (2+ scenes / transitions)
        const lockStatusResult = await window.electronAPI.deck.getBpmLockStatus();
        if (!current()) return;
        // #585: filling in a contract under existing tracks never re-times them, and 2+ scenes lock global BPM.
        bpmIsLocked =
          fillMode !== 'free' ||
          tempoHeldByScenes(project?.scenes) !== null ||
          !!(lockStatusResult.success && lockStatusResult.lockStatus?.isLocked);

        if (bpmIsLocked) {
          // BPM is locked - use existing project tempo, ignore extracted BPM
          console.log('[LoopWorkstation] BPM is locked (scenes/transitions exist), using existing tempo:', project?.tempo);
          if (parameters.bpm !== project?.tempo && window.toast) {
            window.toast.info(
              'BPM Locked',
              `The description suggested ${parameters.bpm} BPM but keeping ${project?.tempo ?? 'current'} BPM. All scenes share one tempo — delete other scenes to change it.`
            );
          }
        } else if (project && parameters.bpm !== project.tempo) {
          // BPM is not locked and differs from current - update it
          console.log('[LoopWorkstation] BPM not locked and differs, calling handleTempoChange with:', parameters.bpm);
          const tempoSet = await handleTempoChange(parameters.bpm, undoStep);
          if (!current()) return;
          if (!tempoSet) {
            await takeBack();
            return;
          }
          wrote = true;
        } else {
          console.log('[LoopWorkstation] BPM unchanged, skipping tempo update. project:', !!project, 'match:', parameters.bpm === project?.tempo);
        }
      }

      // The contract is written whole or not at all (#683 row 76): the key and chords go with the genre in one
      // undoable step, the prompt follows, and a refused prompt takes the first step back. A scene never keeps a
      // description's key without its genre and prompt.
      // #585: under existing tracks, a chord progression the scene already has stays (only its genre is filled in).
      const keepChords = fillMode === 'genreOnly';
      const targetSceneId = contractSceneId;
      // null is valid: the extraction returned no genre, and the scene's genre stays as it is.
      const contractGenre = parameters.genre ?? null;
      console.log('[LoopWorkstation] Genre extraction result:', { genre: parameters.genre, targetSceneId, extracted: parameters.extracted?.genre });
      const contractKey = { tonic: parameters.key.tonic, mode: parameters.key.mode as Key['mode'] };
      const written = await writeContractWhole({
        music: async () => {
          const service = serviceRef.current;
          if (service && !keepChords) {
            await service.updateChordProgression(chords, contractKey, contractSceneId, current, { ...(contractGenre === null ? {} : { genre: contractGenre }), undoStep });
            wrote = true;
            return { changed: true };
          }
          if (contractGenre === null) return { changed: wrote };
          const saved: { success: boolean; error?: string; unchanged?: boolean } =
            await window.electronAPI.projectBinding.saveSceneGenre(targetSceneId, contractGenre, undoStep);
          if (saved?.success !== true) throw new Error(saved?.error || 'The genre was not saved.');
          if (saved.unchanged !== true) wrote = true;
          return { changed: wrote };
        },
        prompt: () => window.electronAPI.projectBinding.saveSceneContractPrompt(targetSceneId, prompt, undoStep),
        // Every save so far is in this description's step: one Undo takes all of them back.
        undo: takeBack,
        current,
      });
      settled = true;
      if (written.outcome === 'superseded') return;
      if (written.outcome === 'refused') {
        console.warn('[LoopWorkstation] Contract not saved:', written.error, { undone: written.undone });
        const message = written.undone
          ? `The chords were not saved and the scene is as it was. ${written.error}`
          : `The description was not saved, and its key and chords could not be taken back: press Undo. ${written.error}`;
        window.toast?.error('Chords Not Saved', message);
        showContractFailure(plainError(message));
        return;
      }
      serviceRef.current?.updateSceneContractPrompt(targetSceneId, prompt);
      console.log('[LoopWorkstation] Contract written:', { key: contractKey, genre: contractGenre, prompt });

      // Reflect the whole contract in renderer state, once.
      // updateChordProgression mutates the service's project object but does
      // not call setProject, so React doesn't re-render. The Compose gate
      // (`hasContract`) reads `scene.chordProgression.chords` and stays
      // disabled without this update — particularly after a bar-length
      // change where setSceneBars cleared the prior progression.
      //
      // CRITICAL: this MUST also re-apply `bars: effectiveBars` (and the
      // Migration 078 `timeSignature: effectiveMeter`). The earlier
      // optimistic updates (in the setBars/setTimeSignature blocks above) get
      // clobbered back to stale values by updateChordProgression's synchronous
      // `project-updated` emit → handleProjectUpdate (which rebuilds scenes from
      // the service's stale in-memory `bars`). This final write runs AFTER that
      // emit, so it restores the correct values. Without it the panel renders
      // `scene.bars` rows (e.g. 4) for an N-bar progression (e.g. 8) — the
      // "prompt bar count ignored" display bug (and its meter twin).
      setProject(prev => {
        if (!prev || !current() || prev.id !== project?.id) return prev;
        return {
          ...prev,
          scenes: prev.scenes.map(s =>
            s.id === targetSceneId
              ? {
                  ...s,
                  ...(keepChords ? {} : {
                    bars: effectiveBars,
                    timeSignature: effectiveMeter,
                    chordProgression: {
                      key: contractKey,
                      chords,
                      barsPerChord: s.chordProgression?.barsPerChord ?? 1,
                      locked: false,
                      seed: s.chordProgression?.seed,
                    },
                  }),
                  ...(contractGenre === null ? {} : { genre: contractGenre }),
                  contractPrompt: prompt,
                }
              : s
          ),
        };
      });

      // Auto-name scene from contract prompt if no display name set
      if (targetSceneId) {
        const targetScene = project?.scenes.find((s: Scene): boolean => s.id === targetSceneId);
        if (targetScene && !targetScene.displayName) {
          const autoName: string = cutText(prompt.trim(), 8).trimEnd();
          if (autoName.length > 0) {
            await handleSceneDisplayNameChange(targetSceneId, autoName, current, undoStep);
            if (!current()) return;
          }
        }
      }

      // Save extraction audit values for debugging (Migration 038)
      if (targetSceneId && parameters.extracted) {
        try {
          await window.electronAPI.projectBinding.saveSceneExtractionAudit(targetSceneId, parameters.extracted, undoStep);
          if (!current()) return;
          console.log('[LoopWorkstation] Extraction audit saved:', parameters.extracted);
        } catch (auditError) {
          if (!current()) return;
          console.error('[LoopWorkstation] Failed to save extraction audit:', auditError);
        }
      }

      // Show success toast with generated parameters
      if (window.toast) {
        const displayBpm = bpmIsLocked ? (project?.tempo ?? parameters.bpm) : parameters.bpm;
        window.toast.success('Chords Generated', describedWords({ parameters, usedDefaults: result.usedDefaults }, {
          bpm: displayBpm,
          ...(effectiveBars !== sceneBars ? { bars: effectiveBars } : {}),
          ...(effectiveMeter !== sceneMeter ? { meter: effectiveMeter } : {}),
        }));
      }

      // Desktop UX flow: once a scene contract is generated, immediately reveal Drums & Synths
      // alongside Contract so track creation is front-and-center instead of collapsed at the bottom.
      const isMobileViewport =
        isFingerPage() ||
        (typeof window !== 'undefined' &&
          typeof window.matchMedia === 'function' &&
          window.matchMedia('(max-width: 639px)').matches);
      if (!isMobileViewport && deckId === 'left') {
        const postContractPanels = [
          'chords',
          '@signalsandsorcery/drum-generator',
          '@signalsandsorcery/synth-generator',
        ].filter((id) => isSectionVisible(id));
        if (postContractPanels.length > 0) {
          expandSectionsTogether(postContractPanels);
          // Keep the top of the rail (Contract + Drums + Synths) anchored in view rather than
          // letting the last newly-expanded panel scroll Contract above the fold.
          requestAnimationFrame(() => {
            const rail = document.querySelector('[data-testid="accordion-panel-rail"]');
            if (rail && typeof rail.scrollTo === 'function') {
              rail.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
            }
          });
          setTimeout(() => {
            const rail = document.querySelector('[data-testid="accordion-panel-rail"]');
            if (rail && typeof rail.scrollTo === 'function') {
              rail.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
            }
          }, 80);
        }
      }
    } catch (error) {
      if (!current()) return;
      // A save was refused on the way (the chords, the tempo): what this description had already saved goes back.
      if (!settled) await takeBack();
      console.error('[LoopWorkstation] Contract prompt error:', error);
      const errMsg = error instanceof Error ? error.message : 'Unknown error';
      window.toast?.error('Generation Failed', errMsg);
      showContractFailure(plainError(errMsg));
    } finally {
      if (current()) {
        request.running = false;
        setGeneratingContractScenes(prev => { const next = new Set(prev); next.delete(contractSceneId); return next; });
        setContractProgressByScene(prev => { const next = new Map(prev); next.delete(contractSceneId); return next; });
      }
    }
  };

  return (
    <div
      data-testid="loop-workstation"
      data-mobile-stage={isMobileStageMode ? activeMobileStage : undefined}
      className="bg-sas-panel border-t border-sas-border p-3 flex flex-col h-full overflow-hidden relative font-mono"
    >
      {/* Mobile Single-Operation Stage Switcher (<640px Web Lab): replaces the desktop accordion pile */}
      {isBrowserMode && deckId === 'left' && (
        <div
          data-testid="mobile-stage-tabs"
          role="tablist"
          aria-label="Mobile studio workspace"
          className="sm:hidden grid grid-flow-col auto-cols-fr gap-1 p-1 mb-2 rounded-xl bg-sas-bg border border-sas-border flex-shrink-0"
        >
          {(
            [
              {
                id: 'scenes' as const,
                label: 'Scenes',
                count: (project?.scenes?.length ?? 0) > 1 ? project!.scenes!.length : 0,
              },
              {
                id: 'chords' as const,
                label: 'Chords',
                count: 0,
              },
              {
                id: 'drums' as const,
                label: 'Drums',
                count: mobilePanelCounts.drums,
              },
              {
                id: 'synths' as const,
                label: 'Synths',
                count: mobilePanelCounts.synths,
              },
              ...(builtinEnabled['@signalsandsorcery/recorder']
                ? [{ id: 'recorder' as const, label: 'Record', count: 0 }]
                : []),
              ...(builtinEnabled['@signalsandsorcery/animate']
                ? [{ id: 'animate' as const, label: 'Animate', count: 0 }]
                : []),
            ]
          ).map((tab) => {
            const active = activeMobileStage === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`mobile-stage-tab-${tab.id}`}
                onClick={() => selectMobileStage(tab.id)}
                className={`min-h-[38px] px-1 rounded-lg text-[10px] min-[390px]:text-[11px] tracking-tight font-semibold flex items-center justify-center gap-1 transition-all ${
                  active
                    ? 'bg-sas-accent text-sas-bg shadow-sm'
                    : 'text-sas-muted hover:text-sas-text'
                }`}
              >
                <span className="truncate">{tab.label}</span>
                {tab.count > 0 && (
                  <span
                    data-testid={`mobile-stage-count-${tab.id}`}
                    className={`px-1.5 py-0.5 rounded-full text-[10px] leading-none font-bold ${
                      active
                        ? 'bg-sas-bg/25 text-sas-bg'
                        : 'bg-sas-accent/20 text-sas-accent'
                    }`}
                  >
                    {tab.count}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}
      {/* Missing-plugin banner — shown when this project references plugins
          that aren't installed on this machine. Baked content keeps playing;
          runtime-required tracks are auto-muted. */}
      <MissingPluginsBanner missing={missingPlugins} />

      {/* Structure Violation Warning - Blocks operations */}
      {structureViolation && (
        <div className="bg-sas-danger/20 border border-sas-danger/50 rounded-sm p-2 mb-2 text-sas-danger text-xs flex-shrink-0">
          <div className="font-bold mb-1">⛔ Track Structure Violation - Operations Blocked</div>
          <div className="mb-1">{structureViolation.message}</div>
          {structureViolation.topLevelTracks.length > 0 && (
            <div className="ml-2">• Top-level tracks: {structureViolation.topLevelTracks.join(', ')}</div>
          )}
          {structureViolation.nestedFolders.length > 0 && (
            <div className="ml-2">• Nested folders: {structureViolation.nestedFolders.join(', ')}</div>
          )}
        </div>
      )}

      {/* Accordion Container - All collapsible sections */}
      <div data-testid="accordion-container" className="accordion-container flex-1 min-h-0 flex flex-col">
        {/* Scenes Section - Vertical Navigator (always interactive, even in solo mode) */}
        <AccordionSection
          id="scenes"
          title={selectedSceneName ? `Scenes — ${selectedSceneName}` : 'Scenes'}
          subtitle={(project?.scenes?.length ?? 0) > 1 ? `${project!.scenes!.length} scenes` : 'add & switch scenes'}
          isExpanded={isExpanded('scenes')}
          onToggle={(id) => toggleSection(id as AccordionSectionId)}
          testId="accordion-section-scenes"
          headerContent={
            <div className="flex items-center gap-1">
              <FreezeAllButton
                totals={projectFreezeTotals}
                freezingAll={freezingAll}
                busyElsewhere={freezingSceneId !== null}
                onToggle={(direction: FreezeDirection): void => {
                  void handleFreezeAll(direction);
                }}
              />
              {/* Anchor Mix — gain-stage the scene against one reference
                  track. Sits beside ❄ because both are whole-scene mix
                  gestures. */}
              <button
                data-testid="anchor-mix-btn"
                disabled={freezingAll || freezingSceneId !== null || !effectiveSceneId}
                onClick={(e) => {
                  e.stopPropagation();
                  setIsAnchorMixOpen(true);
                }}
                className="px-1.5 py-0.5 text-xs rounded-sm transition-colors flex items-center text-sas-muted hover:text-sas-accent hover:bg-sas-accent/10 disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-sas-muted"
                aria-label="Anchor Mix"
                title={
                  effectiveSceneId
                    ? 'Anchor Mix — set a reference track to a target peak and move every fader with it'
                    : 'Anchor Mix — select a scene first'
                }
              >
                <Anchor className="w-3.5 h-3.5" />
              </button>
              {expandButton}
            </div>
          }
          backgroundStyle={getBackgroundStyle('scenes')}
        >
          {project.scenes && project.scenes.length > 0 && (
              <VerticalSceneNavigator
                key={JSON.stringify([deckId, project.id, coreOpening])}
                scenes={project.scenes}
                activeSceneId={effectiveSceneId}
                onSceneSwitch={handleSceneSwitch}
                onSceneCreate={handleSceneCreate}
                onSceneDelete={handleSceneDelete}
                onSceneDuplicate={handleSceneDuplicate}
                sceneFreezeStates={sceneFreezeStates}
                onSceneFreeze={handleSceneFreeze}
                freezingSceneId={freezingSceneId}
                // The desktop app writes these; Web would only answer that it cannot.
                onExportSceneToAbleton={isBrowserShimActive(window.electronAPI) ? undefined : handleExportSceneToAbleton}
                onExportSceneAudio={handleExportSceneAudio}
                exportingSceneId={exportingSceneId}
                onSceneDisplayNameChange={handleSceneDisplayNameChange}
                pendingSceneId={pendingSceneId}
                playingSceneId={queueOnThisDeck ? (sceneQueue?.playingSceneId ?? null) : null}
                queuedSceneId={queueOnThisDeck ? (sceneQueue?.queuedSceneId ?? null) : null}
                isPlaying={isPlaying}
                playbackProgress={playbackProgress}
                showCurrentPlayingBox={false}
                currentPlayingScene={null}
                headerLabel={undefined}
                noSelectionText={undefined}
                showAddButton
                projectTempo={project.tempo}
                loadingSceneId={pendingTrackLoadSceneId}
                sceneLoopRanges={sceneLoopRanges}
                onSceneLoopRangeChange={handleSceneLoopRangeChange}
                sceneLevels={sceneLevelState.levels}
                sceneLegacyLevels={sceneLevelState.legacy}
                onSceneLevelChange={sceneLevelState.setLevel}
                sceneLevelsDisabled={sceneLevelState.support === 'no'}
                sceneMeters={sceneMeters}
                sceneGlyphs={sceneGlyphsById}
                // A phone hides this section's header, and the button in it.
                onAnchorMix={isMobileStageMode ? (): void => setIsAnchorMixOpen(true) : undefined}
                anchorMixDisabled={freezingAll || freezingSceneId !== null || !effectiveSceneId}
              />
          )}
          {onOpenTransitions && project.scenes && project.scenes.length > 1 && (
            <div className="sm:hidden px-2 pb-2 pt-1 border-t border-sas-border/60">
              <button
                type="button"
                data-testid="scenes-open-transitions"
                onClick={onOpenTransitions}
                className="w-full min-h-[38px] px-3 py-1.5 rounded-sm border border-sas-accent/40 bg-sas-accent/10 hover:bg-sas-accent/20 hover:border-sas-accent text-sas-accent text-xs font-mono flex items-center justify-between transition-colors"
              >
                <span className="flex items-center gap-2">
                  <svg className="w-3.5 h-3.5 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7h12m0 0l-4-4m4 4l-4 4m0 6H4m0 0l4 4m-4-4l4-4" />
                  </svg>
                  <span>{isBrowserShimActive(window.electronAPI) ? 'Transitions & Publish' : 'Transitions'}</span>
                </span>
                <span aria-hidden="true">→</span>
              </button>
            </div>
          )}
        </AccordionSection>

        {/* Create Transition modal (transition-as-scene, Migration 073) */}
        <CreateTransitionModal
          key={JSON.stringify([deckId, project.id, coreOpening])}
          open={isTransitionModalOpen}
          scenes={project.scenes ?? []}
          defaultBarLength={(getActiveScene()?.bars ?? 4)}
          onClose={() => setIsTransitionModalOpen(false)}
          onCreate={handleCreateTransition}
        />

        {/* Anchor Mix (it moves the scene's real faders) */}
        <AnchorMixModal
          open={isAnchorMixOpen}
          tracks={anchorMixTracks}
          defaultTargetPeakDb={anchorMixTargetDb}
          onClose={() => setIsAnchorMixOpen(false)}
          onPlan={handleAnchorMixPlan}
          onApply={handleAnchorMixApply}
        />

        {/* S-866 A3: the freeze warning for recorded clips (store-recording lab switch only) */}
        {storeRecordingLabInRenderer() && <RecordedClipsFreezeConfirm />}

        {/* Wrapper for non-Scenes sections. */}
        <div className="flex-1 min-h-[var(--sas-panel-rail-min-h)] flex flex-col relative">
          {/* Panel rail — THE scroller for every non-Scenes section.
              13 builtin panels + Contract can stack taller than the column;
              before this existed their headers overflowed `.accordion-container`
              (overflow-hidden) and the bottom rows were silently clipped, while
              the open panel got squeezed to whatever was left.

              `flex-auto` (basis: auto), not `flex-1` (basis: 0%): two flex-1
              siblings — Scenes and this rail — would split the column 50/50
              regardless of content. Basis-auto lets each side's real content
              size participate, so both "Scenes expanded" and "a panel expanded"
              distribute correctly; the rail then shrinks (min-h-0) and scrolls.

              Sections stay MOUNTED when scrolled out of view — same contract as
              collapsed sections (in-flight generation progress must survive). */}
          <div
            data-testid="accordion-panel-rail"
            data-multi-open={
              Object.entries(expandedSections).filter(([k, v]) => v && k !== 'scenes').length > 1
                ? 'true'
                : undefined
            }
            className="flex-auto min-h-0 flex flex-col overflow-y-auto overflow-x-hidden [scrollbar-gutter:stable] pb-28 sm:pb-0"
          >
          {/* Chords */}
        <AccordionSection
          id="chords"
          title="Chords"
          isExpanded={isExpanded('chords')}
          onToggle={(id) => toggleSection(id as AccordionSectionId)}
          testId="accordion-section-chords"
          isLoading={isGeneratingContractForCurrentScene}
          backgroundStyle={getBackgroundStyle('chords')}
          subtitle={
            !project
              ? undefined
              : !effectiveSceneId
                ? 'select a scene first'
                : !synthSceneContext?.hasContract
                  ? 'start here: describe your scene'
                  : synthSceneContext.key
                    ? `${synthSceneContext.key.tonic} ${synthSceneContext.key.mode} · ${synthSceneContext.bpm} BPM`
                    : undefined
          }
        >
          {!getActiveScene() ? (
            <div data-testid="no-scene-placeholder-chords" className="flex items-center justify-center py-8">
              <button
                data-testid="select-scene-link-chords"
                onClick={() => toggleSection('scenes')}
                className="text-sas-muted text-xs hover:text-sas-accent transition-colors underline underline-offset-2"
              >
                Select a Scene
              </button>
            </div>
          ) : isGeneratingContractForCurrentScene ? (
            <div data-testid="contract-regenerating" className="p-4">
              <SorceryProgressBar
                isLoading={true}
                statusText="GENERATING CHORDS..."
                initialProgress={contractProgressByScene.get(contractProgressSceneId!) ?? 0}
                onProgressChange={(p: number): void => {
                  if (contractProgressSceneId) {
                    setContractProgressByScene(prev => new Map(prev).set(contractProgressSceneId, p));
                  }
                }}
              />
            </div>
          ) : (
          <div className="p-2 space-y-2">
            {/* Description input - AI-powered contract generation */}
            <div
              className="flex items-center gap-2 p-2 min-w-0 bg-sas-panel-alt rounded-sm border border-sas-border"
              onClick={() => {
                if (contractFillMode(getActiveScene(), getActiveSceneTracks().length) === 'locked') {
                  window.toast?.warning('Chords Locked', 'Delete all tracks in this scene to change the chords');
                }
              }}
            >
              <span className="text-sas-muted text-xs uppercase tracking-wide whitespace-nowrap hidden sm:inline">Description:</span>
              <input
                ref={contractInputRef}
                type="text"
                enterKeyHint="send"
                value={contractDescription}
                onChange={(e) => {
                  setContractDescription(e.target.value);
                  contractWords.type(e.target.value);
                }}
                onKeyDown={(e) => {
                  if (isComposingKey(e.nativeEvent)) return;
                  if (e.key === 'Escape') {
                    e.stopPropagation();
                    setContractDescription('');
                    contractWords.type('');
                    setContractFailure(null);
                  }
                  if (e.key === 'Enter' && !e.repeat && contractDescription.trim()) {
                    e.preventDefault();
                    handleContractPromptSubmit(contractDescription.trim());
                  }
                }}
                aria-label="Describe your scene"
                placeholder={contractUnavailable ? `The description is unavailable (${activeContractView?.status})` : 'Describe your scene so we can create a chord progression e.x (Dark hiphop beat in E minor)'}
                disabled={contractInputLocked || contractUnavailable}
                data-testid="contract-description-input"
                className={`scroll-mt-10 scroll-mb-11 flex-1 min-w-0 px-2 py-1.5 sm:py-1 text-base sm:text-xs bg-sas-panel border border-sas-border rounded-sm text-sas-text placeholder-sas-muted/60 focus:border-sas-accent focus:outline-none ${
                  contractInputLocked ? 'opacity-50 cursor-not-allowed pointer-events-none' : ''
                }`}
              />
              <button
                type="button"
                disabled={contractInputLocked || contractUnavailable || !contractDescription.trim()}
                onClick={(e) => {
                  e.stopPropagation();
                  if (contractDescription.trim()) {
                    handleContractPromptSubmit(contractDescription.trim());
                  }
                }}
                data-testid="contract-description-submit"
                className={`shrink-0 min-h-[36px] min-w-[44px] sm:min-h-0 sm:min-w-0 px-3 py-1.5 sm:py-1 text-xs font-medium rounded-sm border transition-colors whitespace-nowrap ${
                  contractInputLocked || contractUnavailable || !contractDescription.trim()
                    ? 'bg-sas-panel border-sas-border text-sas-muted cursor-not-allowed'
                    : 'bg-sas-accent border-sas-accent text-sas-bg hover:bg-sas-accent/80'
                }`}
              >
                Send
              </button>
              {contractInputLocked && (
                <span className="shrink-0 text-sas-brass text-[10px]" title="Delete tracks to unlock">🔒</span>
              )}
            </div>
            {contractFailure?.sceneId === effectiveSceneId && (
              <p role="alert" className="px-2 text-xs text-sas-danger">{contractFailure.message}</p>
            )}
            {!synthSceneContext?.hasContract && !contractInputLocked && !contractUnavailable && (
              <p className="px-2 text-xs text-sas-muted">
                Describe the mood, genre or tempo, then press {fingerPage ? 'Send' : 'Enter'} to set the key, chords and tempo.
              </p>
            )}

            {/* Bars selector + Meter select. Only the meter is locked once the scene has tracks. */}
            {(() => {
              const activeScene = getActiveScene();
              const activeBars = (activeScene?.bars ?? 4) as 2 | 4 | 8 | 16;
              const meterLocked =
                getActiveSceneTrackCount() > 0 ||
                getActiveSceneAudioTracks().length > 0;
              return (
                <>
                <div
                  className="flex flex-wrap sm:flex-nowrap items-center gap-1.5 sm:gap-2 p-2 bg-sas-panel-alt rounded-sm border border-sas-border min-w-0"
                  data-testid="scene-bars-selector"
                >
                  <span className="text-sas-muted text-xs uppercase tracking-wide whitespace-nowrap">
                    Bars:
                  </span>
                  <div className="flex gap-1">
                    {ALLOWED_SCENE_BARS.map(b => {
                      const btnState = getSceneBarsButtonState({
                        option: b,
                        activeBars,
                        pendingBars: activeScene ? pendingSceneBars[activeScene.id] : undefined,
                      });
                      return (
                        <button
                          key={b}
                          type="button"
                          onClick={() => { void handleBarsChange(b); }}
                          data-testid={`scene-bars-option-${b}`}
                          aria-label={`${b} bars`}
                          aria-pressed={btnState.ariaPressed}
                          data-pending={btnState.isPending ? 'true' : undefined}
                          className={btnState.className}
                        >
                          {b}
                        </button>
                      );
                    })}
                  </div>
                  {/* Create Transition — Desktop only (Web/Mobile Lab uses audio-generated Transitions & Minstrel) */}
                  {!isBrowserShimActive(window.electronAPI) && (() => {
                    const transitionButton = getTransitionButtonState({
                      sceneCount: project?.scenes?.length ?? 0,
                      hostSupports: hostSupportsTransitions(window.electronAPI),
                    });
                    const canCreateTransition = transitionButton.enabled;
                    return (
                      <button
                        type="button"
                        onClick={() => setIsTransitionModalOpen(true)}
                        disabled={!canCreateTransition}
                        data-testid="create-transition-btn"
                        data-unsupported={transitionButton.unsupported ? 'true' : undefined}
                        title={transitionButton.title}
                        className={`ml-auto px-2 py-1 text-xs font-medium rounded-sm border transition-colors ${
                          canCreateTransition
                            ? 'bg-sas-panel border-sas-border text-sas-text hover:border-sas-accent'
                            : 'opacity-50 cursor-not-allowed bg-sas-panel border-sas-border text-sas-muted'
                        }`}
                      >
                        + Transition
                      </button>
                    );
                  })()}
                </div>
                {/* Meter (time signature, Migration 078) */}
                <SceneMeterSelect
                  value={getActiveScene()?.timeSignature ?? '4/4'}
                  locked={meterLocked}
                  onChange={(newMeter: string) => { void handleTimeSignatureChange(newMeter); }}
                />
                </>
              );
            })()}

            {/* Until the song is here there is only a stand-in, whose key and tempo are made up. */}
            {(project.scenes?.length ?? 0) > 0 && (
            <ChordProgressionBar
              bars={(getActiveScene()?.bars ?? 4) as 2 | 4 | 8 | 16}
              hideBarsReadout
              timeSignature={getActiveScene()?.timeSignature ?? '4/4'}
              progression={{
                ...(getActiveScene()?.chordProgression || project.currentLoop?.chordProgression),
                // Compute locked based on whether the active scene has tracks
                // (not from stored value, which may be stale)
                locked: getActiveSceneTrackCount() > 0
              }}
              onRefreshKey={handleKeyRefresh}
              onRefreshChords={handleChordRefresh}
              tempo={project.tempo}
              tempoOwner={JSON.stringify([project.id, tempoBinding?.bindingRevision])}
              canEditTempo={getActiveSceneAudioTracks().length === 0 && !tempoHeldByScenes(project.scenes)}
              tempoHeldBy={tempoHeldByScenes(project.scenes) ?? undefined}
              onTempoChange={async bpm => { await handleTempoChange(bpm); }}
              genre={getActiveScene()?.genre}
              extractedBpm={getActiveScene()?.extractedBpm}
              isGenerating={getActiveSceneTracks().some(t => t.ui.generating)}
              onChordChange={handleChordChange}
              livePlaybackBarIndex={livePlaybackBarIndex}
            />
            )}
            {isBrowserMode && synthSceneContext?.hasContract && (
              <div className="sm:hidden grid grid-cols-2 gap-2 pt-2">
                <button
                  type="button"
                  data-testid="mobile-chords-goto-drums"
                  onClick={() => selectMobileStage('drums')}
                  className="h-11 rounded-xl border border-sas-brass/40 bg-sas-brass/10 text-sas-brass text-xs font-semibold active:bg-sas-brass/20 transition-colors"
                >
                  Drums {mobilePanelCounts.drums > 0 ? `(${mobilePanelCounts.drums})` : '→'}
                </button>
                <button
                  type="button"
                  data-testid="mobile-chords-goto-synths"
                  onClick={() => selectMobileStage('synths')}
                  className="h-11 rounded-xl border border-sas-border bg-sas-panel-alt text-sas-text text-xs font-semibold active:bg-sas-border transition-colors"
                >
                  Synths {mobilePanelCounts.synths > 0 ? `(${mobilePanelCounts.synths})` : '→'}
                </button>
              </div>
            )}
          </div>
          )}
        </AccordionSection>

        {/* Built-in plugin sections — one PluginAccordionSection per enabled
            built-in, rendered in user-configurable order (Settings → Plugins
            ▲/▼, persisted via plugin_panel_order; defaults mirror
            src/plugins/index.ts). Panel identity (plugin, host, testId,
            subtitle) lives in the builtinPanelById table above. */}
        {builtinOrder.map((panelId: string) => {
          if (isBrowserMode && panelId === '@signalsandsorcery/instrument-generator') return null;
          const panel = builtinPanelById.get(panelId);
          if (!panel || !builtinEnabled[panelId]) return null;
          return (
            <PluginAccordionSection
              key={panelId}
              plugin={panel.plugin}
              host={panel.host}
              isExpanded={isExpanded(panelId)}
              onToggle={(id: string) => toggleSection(id as AccordionSectionId)}
              onExpand={openSection}
              activeSceneId={effectiveSceneId}
              isAuthenticated={effectiveIsAuthenticated}
              // Each panel asks for what it uses: only a panel that loads the synth waits for it (system-readiness.ts).
              isConnected={PANEL_NEEDS[panelId] ? blockedFor(PANEL_NEEDS[panelId]) === null : isAllSystemsConnected}
              deckId={deckId === 'left' ? 'left' : undefined}
              testId={panel.testId}
              sceneContext={synthSceneContext}
              onSelectScene={() => toggleSection('scenes' as AccordionSectionId)}
              onOpenContract={openContractWithFocus}
              backgroundStyle={getBackgroundStyle(panelId)}
              subtitle={panel.subtitle(effectiveSceneId, synthSceneContext)}
              supportedTimeSignatures={panel.supportedTimeSignatures}
              recordingRefused={panel.recordingRefused}
              footer={panel.footer}
            />
          );
        })}

        {/* Missing plugin placeholders — for plugins referenced by this
            project's tracks but not registered on this machine. Keeps the
            plugin's slot visible so users know what's needed. */}
        {visibleMissingPlugins.map((mp: MissingPluginEntry) => (
          <MissingPluginAccordionSection
            key={`missing:${mp.pluginId}`}
            pluginId={mp.pluginId}
            affectedTrackCount={mp.trackIds.length + mp.audioTrackIds.length}
            requiresRuntime={mp.requiresRuntime}
            isExpanded={expandedMissingPlugins.has(mp.pluginId)}
            onToggle={(id: string): void => {
              const pid = id.startsWith('missing:') ? id.slice('missing:'.length) : id;
              setExpandedMissingPlugins((prev) => {
                const next = new Set(prev);
                if (next.has(pid)) next.delete(pid);
                else next.add(pid);
                return next;
              });
            }}
            onDismiss={(): void => {
              dismissedMissingPlugins.current.add(mp.pluginId);
              // Force a re-render by touching the source list (no-op map).
              setMissingPlugins((prev) => [...prev]);
            }}
          />
        ))}

        {/* #585: tracks no panel shows (no owner, or a panel that is not installed or is disabled). They still play, so
            this is where they are muted, soloed, levelled and deleted. Renders nothing when there are none. */}
        <UnownedTracksSection
          activeSceneId={effectiveSceneId ?? null}
          projectKey={project?.id ?? null}
          isExpanded={unownedExpanded}
          onToggle={(): void => setUnownedExpanded((v: boolean) => !v)}
        />

        {/* External Plugins — from the plugins folder (main/services/plugin-loader.ts) */}
        {externalPlugins.map((ep) => (
          <PluginAccordionSection
            key={ep.info.id}
            plugin={{
              id: ep.info.id,
              displayName: ep.info.displayName,
              version: ep.info.version,
              description: ep.info.description,
              generatorType: ep.info.generatorType as 'midi' | 'audio' | 'sample' | 'hybrid',
              activate: async () => {},
              deactivate: async () => {},
              getUIComponent: () => () => null,
              getSettingsSchema: () => null,
            }}
            host={ep.host}
            isExpanded={isExpanded(ep.info.id)}
            onToggle={(id: string) => toggleSection(id as AccordionSectionId)}
            onExpand={openSection}
            activeSceneId={effectiveSceneId}
            isAuthenticated={effectiveIsAuthenticated}
            isConnected={isAllSystemsConnected}
            deckId={deckId === 'left' ? 'left' : undefined}
            rendererUrl={ep.info.rendererUrl}
            onSelectScene={() => toggleSection('scenes' as AccordionSectionId)}
            onOpenContract={openContractWithFocus}
            sceneContext={synthSceneContext}
            backgroundStyle={getBackgroundStyle(ep.info.id)}
            supportedTimeSignatures={ep.info.supportedTimeSignatures}
          />
        ))}
          </div>{/* /accordion-panel-rail */}
        </div>{/* /non-Scenes wrapper (solo-mode overlay anchor) */}
      </div>{/* /accordion-container */}

      <div
        data-testid="workstation-floating-footer"
        className={`${!visible ? 'hidden sm:block ' : ''}fixed bottom-0 inset-x-0 z-30 bg-sas-panel/95 backdrop-blur-sm shadow-[0_-4px_16px_rgba(0,0,0,0.45)] pb-[env(safe-area-inset-bottom)] sm:static sm:z-auto sm:bg-transparent sm:backdrop-blur-none sm:shadow-none sm:pb-0 flex-shrink-0`}
      >
      {/* Scene Tab - shows selected scene + audio-priority live Glyph dock above transport bar */}
      {deckId && (
        <SceneTab
          variant={deckId === 'left' ? 'source' : 'target'}
          sourceSceneName={deckId === 'left' ? selectedSceneName : undefined}
          testIdPrefix={`${deckId}-deck-scene-tab`}
          onSelectScene={deckId === 'left' ? (): void => {
            if (isMobileStageMode) {
              selectMobileStage('scenes');
            } else {
              openSection('scenes');
            }
          } : undefined}
          hasContract={synthSceneContext?.hasContract ?? false}
          onGenerateContract={deckId === 'left' ? openContractWithFocus : undefined}
          contractSummary={synthSceneContext?.hasContract && synthSceneContext.key
            ? `${synthSceneContext.key.tonic} ${synthSceneContext.key.mode} · ${synthSceneContext.bpm} BPM`
            : undefined}
          contractPrompt={synthSceneContext?.contractPrompt ?? undefined}
          queuedBadgeText={
            deckId === 'left' && isPlaying && queueOnThisDeck && sceneQueue?.queuedSceneId && sceneQueue.queuedSceneId === effectiveSceneId
              ? (() => {
                  const playingScene = project?.scenes?.find((s) => s.id === sceneQueue.playingSceneId);
                  const playingName = playingScene ? (playingScene.displayName || `Scene ${playingScene.position + 1}`) : null;
                  return playingName ? `Queued · Playing ${playingName}` : 'Queued next loop';
                })()
              : null
          }
          sceneGlyph={deckId === 'left' && effectiveSceneId ? (sceneGlyphsById[effectiveSceneId] ?? null) : null}
          isPlaying={deckId ? (deckState?.isPlaying ?? false) : isPlaying}
          playbackProgress={playbackProgress}
          livePlaybackBarIndex={livePlaybackBarIndex}
          levelSource={masterMonitor.levelSource}
          audioPriorityBlocked={
            freezeOperation.busy ||
            freezingAll ||
            freezingSceneId !== null ||
            exportingSceneId !== null ||
            renderLockState.blocksPlayback ||
            isGeneratingContractForCurrentScene ||
            isBulkGeneratingForCurrentScene ||
            Boolean(deckState?.isPlayLoading) ||
            Boolean(project.currentLoop?.tracks?.some((t) => t.ui?.generating)) ||
            audioTracks.some((a) => a.ui?.generating)
          }
        />
      )}

      {/* Master monitor FX drawer — welded to the TOP of the transport bar so
          it opens upward out of the footer (the track drawer welds to the
          bottom of its row; this is the same idiom mirrored). */}
      {showMasterStrip && masterFxDrawerOpen && (
        <MasterFxDrawer
          fx={masterMonitor.fx}
          availableFx={masterMonitor.availableFx}
          fxLoading={masterMonitor.fxLoading}
          lastError={masterMonitor.lastError}
          onRefreshFx={masterMonitor.refreshAvailableFx}
          onAddFx={masterMonitor.addFx}
          onRemoveFx={masterMonitor.removeFx}
          onMoveFx={masterMonitor.moveFx}
          onSetFxEnabled={masterMonitor.setFxEnabled}
          onShowFxEditor={masterMonitor.showFxEditor}
        />
      )}

      {/* Transport Bar - Play/Stop dead-centered across mobile & desktop via symmetric 3-column grid */}
      <div className="relative grid grid-cols-[1fr_auto_1fr] items-center h-12 px-3 sm:px-4 border-t border-sas-border flex-shrink-0">
        <div className="justify-self-start flex items-center min-w-0">
          {isBrowserMode && onOpenTransitions && (
            <button
              type="button"
              data-testid="mobile-footer-transitions-btn"
              onClick={onOpenTransitions}
              aria-label="Transitions & Publish"
              title="Transitions & Publish"
              className="sm:hidden min-h-[36px] min-w-[36px] px-2 min-[360px]:px-2.5 py-1 rounded-md border border-sas-border bg-sas-panel-alt/80 hover:border-sas-accent text-sas-accent text-[11px] font-mono inline-flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap"
            >
              <svg className="w-3.5 h-3.5 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7h12m0 0l-4-4m4 4l-4 4m0 6H4m0 0l4 4m-4-4l4-4" />
              </svg>
              <span className="hidden min-[360px]:inline">Transitions</span>
            </button>
          )}
        </div>
        {/* Center: Play button */}
        <div className="relative justify-self-center">
          {(() => {
            // Use deck state if available, otherwise fall back to local state
            const isDeckPlaying = deckId ? (deckState?.isPlaying ?? false) : isPlaying;
            const isDeckLoading = deckId ? (deckState?.isPlayLoading ?? false) : false;
            // S-255: Play is blocked while a freeze runs (Stop never is).
            const freezeBlocksPlay = freezeOperation.busy && !isDeckPlaying;
            // Visual disabled state when no scene is selected
            const noSceneSelected = !effectiveSceneId;
            const isVisuallyDisabled = noSceneSelected;
            const disabledReason = noSceneSelected
              ? 'Select a scene first'
              : 'Disabled in solo mode';
            return (
              <>
              <button
                data-testid="deck-play-button"
                onClick={handlePlayPause}
                disabled={isDeckLoading || renderLockState.blocksPlayback || freezeBlocksPlay}
                className={`w-10 h-10 sm:w-8 sm:h-8 rounded-full flex items-center justify-center transition-colors ${
                  isDeckLoading || renderLockState.blocksPlayback || freezeBlocksPlay
                    ? 'bg-sas-accent/60 text-sas-bg cursor-wait'
                    : isVisuallyDisabled
                      ? 'bg-sas-muted/30 text-sas-muted cursor-not-allowed'
                      : isDeckPlaying
                        ? 'bg-sas-danger text-sas-bg hover:bg-sas-danger/80'
                        : 'bg-sas-accent text-sas-bg hover:bg-sas-accent-hover'
                }`}
                title={
                  isDeckLoading ? 'Loading tracks...' :
                  freezeBlocksPlay ? `${describeFreezeOperation(freezeOperation)} Play works again when the freeze ends.` :
                  renderLockState.blocksPlayback ? 'Render in progress…' :
                  isVisuallyDisabled ? disabledReason :
                  isDeckPlaying ? 'Stop' : 'Play'
                }
                aria-label={
                  isDeckLoading ? 'Loading tracks' :
                  freezeBlocksPlay ? `${describeFreezeOperation(freezeOperation)} Play disabled` :
                  renderLockState.blocksPlayback ? 'Render in progress' :
                  isVisuallyDisabled ? disabledReason :
                  isDeckPlaying ? 'Stop playback' : 'Play'
                }
              >
                {isDeckLoading ? (
                  <svg className="w-4 h-4 animate-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                    <circle cx="12" cy="12" r="10" strokeOpacity="0.3" />
                    <path d="M12 2a10 10 0 0 1 10 10" strokeLinecap="round" />
                  </svg>
                ) : isDeckPlaying ? (
                  <StopIcon className="w-4 h-4" />
                ) : (
                  <PlayIcon className="w-4 h-4" />
                )}
              </button>
              {freezeBlocksPlay && (
                <span
                  data-testid="deck-play-freeze-state"
                  className="absolute left-full ml-2 top-1/2 -translate-y-1/2 whitespace-nowrap text-[11px] text-sas-muted"
                >
                  {describeFreezeOperation(freezeOperation)}
                </span>
              )}
              </>
            );
          })()}
        </div>

        {/* Right: master monitor meter + FX drawer toggle */}
        <div className="justify-self-end flex items-center min-w-0">
          {showMasterStrip && (
            <MasterStrip
              levelSource={masterMonitor.levelSource}
              fxCount={masterMonitor.fx.length}
              drawerOpen={masterFxDrawerOpen}
              onToggleDrawer={handleToggleMasterFxDrawer}
            />
          )}
        </div>
      </div>
      </div>

    </div>
  );
};

// Icon components (temporary - should be moved to Icons.tsx)
const PlusIcon: React.FC<{ className?: string }> = ({ className }) => (
  <svg className={className} fill="none" stroke="currentColor" viewBox="0 0 24 24">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
  </svg>
);


const PlayIcon: React.FC<{ className?: string }> = ({ className }) => (
  <svg className={className} fill="currentColor" viewBox="0 0 24 24">
    <path d="M8 5v14l11-7z" />
  </svg>
);

const StopIcon: React.FC<{ className?: string }> = ({ className }) => (
  <svg className={className} fill="currentColor" viewBox="0 0 24 24">
    <rect x="6" y="6" width="12" height="12" />
  </svg>
);

const SpeakerWaveIcon: React.FC<{ className?: string }> = ({ className }) => (
  <svg className={className} fill="none" stroke="currentColor" strokeWidth="1.5" viewBox="0 0 24 24">
    <path strokeLinecap="round" strokeLinejoin="round" d="M19.114 5.636a9 9 0 010 12.728M16.463 8.288a5.25 5.25 0 010 7.424M6.75 8.25l4.72-4.72a.75.75 0 011.28.53v15.88a.75.75 0 01-1.28.53l-4.72-4.72H4.51c-.88 0-1.704-.507-1.938-1.354A9.01 9.01 0 012.25 12c0-.83.112-1.633.322-2.396C2.806 8.756 3.63 8.25 4.51 8.25H6.75z" />
  </svg>
);

/**
 * Bulk Add button for accordion header
 */
interface BulkAddButtonProps {
  onClick: () => void;
  isDisabled: boolean;
  disabledReason?: string;
}

const BulkAddButton: React.FC<BulkAddButtonProps> = ({ onClick, isDisabled, disabledReason }) => (
  <button
    data-testid="bulk-add-button"
    onClick={() => {
      if (isDisabled && disabledReason) {
        window.toast?.warning('Cannot Compose', disabledReason);
      } else if (!isDisabled) {
        onClick();
      }
    }}
    className={`px-2 py-0.5 text-[10px] uppercase tracking-wide rounded-sm border transition-colors ${
      isDisabled
        ? 'text-sas-muted/50 border-sas-border/50 cursor-not-allowed'
        : 'text-sas-muted hover:text-sas-accent border-sas-border hover:border-sas-accent'
    }`}
    title={disabledReason || 'Generate a full arrangement from your chords'}
  >
    Compose
  </button>
);

