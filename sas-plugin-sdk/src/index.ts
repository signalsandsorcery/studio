/**
 * @sas/plugin-sdk — Public API
 *
 * Everything an external plugin author needs to build a generator plugin
 * for Signals & Sorcery.
 */

// ============================================================================
// Types — Core plugin contract
// ============================================================================

export type {
  GeneratorType,
  InstrumentDescriptor,
  PanelBusState,
  PanelBusFxEntry,
  PanelBusLevels,
  PanelBusMotionState,
  PanelBusMotionUpdate,
  PanelBusSidechainState,
  // Animate — cross-track animation surface (since SDK 2.64.0)
  AnimationType,
  AnimationListenDerive,
  AnimationParams,
  AnimationListen,
  AnimationSpec,
  AnimateTrackRef,
  AnimationInfo,
  AnimateState,
  TrackExternalFxEntry,
  TrackFreezeState,
  // Vocal rendering (@since 3.4.0)
  VocalSyllableSpec,
  RenderVocalLineRequest,
  RenderVocalLineResult,
  PluginSystemVoice,
  VocalModelVoiceInfo,
  VocalModelStatusInfo,
  FreezeDep,
  GeneratorPlugin,
  PluginUIProps,
  PluginHost,
  ExportedPluginData,
  CreateTrackOptions,
  PluginTrackHandle,
  PluginTrackInfo,
  ImportCandidateTrack,
  ImportCandidateScene,
  SceneFamilyTrack,
  TrackSoundSnapshot,
  ListImportableTracksOptions,
  PluginSynthInfo,
  PluginTrackRuntimeState,
  TrackSoundNotice,
  TrackStateChangeListener,
  ManagedFxIntent,
  MidiClipData,
  PluginMidiNote,
  MidiWriteResult,
  ReadMidiClip,
  ReadMidiResult,
  ExportMidiBundleOptions,
  ExportMidiBundleResult,
  PostProcessOptions,
  MusicalContext,
  PluginChordTiming,
  PluginGenerationContext,
  PluginConcurrentTrackInfo,
  PluginChordSegment,
  TransportEvent,
  DeckBoundaryEvent,
  PluginTransportState,
  PluginTrackLevel,
  PluginSceneInfo,
  PluginSceneContext,
  BulkAddPlaceholderTrack,
  TransportEventListener,
  DeckBoundaryListener,
  SceneChangeListener,
  UnsubscribeFn,
  // Agent auto-reveal (SDK 3.20.0): host → panel "show this track" requests.
  PluginRevealRequest,
  PluginRevealDrawerTab,
  GenerationOptions,
  LLMGenerationRequest,
  LLMGenerationResult,
  // Tool-use LLM types — agentic plugins (chat panel, etc.) use these via
  // `host.generateWithLLMTools` to drive a Claude-Code-style loop. SDK 2.4.0+.
  LLMPart,
  LLMContent,
  LLMFunctionDeclaration,
  LLMTool,
  LLMGenerationConfig,
  LLMSystemInstruction,
  LLMToolUseRequest,
  LLMUsageMetadata,
  LLMCandidate,
  LLMToolUseResponse,
  PluginPresetData,
  ShufflePresetOptions,
  ShufflePresetResult,
  SurgeXtStatus,
  SoundHistoryEntry,
  PluginSettingsSchema,
  SettingDefinition,
  PluginSettingsStore,
  // AI skill surface — lets plugins declare LLM-callable actions
  // registered as namespaced tools (plugin:<id>:<skill>). Required for
  // plugins that expose a `chat` or similar agent-delegation skill.
  PluginSkill,
  PluginSkillInputSchema,
  PluginAction,
  // Agent skills (SDK 3.20.0): knowledge packs, not actions. Plugins
  // contribute them via GeneratorPlugin.getAgentSkills; hosts list/read them.
  PluginAgentSkill,
  AgentSkillCategory,
  AgentSkillMetadata,
  AgentSkillManifest,
  PluginErrorCode,
  PluginManifest,
  PluginCapabilities,
  PluginFileDialogOptions,
  PluginDownloadOptions,
  PluginWriteFileOptions,
  PluginFileEntry,
  ExternalAppPlatform,
  ExternalAppRequest,
  ExternalAppResult,
  UrlTextRequest,
  UrlTextResult,
  UrlTextFailureReason,
  ArrangementOutline,
  ArrangementOutlineSection,
  SongLyrics,
  SongLyricsSection,
  SongLyricsSectionPatch,
  SongLyricsSpareVerse,
  SongLyricsHint,
  SongLyricsChange,
  SongLyricsWriteFailure,
  SongRole,
  ReadTrackOnsetsOptions,
  TrackOnset,
  TrackOnsets,
  TrackOnsetsBusyReason,
  SceneAudioTrackSummary,
  PluginHttpRequestOptions,
  PluginHttpResponse,
  PluginCredentialState,
  PluginCredentialStatus,
  PluginOAuth2AuthorizeRequest,
  PluginSampleFilter,
  PluginSampleInfo,
  PluginSampleImportResult,
  // Per-file importSamples outcome (since SDK 3.18.0)
  PluginImportedSample,
  PluginSampleTrackInfo,
  PluginAudioUsageInfo,
  PluginAudioTextureRequest,
  PluginAudioTextureResult,
  PluginCuePoints,
  PluginTrimWindow,
  ComposeSceneOptions,
  ComposeSceneResult,
  ComposeProgressListener,
  ComposeProgressEvent,
  PluginPresetInfo,
  SavePluginPresetOptions,
  PluginAppTool,
  PluginAppToolInputSchema,
  PluginAppToolResult,
  PluginStatus,
  PluginRegistration,
  StemType,
  PluginStemSplitResult,
  PluginStemTrackInfo,
  // Audio recording (since SDK 2.1.0)
  AudioInputDevice,
  RecordingTargetInfo,
  PluginMetronomeState,
  RecordingInputReady,
  RecordingChunkFinalizedEvent,
  RecordingEndedEvent,
  // Drum sampler (since SDK 1.2.0)
  DrumKit,
  // Pitched instrument sampler (since SDK 1.3.0)
  InstrumentZone,
  InstrumentSampler,
  ListAudioFilesOptions,
  // Instrument library scan, done by the host (since SDK 3.21.0)
  ScanInstrumentLibraryOptions,
  InstrumentLibraryScan,
  InstrumentLibraryFlatEntry,
  InstrumentLibraryFolderEntry,
  InstrumentManifestFields,
  InstrumentManifestZone,
  // Did the plugin load the state it was given? (since SDK 3.22.0)
  AwaitStateAppliedOptions,
  StateApplyVerdict,
  // Reference pinning + active-scene track enumeration (since SDK 2.42.0)
  PluginGenerationContextOptions,
  SceneTrackSummary,
} from './types/plugin-sdk.types';

export { PluginError, STATE_NOT_APPLIED } from './types/plugin-sdk.types';

// ============================================================================
// Components
// ============================================================================

export { TrackRow, type SDKTrackRowProps } from './components/TrackRow';
export { StopGeneratingButton } from './components/StopGeneratingButton';
export { CREATION_WAITS, creationWaits, holdCreation, useCreationWaits } from './hooks/useOneCreation';
export { useGenerationStops, type GenerationRun, type GenerationStops } from './hooks/useGenerationStops';
export {
  CrossfadeTrackRow,
  type CrossfadeTrackRowProps,
  type CrossfadeLayer,
} from './components/CrossfadeTrackRow';
export {
  EQUAL_POWER_GAIN,
  parseCrossfadePairs,
  asCrossfadeMeta,
  soundIdentity,
  hashString,
  buildCrossfadeVolumeCurves,
  type CrossfadeSlot,
  type CrossfadeMeta,
  type CrossfadePairMeta,
  type VolumeAutomationPoint,
  type CrossfadeVolumeCurves,
} from './crossfade-meta';
export { buildCrossfadeInpaintPrompt, type CrossfadeInpaintInput } from './crossfade-inpaint';
export {
  parseFades,
  asFadeMeta,
  buildFadeVolumeCurve,
  defaultFadeGesture,
  splitFadeEntries,
  TEXTURAL_ROLES,
  type FadeDirection,
  type FadeGesture,
  type FadeMeta,
  type FadeEntry,
  type GroupFadeEntry,
  type GroupFadeEntryOf,
} from './fade-meta';
export { FadeTrackRow, type FadeTrackRowProps, type FadeLayer } from './components/FadeTrackRow';
export {
  GroupFadeTrackRow,
  type GroupFadeTrackRowProps,
  type GroupFadeMemberLayer,
} from './components/GroupFadeTrackRow';
export { FadeModal, type FadeModalProps, type FadeSelection } from './components/FadeModal';
export { ImportTrackModal, type ImportTrackModalProps } from './components/ImportTrackModal';
export {
  ImportTrackBrowser,
  type ImportTrackBrowserProps,
  type ImportTrackBrowserSelection,
} from './components/ImportTrackBrowser';
export { mySoundsPort, SAVED_SOUNDS_CATEGORY, type MySoundsPort } from './components/MySounds';
export {
  CrossfadeModal,
  type CrossfadeModalProps,
  type CrossfadeSelection,
} from './components/CrossfadeModal';
// Transition Designer — the multi-row, persistent successor to CrossfadeModal +
// FadeModal: a per-panel staging board that lays out every A→B pairing at once.
// Reuses the panel's existing create/delete orchestration. Since 2.29.0.
export {
  TransitionDesigner,
  type TransitionDesignerProps,
} from './components/TransitionDesigner';
export {
  TRANSITION_DESIGNER_DRAFT_KEY,
  rowType,
  asTransitionDesignerDraft,
  reconcileSlots,
  buildRowSlots,
  normalizeSlots,
  padSlots,
  padPair,
  slotsEqual,
  rowKey,
  dbIdsFromKeys,
  AUDIO_EFFECTS,
  AUDIO_EFFECT_LABEL,
  asAudioEffect,
  type TransitionDesignerDraft,
  type TransitionRowType,
  type DesignerRowSlots,
  type AudioEffect,
} from './transition-designer-meta';
export { ConfirmDialog, type ConfirmDialogProps } from './components/ConfirmDialog';
export {
  useRegenerateGuard,
  type UseRegenerateGuardOptions,
  type RegenerateGuard,
} from './hooks/useRegenerateGuard';
export {
  GroupCollapseChevron,
  type GroupCollapseChevronProps,
} from './components/GroupCollapseChevron';
export { Modal, type ModalProps } from './components/Modal';
export {
  TrackDrawer,
  type TrackDrawerProps,
  type DrawerTab,
  // Backwards-compatible aliases — the drawer was `InstrumentDrawer` before it
  // grew an FX tab + Import tab and became the unified per-track drawer.
  InstrumentDrawer,
  type TrackDrawerProps as InstrumentDrawerProps,
} from './components/TrackDrawer';
export {
  PianoRollEditor,
  type PianoRollEditorProps,
  PX_PER_BEAT,
  ROW_HEIGHT,
  GUTTER_W,
  DRAG_DEAD_ZONE,
  RESIZE_HANDLE_PX,
  pxToCell,
  cellToPx,
  resizeNoteDuration,
  centerScrollTop,
  effectivePxPerBeat,
  transposeNotes,
  pitchToName,
} from './components/PianoRollEditor';
export { VolumeSlider } from './components/VolumeSlider';
export { PanelMasterStrip, PanelMasterStripPlace, type PanelMasterStripProps } from './components/PanelMasterStrip';
export { usePanelBus, type PanelBusMeterHandle, type UsePanelBusOptions, type UsePanelBusResult } from './hooks/usePanelBus';
export { TrackExternalFxSection, type TrackExternalFxSectionProps } from './components/TrackExternalFxSection';
export {
  TrackAlternativesSection,
  type TrackAlternativesSectionProps,
  type AltTrackOption,
} from './components/TrackAlternativesSection';
export { useTrackExternalFx, type UseTrackExternalFxResult } from './hooks/useTrackExternalFx';
export { TrackFreezeSection, type TrackFreezeSectionProps } from './components/TrackFreezeSection';
export { useTrackFreeze, type UseTrackFreezeResult } from './hooks/useTrackFreeze';
export { PanSlider } from './components/PanSlider';
export { SorceryProgressBar, calculateTimeBasedTarget } from './components/SorceryProgressBar';
export { DownloadPackButton, type DownloadPackButtonProps, type DownloadPackButtonVariant } from './components/DownloadPackButton';
export {
  SamplePackCTACard,
  type SamplePackCTACardProps,
  type SamplePackCTACardStatus,
  type SamplePackCardInfo,
} from './components/SamplePackCTACard';

// Waveform / audio-clip UI toolkit — shared by audio-oriented plugins (stems,
// recorder). Promoted from the app's src/plugins/shared (W9 — so extracted
// plugins reach it through the SDK, not a relative app path). Since 2.10.0.
export { WaveformView, type WaveformViewProps } from './components/WaveformView';
export { LevelMeter, type LevelMeterProps } from './components/LevelMeter';
export { TrackMeterStrip, type TrackMeterStripProps } from './components/TrackMeterStrip';
export { ScrollingWaveform, type ScrollingWaveformProps } from './components/ScrollingWaveform';
export { OffsetScrubber, type OffsetScrubberProps } from './components/OffsetScrubber';
export { computePeaks, drawWaveform, type WaveformPeaks } from './components/waveform';
export { analyzeWavPeak, type PeakAnalysis } from './components/wavPeakAnalyzer';
export { synthesizeCuePoints, type SynthesizeCuePointsOptions } from './components/synthesizeCuePoints';

// ============================================================================
// Panel core — the shared generator-panel engine (hook + shell + adapter).
// Panels supply a GeneratorPanelAdapter; the core owns the duplicated ~85%
// (load/reconcile, events, prompts, mixer/FX, drawer, piano roll, transition
// machinery, render skeleton). Since 2.35.0.
// ============================================================================

export * from './panel-core';

// ============================================================================
// Ensemble core — multi-voice (counterpoint/ensemble) generation primitives:
// voice specs, hard per-voice enforcement, soft cross-voice analysis, style
// packs, the submit_ensemble function-calling contract, joint prompt.
// Since 2.42.0.
// ============================================================================

export * from './ensemble-core';

// ============================================================================
// Hooks
// ============================================================================

export { useSceneState } from './hooks/useSceneState';
export { useAnySolo } from './hooks/useAnySolo';
export {
  useMetronome,
  METRONOME_UNSUPPORTED_REASON,
  normalizeMetronomeState,
  createMetronomeController,
  type MetronomeSnapshot,
  type MetronomeController,
  type UseMetronomeResult,
} from './hooks/useMetronome';
export {
  useSoundHistory,
  type UseSoundHistoryResult,
  type UseSoundHistoryOptions,
  type TrackSoundHistory,
} from './hooks/useSoundHistory';
export {
  useTrackReorder,
  moveItem,
  type UseTrackReorderOptions,
  type UseTrackReorderResult,
  type TrackRowDragProps,
} from './hooks/useTrackReorder';
export {
  useTrackLevels,
  useTrackLevel,
  useTrackMeter,
  useTransportPlaying,
  type TrackLevelsHandle,
  type TrackMeterView,
} from './hooks/useTrackLevels';

// ============================================================================
// Constants
// ============================================================================

// VALID_INSTRUMENT_ROLES (SDK 1.x) removed in 2.0.0 — external plugins now
// call `host.getValidRoles()` on PluginHost at runtime. The canonical list
// lives in the assistant (src/music-engine/constants/instrument-classification.ts)
// and is exposed via that accessor.
export { PLUGIN_SDK_VERSION } from './constants/sdk-version';
// Model ROLE aliases — plugins never name a Gemini version (SDK 3.17.0).
export { LLM_MODEL } from './constants/llm-models';
export type { LLMModelRole } from './constants/llm-models';

// ============================================================================
// Utils
// ============================================================================

export { sliderToDb, dbToSlider, SLIDER_UNITY, DB_MAX, DB_MIN } from './utils/volume-conversion';
export { formatConcurrentTracks } from './utils/format-concurrent-tracks';
// Text from a link + song order (SDK 3.23.0). The url-text helpers are also
// the React-free subpath `@signalsandsorcery/plugin-sdk/url-text` for the host.
export {
  URL_TEXT_LIMITS,
  URL_TEXT_FAILURE_REASONS,
  clampUrlTextChars,
  hasUrlText,
  googleDocsExportUrl,
  isUrlTextContentType,
  htmlToReadableText,
  describeUrlTextFailure,
} from './utils/url-text';
export { hasArrangementOutline, sectionsOfScene, formatSongOrder } from './utils/arrangement-outline';

// Song lyrics (SDK 3.24.0). The pure helpers are also the React-free subpath
// `@signalsandsorcery/plugin-sdk/song-lyrics` for the host; the test host is root-only.
export {
  SONG_LYRICS_VERSION,
  SONG_ROLE_SUGGESTIONS,
  SONG_LYRICS_LIMITS,
  SONG_LYRICS_WRITE_FAILURES,
  SONG_LYRICS_PATCH_KEYS,
  hasSongLyrics,
  emptySongLyrics,
  emptySongLyricsSection,
  resolveSectionLines,
  songLyricsInOrder,
  songLinesSignature,
  isSectionTakeStale,
  applySongLyricsPatch,
  applySongDescription,
} from './utils/song-lyrics';
export type { SongLyricsInOrder, SongLyricsWriteContext, SongLyricsWriteResult } from './utils/song-lyrics';
export { createSongLyricsTestHost } from './utils/song-lyrics-test-host';
export type { SongLyricsTestHost, SongLyricsTestHostOptions } from './utils/song-lyrics-test-host';

// Track onsets (SDK 3.24.0). Also the React-free subpath
// `@signalsandsorcery/plugin-sdk/track-onsets` for the host.
export {
  TRACK_ONSETS_LIMITS,
  TRACK_ONSETS_BUSY_REASONS,
  hasTrackOnsets,
  hasSceneAudioTracks,
  resolveTrackOnsetsMaxCount,
  finishTrackOnsets,
} from './utils/track-onsets';
export type { RawTrackOnsets } from './utils/track-onsets';
export {
  formatMusicalContext,
  type FormatMusicalContextOptions,
} from './utils/format-musical-context';

// Agent-skill limits, validation and {{action:x}} token rewriting — shared by
// plugin authors (assert validatePluginAgentSkills(...) is empty in a test)
// and the host's agent-skill registry. Since 3.20.0.
export {
  AGENT_SKILL_LIMITS,
  isValidAgentSkillName,
  extractAgentSkillActionTokens,
  resolveAgentSkillActionTokens,
  validatePluginAgentSkill,
  validatePluginAgentSkills,
  type ValidatePluginAgentSkillOptions,
} from './utils/agent-skills';

// Semantic sample matching — pick the closest sample to a text intent by
// scoring against each sample's StableAudio prompt, with variety-preserving
// top-k weighted selection. Shared by the drum + instrument resolvers. Since 2.11.0.
export {
  tokenizePrompt,
  scorePromptMatch,
  pickTopKWeighted,
  type ScoredCandidate,
  type PickTopKOptions,
} from './utils/semantic-match';

// Time-signature primitives — meter parsing, the curated allowlist, every
// meter-dependent bars↔beats↔seconds conversion, and the manifest meter
// matcher the host uses to gate panels. Byte-identical twin of the app's
// `src/shared/utils/time-signature.ts` (pinned by the app's sdk-parity
// test). Since 2.50.0.
export {
  ALLOWED_TIME_SIGNATURES,
  DEFAULT_TIME_SIGNATURE,
  TIME_SIGNATURE_MAX_NUMERATOR,
  TIME_SIGNATURE_DENOMINATORS,
  parseTimeSignature,
  tryParseTimeSignature,
  isAllowedTimeSignature,
  formatMeter,
  barsToQn,
  barsToSeconds,
  denseGridLength,
  meterFamily,
  beatGrouping,
  strongSlots,
  finalCadenceSlotCount,
  manifestSupportsMeter,
  type TimeSignatureId,
  type ParsedTimeSignature,
  type MeterFamily,
} from './utils/time-signature';

// Conditional & probabilistic performance primitives. Since 3.25.0.
export {
  shouldTriggerNote,
  evaluateNotesForPass,
  type NoteTriggerMode,
  type PerformanceCycleCondition,
  type PassEvaluationContext,
} from './utils/performance-conditions';

// Vertical intensity layering helpers. Since 3.25.0.
export {
  INTENSITY_BANDS,
  intensityBandGain,
  type IntensityBand,
  type IntensityBandName,
} from './utils/intensity-band';

// Non-rectangular clip boundary helpers. Since 3.25.0.
export {
  splitClipBoundaries,
  clampNotesWithBoundary,
  type ClipBoundaryRole,
  type ClipBoundaryWindow,
  type PartitionedClipNotes,
} from './utils/clip-boundaries';

// Pure per-bar chord/scale harmonic validation helpers. Since 3.25.0.
export {
  parseChordPitchClasses,
  parseKeyScalePitchClasses,
  validateNotesAgainstHarmony,
  snapOutOfScaleNotes,
  type HarmonicValidationOptions,
  type HarmonicNoteViolation,
  type HarmonicValidationReport,
} from './utils/harmonic-validation';
