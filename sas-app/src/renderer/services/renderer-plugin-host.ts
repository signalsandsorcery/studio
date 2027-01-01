/**
 * RendererPluginHost
 *
 * Implements the PluginHost interface in the renderer process by proxying
 * all calls through IPC to the main-process PluginHostImpl.
 *
 * This allows plugin UI components to call host.setTrackMute(), host.createTrack(), etc.
 * without having direct access to the engine or any Electron main-process APIs.
 */

import { isBrowserShimActive } from './browserModeAuth';
import { asReadMidiResult } from './read-midi-result';
import { editStep, hostSliderStep } from './slider-press';
import { UNSUPPORTED_ON_WEB } from './unsupportedOnWeb';
import type { LoopEffect } from '../../shared/audio/loop-effects';
import type {
  PluginHost,
  CreateTrackOptions,
  PluginTrackHandle,
  PluginTrackInfo,
  PluginSynthInfo,
  MidiClipData,
  MidiWriteResult,
  ReadMidiResult,
  PluginMidiNote,
  PostProcessOptions,
  PluginGenerationContext,
  PluginGenerationContextOptions,
  MusicalContext,
  PluginSceneInfo,
  ImportCandidateScene,
  ListImportableTracksOptions,
  TrackSoundSnapshot,
  SceneFamilyTrack,
  SceneTrackSummary,
  SceneAudioTrackSummary,
  PluginTransportState,
  PluginTrackLevel,
  TransportEventListener,
  DeckBoundaryListener,
  SceneChangeListener,
  TrackStateChangeListener,
  ManagedFxIntent,
  ShufflePresetOptions,
  ShufflePresetResult,
  SurgeXtStatus,
  UnsubscribeFn,
  PluginRevealRequest,
  InstrumentLibraryScan,
  ScanInstrumentLibraryOptions,
  GenerationOptions,
  LLMGenerationRequest,
  LLMGenerationResult,
  LLMToolUseRequest,
  LLMToolUseResponse,
  PluginPresetData,
  PluginSettingsStore,
  PluginFileDialogOptions,
  PluginDownloadOptions,
  PluginFileEntry,
  PluginWriteFileOptions,
  ExternalAppRequest,
  ExternalAppResult,
  UrlTextRequest,
  UrlTextResult,
  ArrangementOutline,
  SongLyrics,
  SongLyricsChange,
  SongLyricsSectionPatch,
  ReadTrackOnsetsOptions,
  TrackOnsets,
  PluginHttpRequestOptions,
  PluginHttpResponse,
  PluginCredentialStatus,
  PluginOAuth2AuthorizeRequest,
  PluginSampleFilter,
  PluginSampleInfo,
  PluginSampleImportResult,
  PluginSampleTrackInfo,
  PluginAudioFileInfo,
  PluginAudioTextureRequest,
  PluginAudioTextureResult,
  RenderVocalLineRequest,
  RenderVocalLineResult,
  PluginSystemVoice,
  VocalModelStatusInfo,
  PluginCuePoints,
  PluginTrimWindow,
  PluginPresetInfo,
  SavePluginPresetOptions,
  ComposeSceneOptions,
  ComposeSceneResult,
  ComposeProgressListener,
  ComposeProgressEvent,
  InstrumentDescriptor,
  PluginStemSplitResult,
  ExportMidiBundleOptions,
  ExportMidiBundleResult,
  ExportTrackAudioResult,
  ProcessAudioResult,
  AudioProcessingOp,
  PluginAppTool,
  PluginAppToolResult,
  AudioInputDevice,
  PluginMetronomeState,
  RecordingInputReady,
  RecordingTargetInfo,
  RecordingChunkFinalizedEvent,
  RecordingEndedEvent,
  DrumKit,
  InstrumentSampler,
  ListAudioFilesOptions,
  SamplePackPublicInfo,
  PanelBusMotionState,
  PanelBusMotionUpdate,
  AnimateState,
  AnimationSpec,
  PanelBusDuckLength,
  PanelBusSidechainState,
  PanelBusState,
  PanelBusFxEntry,
  PanelBusLevels,
  PanelBusLevelsUpdate,
  TrackExternalFxEntry,
  TrackFxCopyResult,
  TrackFreezeState,
  HostCapabilities,
  PluginHostMethodName,
} from '../../shared/types/plugin-sdk.types';
import { PluginError, type PluginErrorCode as SdkPluginErrorCode } from '@signalsandsorcery/plugin-sdk';
import { LLM_PROMPT_ROLES } from '../../music-engine/constants/instrument-classification';
import { decodePluginErrorFromIpc } from '../../shared/plugin-error-ipc';
import { OPEN_SAMPLE_IMPORT_WIZARD_EVENT } from '../../shared/constants/user-sample-import';
import { subscribeReveal } from './reveal-bus';
import { isSongLyricsChange, isSongLyricsDoc } from '../../shared/song-lyrics/guards';
import { coalesced, composeMetersPaused } from './compose-activity';
import { noteEdit } from '../utils/note-edit';
import { confirmFreezeOverRecordedClips } from '../utils/store-recording-ui';

/**
 * IPC-backed settings store that proxies to PluginHostImpl.settings on main.
 */
class RendererSettingsStore implements PluginSettingsStore {
  private cache: Record<string, unknown> = {};
  private listeners = new Set<(key: string, value: unknown) => void>();
  private readonly pluginId: string;

  constructor(pluginId: string) {
    this.pluginId = pluginId;
  }

  get<T>(key: string, defaultValue: T): T {
    if (key in this.cache) {
      return this.cache[key] as T;
    }
    // Synchronous read from cache only — async load fills it on startup
    return defaultValue;
  }

  set(key: string, value: unknown): void {
    this.cache[key] = value;
    // Fire-and-forget IPC to persist
    window.electronAPI.pluginHost.invoke(this.pluginId, 'settings.set', [key, value]).catch(() => {});
    for (const listener of this.listeners) {
      try {
        listener(key, value);
      } catch {
        // Ignore listener errors
      }
    }
  }

  getAll(): Record<string, unknown> {
    return { ...this.cache };
  }

  onChange(listener: (key: string, value: unknown) => void): UnsubscribeFn {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Load all settings from main process into local cache */
  async _loadFromMain(): Promise<void> {
    try {
      const all = await window.electronAPI.pluginHost.invoke(
        this.pluginId,
        'settings.getAll',
        []
      ) as Record<string, unknown>;
      // S-349: a host PluginError arrives as an envelope, never as settings.
      if (decodePluginErrorFromIpc(all)) return;
      if (all && typeof all === 'object') {
        this.cache = { ...all };
      }
    } catch {
      // Settings unavailable — use defaults
    }
  }
}

/**
 * Renderer-side PluginHost that proxies all method calls through IPC.
 *
 * Usage:
 * ```ts
 * const host = new RendererPluginHost('@signalsandsorcery/stems');
 * await host.init(); // loads settings cache
 * const tracks = await host.getPluginTracks();
 * ```
 */
/** S-222: "is any track soloed?" is project-wide — one answer serves every panel for this long. */
const ANY_SOLO_REUSE_MS = 100;
let anySoloShared: (() => Promise<boolean>) | null = null;

/**
 * S-349 (mgmt, D-145): each platform toast below shows at most once per code in this window, across every panel —
 * a failing panel or a retry loop must not stack them on top of the panel's own message.
 */
const PLATFORM_TOAST_THROTTLE_MS = 30_000;
/** A dragged fader calls many times: one message per drag, and a later press says it again. */
const UNSUPPORTED_TOAST_THROTTLE_MS = 5_000;
const platformToastShownAt = new Map<string, number>();

/** Test seam: forget when each platform toast last showed. */
export function _resetPlatformToastThrottleForTests(): void {
  platformToastShownAt.clear();
}

/** S-522: a capability snapshot as main sends it (anything else is ignored). */
export function asHostCapabilities(v: unknown): HostCapabilities | null {
  if (v === null || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const kind = o.projectKind;
  if (kind !== 'legacy' && kind !== 'core' && kind !== 'none') return null;
  if (!Array.isArray(o.unsupported) || !o.unsupported.every((m): m is string => typeof m === 'string')) return null;
  if (typeof o.revision !== 'number' || !Number.isFinite(o.revision)) return null;
  const reasons = o.reasons !== null && typeof o.reasons === 'object' ? (o.reasons as Record<string, unknown>) : null;
  const r: Record<string, string> = {};
  if (reasons) for (const [k, x] of Object.entries(reasons)) if (typeof x === 'string') r[k] = x;
  return { projectKind: kind, unsupported: o.unsupported, ...(reasons ? { reasons: r } : {}), revision: o.revision };
}

/** S-525 (NIT-8): runs a dropped host's capability unsubscribe; a throw (the window is closing) is ignored. */
export function releaseCapabilitySubscription(unsubscribe: () => void): void {
  try {
    unsubscribe();
  } catch {
    // the bridge is gone with its window: nothing is left to release
  }
}

/** Unsubscribes the capability relay of a host the panel dropped (null where the runtime has no FinalizationRegistry). */
const capsFinalizer: FinalizationRegistry<() => void> | null =
  typeof FinalizationRegistry === 'function' ? new FinalizationRegistry<() => void>(releaseCapabilitySubscription) : null;

export class RendererPluginHost implements PluginHost {
  readonly tellsMutedPart?: boolean;
  readonly oneCreationAtATime?: boolean;
  private readonly pluginId: string;
  private readonly _settings: RendererSettingsStore;
  private _activeSceneId: string | null = null;
  /** The undo step every call through this object belongs to: only on a view from `asOneUndoStep`. */
  private readonly undoStep?: string;

  constructor(pluginId: string) {
    this.pluginId = pluginId;
    this._settings = new RendererSettingsStore(pluginId);
    // Web has no pushed bus meter and installs no sample packs: without these methods a
    // panel shows no such control, and polls the meter instead.
    if (typeof window !== 'undefined' && isBrowserShimActive(window.electronAPI)) {
      for (const missing of ['onPanelBusLevels', 'startSamplePackDownload']) {
        Object.defineProperty(this, missing, { value: undefined });
      }
      this.tellsMutedPart = true;
      this.oneCreationAtATime = true;
    }
  }

  /** Update the cached active scene ID (called by PluginAccordionSection when props change) */
  _setActiveSceneId(sceneId: string | null): void {
    this._activeSceneId = sceneId;
  }

  /** Initialize settings cache from main process. Call once after construction. */
  async init(): Promise<void> {
    await this._settings._loadFromMain();
  }

  get settings(): PluginSettingsStore {
    return this._settings;
  }

  noteEdit(method: string, args: unknown[]): () => void {
    return noteEdit('pluginHost.invoke', [this.pluginId, method, args, this._activeSceneId]);
  }

  inThisScene(): PluginHost {
    return Object.create(this, { _activeSceneId: { value: this._activeSceneId } }) as RendererPluginHost;
  }

  asOneUndoStep(): PluginHost {
    // The same host in all but the step: the scene, the settings and the listeners stay this object's.
    return Object.create(this, { undoStep: { value: editStep(this.pluginId) } }) as RendererPluginHost;
  }

  // Helper: invoke a method on the main-process PluginHostImpl
  private async invoke<T = unknown>(method: string, ...args: unknown[]): Promise<T> {
    let result: unknown;
    try {
      const step = this.undoStep ?? hostSliderStep(this.pluginId, method, args);
      result = await window.electronAPI.pluginHost.invoke(this.pluginId, method, args, this._activeSceneId, ...(step === undefined ? [] : [step]));
    } catch (error: unknown) {
      this.handlePlatformError(error);
      throw error;
    }
    // S-349: a host PluginError arrives as an envelope (Electron passes only an Error's message across invoke).
    // Throw the SDK's PluginError — the class plugins import — so `instanceof`, `code` and `details` all hold.
    const pluginError = decodePluginErrorFromIpc(result);
    if (pluginError) {
      const error = new PluginError(pluginError.code as SdkPluginErrorCode, pluginError.message, pluginError.details);
      this.handlePlatformError(error);
      throw error;
    }
    return result as T;
  }

  /**
   * Intercept SDK errors and show platform-level toast notifications.
   * This ensures the user is informed even if the plugin doesn't handle the error.
   */
  private handlePlatformError(error: unknown): void {
    if (!error || typeof error !== 'object') return;

    const err = error as { code?: string; message?: string; details?: { tellMusician?: unknown; reason?: unknown } };
    const code = err.code;
    const message = err.message || 'An error occurred';

    // A family of calls that refuses in its own file throws, with the reason beside a general code.
    if (code === UNSUPPORTED_ON_WEB || err.details?.reason === UNSUPPORTED_ON_WEB) {
      if (code === UNSUPPORTED_ON_WEB && err.details?.tellMusician !== true) return;
      const now = Date.now();
      if (now - (platformToastShownAt.get(message) ?? -Infinity) < UNSUPPORTED_TOAST_THROTTLE_MS) return;
      platformToastShownAt.set(message, now);
      this.showToast('warning', 'Not in Web Lab', message);
      return;
    }
    if (code !== 'LLM_BUDGET_EXCEEDED' && code !== 'NOT_AUTHENTICATED' && code !== 'LLM_UNAVAILABLE') return;
    const now = Date.now();
    const shownAt = platformToastShownAt.get(code);
    if (shownAt !== undefined && now - shownAt < PLATFORM_TOAST_THROTTLE_MS) return;
    platformToastShownAt.set(code, now);

    switch (code) {
      case 'LLM_BUDGET_EXCEEDED':
        this.showToast('warning', 'Token Limit Reached', message);
        break;
      case 'NOT_AUTHENTICATED':
        this.showToast('error', 'Login Required', 'Please log in to use AI features.');
        break;
      case 'LLM_UNAVAILABLE':
        this.showToast('error', 'AI Unavailable', message);
        break;
      // Other error codes are left for the plugin to handle
    }
  }

  // --- Track Management ---
  async createTrack(options: CreateTrackOptions): Promise<PluginTrackHandle> {
    return this.invoke<PluginTrackHandle>('createTrack', options);
  }
  async deleteTrack(trackId: string): Promise<void> {
    return this.invoke<void>('deleteTrack', trackId);
  }
  async getPluginTracks(): Promise<PluginTrackHandle[]> {
    return this.invoke<PluginTrackHandle[]>('getPluginTracks');
  }
  async adoptSceneTracks(): Promise<PluginTrackHandle[]> {
    return this.invoke<PluginTrackHandle[]>('adoptSceneTracks');
  }
  async getTrackInfo(trackId: string): Promise<PluginTrackInfo> {
    return this.invoke<PluginTrackInfo>('getTrackInfo', trackId);
  }
  async setTrackMute(trackId: string, muted: boolean): Promise<void> {
    return this.invoke<void>('setTrackMute', trackId, muted);
  }
  async setTrackVolume(trackId: string, volume: number): Promise<void> {
    return this.invoke<void>('setTrackVolume', trackId, volume);
  }
  async setTrackVolumeAutomation(trackId: string, points: Array<{ time: number; db: number }>): Promise<void> {
    return this.invoke<void>('setTrackVolumeAutomation', trackId, points);
  }
  async setTrackPan(trackId: string, pan: number): Promise<void> {
    return this.invoke<void>('setTrackPan', trackId, pan);
  }
  async setTrackSolo(trackId: string, solo: boolean): Promise<void> {
    return this.invoke<void>('setTrackSolo', trackId, solo);
  }
  async isAnySoloActive(): Promise<boolean> {
    // S-222: every panel asks after every trackStateChanged — one shared engine read per burst.
    anySoloShared ??= coalesced(() => this.invoke<boolean>('isAnySoloActive'), ANY_SOLO_REUSE_MS);
    return anySoloShared();
  }
  async setTrackName(trackId: string, name: string): Promise<void> {
    return this.invoke<void>('setTrackName', trackId, name);
  }
  async setTrackRole(trackId: string, role: string): Promise<void> {
    return this.invoke<void>('setTrackRole', trackId, role);
  }

  // --- Shuffle / Duplicate ---
  async prewarmPresetDescriptions(descriptions: readonly string[]): Promise<void> {
    return this.invoke<void>('prewarmPresetDescriptions', descriptions);
  }
  async shufflePreset(trackId: string, excludeNames?: readonly string[], options?: ShufflePresetOptions): Promise<ShufflePresetResult> {
    return this.invoke<ShufflePresetResult>('shufflePreset', trackId, excludeNames, options);
  }
  async duplicateTrack(trackId: string): Promise<PluginTrackHandle> {
    return this.invoke<PluginTrackHandle>('duplicateTrack', trackId);
  }
  async reorderTracks(orderedTrackIds: readonly string[]): Promise<void> {
    return this.invoke<void>('reorderTracks', orderedTrackIds);
  }

  // --- Alt-track groups (SDK 2.66.0; unit form 3.10.0) ---
  async groupTrackAlternatives(members: ReadonlyArray<string | readonly string[]>): Promise<void> {
    return this.invoke<void>('groupTrackAlternatives', members);
  }
  async removeTrackAlternative(trackId: string, options?: { unit?: boolean }): Promise<void> {
    return this.invoke<void>('removeTrackAlternative', trackId, options);
  }
  async setAltGroupPinned(groupId: string, pinned: boolean): Promise<void> {
    return this.invoke<void>('setAltGroupPinned', groupId, pinned);
  }
  async getAltGroupPinStates(): Promise<Record<string, boolean>> {
    return this.invoke<Record<string, boolean>>('getAltGroupPinStates');
  }

  getValidRoles(): readonly string[] {
    return LLM_PROMPT_ROLES;
  }

  // --- FX Operations (managed intents only since SDK 3.0.0) ---
  async applyManagedFxPreset(trackId: string, intent: ManagedFxIntent): Promise<void> {
    return this.invoke<void>('applyManagedFxPreset', trackId, intent);
  }

  // --- MIDI Operations ---
  async writeMidiClip(trackId: string, clip: MidiClipData): Promise<MidiWriteResult> {
    return this.invoke<MidiWriteResult>('writeMidiClip', trackId, clip);
  }
  async clearMidi(trackId: string): Promise<void> {
    return this.invoke<void>('clearMidi', trackId);
  }
  async readMidiNotes(trackId: string): Promise<ReadMidiResult> {
    return asReadMidiResult(await this.invoke<unknown>('readMidiNotes', trackId));
  }
  async exportTracksAsMidiBundle(options?: ExportMidiBundleOptions): Promise<ExportMidiBundleResult> {
    return this.invoke<ExportMidiBundleResult>('exportTracksAsMidiBundle', options);
  }
  async postProcessMidi(notes: PluginMidiNote[], options: PostProcessOptions): Promise<PluginMidiNote[]> {
    return this.invoke<PluginMidiNote[]>('postProcessMidi', notes, options);
  }

  // --- Audio Operations ---
  async writeAudioClip(trackId: string, filePath: string, position?: number): Promise<void> {
    return this.invoke<void>('writeAudioClip', trackId, filePath, position);
  }

  // --- Plugin/Synth Operations ---
  async loadSynthPlugin(trackId: string, pluginName: string): Promise<number> {
    return this.invoke<number>('loadSynthPlugin', trackId, pluginName);
  }
  async setPluginState(trackId: string, pluginIndex: number, stateBase64: string): Promise<void> {
    return this.invoke<void>('setPluginState', trackId, pluginIndex, stateBase64);
  }
  async getPluginState(trackId: string, pluginIndex: number): Promise<string> {
    return this.invoke<string>('getPluginState', trackId, pluginIndex);
  }
  async setRawPluginState(trackId: string, pluginIndex: number, stateBase64: string): Promise<void> {
    return this.invoke<void>('setRawPluginState', trackId, pluginIndex, stateBase64);
  }
  /** Bulk by-name synth parameter write (SDK 2.57.0) — morph snapshots. */
  async setSynthParameters(
    trackId: string,
    params: Record<string, number>,
    pluginIndex?: number,
    options?: { relative?: boolean }
  ): Promise<void> {
    return this.invoke<void>('setSynthParameters', trackId, params, pluginIndex ?? 0, options);
  }
  /** Apply a Surge .fxp preset file by path (SDK 2.58.0) — anchor restore. */
  async applySurgeFxpPreset(
    trackId: string,
    fxpPath: string,
    pluginIndex?: number
  ): Promise<void> {
    return this.invoke<void>('applySurgeFxpPreset', trackId, fxpPath, pluginIndex ?? 0);
  }
  async getRawPluginState(trackId: string, pluginIndex: number): Promise<string> {
    return this.invoke<string>('getRawPluginState', trackId, pluginIndex);
  }
  async getTrackPlugins(trackId: string): Promise<PluginSynthInfo[]> {
    return this.invoke<PluginSynthInfo[]>('getTrackPlugins', trackId);
  }
  async removePlugin(trackId: string, pluginIndex: number): Promise<void> {
    return this.invoke<void>('removePlugin', trackId, pluginIndex);
  }
  async isPluginAvailable(pluginName: string): Promise<boolean> {
    return this.invoke<boolean>('isPluginAvailable', pluginName);
  }

  // --- Instrument Plugin Selection ---
  async getAvailableInstruments(): Promise<InstrumentDescriptor[]> {
    return this.invoke<InstrumentDescriptor[]>('getAvailableInstruments');
  }
  async getTrackInstrument(trackId: string): Promise<InstrumentDescriptor | null> {
    return this.invoke<InstrumentDescriptor | null>('getTrackInstrument', trackId);
  }
  async setTrackInstrument(trackId: string, pluginId: string): Promise<void> {
    return this.invoke<void>('setTrackInstrument', trackId, pluginId);
  }

  async showInstrumentEditor(trackId: string): Promise<void> {
    return this.invoke<void>('showInstrumentEditor', trackId);
  }

  async hideInstrumentEditor(trackId: string): Promise<void> {
    return this.invoke<void>('hideInstrumentEditor', trackId);
  }

  // --- Drum Sampler ---
  async setTrackDrumKit(trackId: string, kit: DrumKit): Promise<void> {
    return this.invoke<void>('setTrackDrumKit', trackId, kit);
  }

  // --- Pitched Instrument Sampler ---
  async setTrackInstrumentSampler(trackId: string, instrument: InstrumentSampler): Promise<void> {
    return this.invoke<void>('setTrackInstrumentSampler', trackId, instrument);
  }

  // --- Filesystem (sample library scanning) ---
  async listAudioFiles(rootPath: string, options?: ListAudioFilesOptions): Promise<string[]> {
    return this.invoke<string[]>('listAudioFiles', rootPath, options);
  }
  async readTextFile(absolutePath: string): Promise<string | null> {
    return this.invoke<string | null>('readTextFile', absolutePath);
  }

  /** S-223 / 2B (SDK 3.21.0): the instrument pack scan, cached in main. */
  async scanInstrumentLibrary(root: string, opts?: ScanInstrumentLibraryOptions): Promise<InstrumentLibraryScan> {
    return this.invoke<InstrumentLibraryScan>('scanInstrumentLibrary', root, opts ?? {});
  }

  // --- Scene Context ---
  async getGenerationContext(
    excludeTrackId?: string,
    opts?: PluginGenerationContextOptions
  ): Promise<PluginGenerationContext> {
    return this.invoke<PluginGenerationContext>('getGenerationContext', excludeTrackId, opts);
  }
  async getMusicalContext(): Promise<MusicalContext> {
    return this.invoke<MusicalContext>('getMusicalContext');
  }
  getActiveSceneId(): string | null {
    return this._activeSceneId;
  }
  /** Renderer host doesn't cache the project id; persistence-grade callers
   *  (chat conversation store) run main-side where the real value lives. */
  getProjectId(): string | null {
    return null;
  }
  async getSceneList(): Promise<PluginSceneInfo[]> {
    return this.invoke<PluginSceneInfo[]>('getSceneList');
  }
  /** The song order (@since SDK 3.23.0). */
  async getArrangementOutline(): Promise<ArrangementOutline | null> {
    return this.invoke<ArrangementOutline | null>('getArrangementOutline');
  }
  // --- Song lyrics (@since SDK 3.24.0) ---
  async getSongLyrics(): Promise<SongLyrics | null> {
    return this.invoke<SongLyrics | null>('getSongLyrics');
  }
  async setSectionLyrics(instanceId: string, patch: SongLyricsSectionPatch): Promise<void> {
    await this.invoke<void>('setSectionLyrics', instanceId, patch);
  }
  async setSongDescription(description: string): Promise<void> {
    await this.invoke<void>('setSongDescription', description);
  }
  /** Every writer's change (the tab, the agent, plugins, arrangement edits); `null` after a switch to a project without one. */
  onSongLyricsChanged(listener: (doc: SongLyrics | null, change?: SongLyricsChange) => void): UnsubscribeFn {
    return window.electronAPI.pluginHost.subscribe(this.pluginId, 'songLyricsChanged', (...args: unknown[]) =>
      listener(isSongLyricsDoc(args[0]) ? args[0] : null, isSongLyricsChange(args[1]) ? args[1] : undefined)
    );
  }
  /** Onsets measured from a track's audio as heard (@since SDK 3.24.0); `null` = no evidence from this track. */
  async readTrackOnsets(trackDbId: string, opts?: ReadTrackOnsetsOptions): Promise<TrackOnsets | null> {
    return this.invoke<TrackOnsets | null>('readTrackOnsets', trackDbId, opts);
  }
  async listImportableTracks(opts?: ListImportableTracksOptions): Promise<ImportCandidateScene[]> {
    return this.invoke<ImportCandidateScene[]>('listImportableTracks', opts);
  }
  async importTrack(opts: { sourceSceneId: string; sourceTrackId: string }): Promise<PluginTrackHandle> {
    return this.invoke<PluginTrackHandle>('importTrack', opts);
  }
  async getTrackSound(sourceTrackDbId: string): Promise<TrackSoundSnapshot | null> {
    return this.invoke<TrackSoundSnapshot | null>('getTrackSound', sourceTrackDbId);
  }
  async readImportableTrackMidi(sourceTrackDbId: string): Promise<ReadMidiResult> {
    return asReadMidiResult(await this.invoke<unknown>('readImportableTrackMidi', sourceTrackDbId));
  }
  async listSceneFamilyTracks(sceneDbId: string): Promise<SceneFamilyTrack[]> {
    return this.invoke<SceneFamilyTrack[]>('listSceneFamilyTracks', sceneDbId);
  }
  async listSceneTracks(...scene: [sceneId?: string]): Promise<SceneTrackSummary[]> {
    return this.invoke<SceneTrackSummary[]>('listSceneTracks', ...scene);
  }
  /** The scene's sample + audio tracks (@since SDK 3.24.0). */
  async listSceneAudioTracks(...scene: [sceneId?: string]): Promise<SceneAudioTrackSummary[]> {
    return this.invoke<SceneAudioTrackSummary[]>('listSceneAudioTracks', ...scene);
  }
  async getSceneKey(sceneDbId: string): Promise<{ key: string; mode: string } | null> {
    return this.invoke<{ key: string; mode: string } | null>('getSceneKey', sceneDbId);
  }
  async getSceneName(sceneDbId: string): Promise<string | null> {
    return this.invoke<string | null>('getSceneName', sceneDbId);
  }

  // --- Panel mix bus (docs/panel-bus.md §9) ---
  async getAvailableFx(): Promise<InstrumentDescriptor[]> {
    return this.invoke<InstrumentDescriptor[]>('getAvailableFx');
  }
  async rescanAvailableFx(): Promise<InstrumentDescriptor[]> {
    return this.invoke<InstrumentDescriptor[]>('rescanAvailableFx');
  }
  async getPanelBusState(sceneId: string): Promise<PanelBusState> {
    return this.invoke<PanelBusState>('getPanelBusState', sceneId);
  }
  async getPanelBusLevels(sceneId: string): Promise<PanelBusLevels | null> {
    return this.invoke<PanelBusLevels | null>('getPanelBusLevels', sceneId);
  }
  async setPanelBusVolume(sceneId: string, volumeDb: number): Promise<void> {
    return this.invoke<void>('setPanelBusVolume', sceneId, volumeDb);
  }
  async setPanelBusMute(sceneId: string, muted: boolean): Promise<void> {
    return this.invoke<void>('setPanelBusMute', sceneId, muted);
  }
  async setPanelBusSolo(sceneId: string, soloed: boolean): Promise<void> {
    return this.invoke<void>('setPanelBusSolo', sceneId, soloed);
  }
  async loadPanelBusFx(sceneId: string, pluginId: string): Promise<PanelBusFxEntry> {
    return this.invoke<PanelBusFxEntry>('loadPanelBusFx', sceneId, pluginId);
  }
  async removePanelBusFx(sceneId: string, fxIndex: number): Promise<void> {
    return this.invoke<void>('removePanelBusFx', sceneId, fxIndex);
  }
  async setPanelBusFxEnabled(sceneId: string, fxIndex: number, enabled: boolean): Promise<void> {
    return this.invoke<void>('setPanelBusFxEnabled', sceneId, fxIndex, enabled);
  }
  async movePanelBusFx(sceneId: string, fromFxIndex: number, toFxIndex: number): Promise<void> {
    return this.invoke<void>('movePanelBusFx', sceneId, fromFxIndex, toFxIndex);
  }
  async showPanelBusFxEditor(sceneId: string, fxIndex: number): Promise<void> {
    return this.invoke<void>('showPanelBusFxEditor', sceneId, fxIndex);
  }
  async disengagePanelBus(sceneId: string): Promise<void> {
    return this.invoke<void>('disengagePanelBus', sceneId);
  }
  async getPanelBusSidechain(sceneId: string): Promise<PanelBusSidechainState> {
    return this.invoke<PanelBusSidechainState>('getPanelBusSidechain', sceneId);
  }
  async setPanelBusSidechain(
    sceneId: string,
    amount: number,
    presetId: 'subtle' | 'classic' | 'hard',
    source: 'kicks' | 'four-floor' | 'eighths' = 'kicks',
    length: PanelBusDuckLength = 'preset'
  ): Promise<void> {
    return this.invoke<void>('setPanelBusSidechain', sceneId, amount, presetId, source, length);
  }
  async getPanelBusMotion(sceneId: string): Promise<PanelBusMotionState> {
    return this.invoke<PanelBusMotionState>('getPanelBusMotion', sceneId);
  }
  async setPanelBusMotion(sceneId: string, update: PanelBusMotionUpdate): Promise<void> {
    return this.invoke<void>('setPanelBusMotion', sceneId, update);
  }

  // --- Animate (cross-track animation surface, capability-gated) ---
  async getAnimateState(sceneId: string): Promise<AnimateState> {
    return this.invoke<AnimateState>('getAnimateState', sceneId);
  }
  async setAnimation(sceneId: string, spec: AnimationSpec): Promise<AnimateState> {
    return this.invoke<AnimateState>('setAnimation', sceneId, spec);
  }
  async removeAnimation(sceneId: string, animationId: string): Promise<AnimateState> {
    return this.invoke<AnimateState>('removeAnimation', sceneId, animationId);
  }
  async refreshAnimations(sceneId: string): Promise<void> {
    return this.invoke<void>('refreshAnimations', sceneId);
  }

  // --- Track external FX (third-party VST3/AU inserts) ---
  async getTrackExternalFx(trackId: string): Promise<TrackExternalFxEntry[]> {
    return this.invoke<TrackExternalFxEntry[]>('getTrackExternalFx', trackId);
  }
  async loadTrackExternalFx(trackId: string, pluginId: string): Promise<TrackExternalFxEntry> {
    return this.invoke<TrackExternalFxEntry>('loadTrackExternalFx', trackId, pluginId);
  }
  async removeTrackExternalFx(trackId: string, fxIndex: number): Promise<void> {
    return this.invoke<void>('removeTrackExternalFx', trackId, fxIndex);
  }
  async setTrackExternalFxEnabled(trackId: string, fxIndex: number, enabled: boolean): Promise<void> {
    return this.invoke<void>('setTrackExternalFxEnabled', trackId, fxIndex, enabled);
  }
  async moveTrackExternalFx(trackId: string, fromFxIndex: number, toFxIndex: number): Promise<void> {
    return this.invoke<void>('moveTrackExternalFx', trackId, fromFxIndex, toFxIndex);
  }
  async showTrackExternalFxEditor(trackId: string, fxIndex: number): Promise<void> {
    return this.invoke<void>('showTrackExternalFxEditor', trackId, fxIndex);
  }
  async copyTrackFxFrom(destTrackId: string, sourceTrackDbId: string): Promise<TrackFxCopyResult> {
    return this.invoke<TrackFxCopyResult>('copyTrackFxFrom', destTrackId, sourceTrackDbId);
  }

  // --- Track freeze (drawer Freeze tab; deep-freeze-and-export.md §9) ---
  async getTrackFreezeState(trackId: string): Promise<TrackFreezeState> {
    return this.invoke<TrackFreezeState>('getTrackFreezeState', trackId);
  }
  /**
   * `options.force` (SDK 2.67.0) re-renders the stem even when the freeze
   * hash is unchanged. The second parameter must stay DECLARED even though
   * it is optional: `useTrackFreeze` feature-detects the capability with
   * `host.freezeTrack.length >= 2`, and this proxy object is the `host` the
   * drawer holds.
   */
  async freezeTrack(
    trackId: string,
    options?: { force?: boolean }
  ): Promise<TrackFreezeState> {
    // S-866 A3: a track holding recorded clips asks first (lab switch only); cancel freezes nothing.
    if (!(await confirmFreezeOverRecordedClips({ trackIds: [trackId] }))) return this.getTrackFreezeState(trackId);
    return this.invoke<TrackFreezeState>('freezeTrack', trackId, options);
  }
  async unfreezeTrack(trackId: string): Promise<TrackFreezeState> {
    return this.invoke<TrackFreezeState>('unfreezeTrack', trackId);
  }

  // --- Input device change (Audio Routing) ---
  onInputDeviceChange(listener: () => void): UnsubscribeFn {
    // Plugins live in the renderer; the broadcast originates in main.
    // Bridge directly via the audioDevice channel — no plugin-host
    // subscription proxy needed because there's no engine event bus
    // for this signal (it's an IPC-only state change).
    const cleanup = window.electronAPI.audioDevice.onInputDeviceChanged(() => {
      try {
        listener();
      } catch (err) {
        console.error('[renderer-plugin-host] onInputDeviceChange listener threw:', err);
      }
    });
    return cleanup;
  }

  // --- Sample pack download (new pack system; SDK 2.8.0) ---
  async startSamplePackDownload(
    packId: string,
    variant?: 'small' | 'large'
  ): Promise<{ success: boolean; error?: string }> {
    // Plugins live in the renderer; bridge to the app's pack IPC so plugins
    // call host.* and never touch window.electronAPI directly.
    return window.electronAPI.pack.startDownload(packId, variant);
  }

  onSamplePackProgress(
    packId: string,
    listener: (progress: { packId?: string; status: string; progress: number; message?: string }) => void
  ): UnsubscribeFn {
    return window.electronAPI.pack.onProgress(packId, (p) => {
      try {
        listener(p as { packId?: string; status: string; progress: number; message?: string });
      } catch (err) {
        console.error('[renderer-plugin-host] onSamplePackProgress listener threw:', err);
      }
    });
  }

  // --- Deck playback (SDK 2.9.0) ---
  // Bridge to the app's deck IPC. The deck:play / deck:stop handlers run the
  // PlaybackRuleEngine prep (mutual-exclusivity), so a plugin driving a deck is
  // subject to the exact same rules as the workstation UI — no bypass.
  async deckPlay(
    deckId: string,
    contentId?: string,
    contentType?: 'scene' | 'transition'
  ): Promise<{ success: boolean; error?: string; code?: string }> {
    // Legacy 'transition' deck content was removed (Phase 3 teardown); the
    // SDK signature still advertises it for back-compat, so coerce to the
    // scene-only surface the app now exposes.
    const sceneContentType = contentType === 'scene' ? 'scene' : undefined;
    return window.electronAPI.deck.play(deckId, contentId, sceneContentType);
  }

  async deckStop(deckId: string): Promise<{ success: boolean; error?: string }> {
    return window.electronAPI.deck.stop(deckId);
  }

  onDeckStateChanged(
    listener: (event: { deckId: string; property: string; value: unknown }) => void
  ): UnsubscribeFn {
    return window.electronAPI.engine.onDeckStateChanged((data) => {
      try {
        listener(data);
      } catch (err) {
        console.error('[renderer-plugin-host] onDeckStateChanged listener threw:', err);
      }
    });
  }

  onAllDecksStopped(listener: () => void): UnsubscribeFn {
    return window.electronAPI.engine.onAllDecksStopped(() => {
      try {
        listener();
      } catch (err) {
        console.error('[renderer-plugin-host] onAllDecksStopped listener threw:', err);
      }
    });
  }

  // --- Surge XT availability (SDK 2.45.0) ---
  // Status/install proxy to the main-side SurgeGateMethods mixin; live
  // updates ride the existing preload surge event channels.
  async getSurgeXtStatus(): Promise<SurgeXtStatus> {
    return this.invoke<SurgeXtStatus>('getSurgeXtStatus');
  }

  async installSurgeXt(): Promise<{ success: boolean; error?: string }> {
    return this.invoke<{ success: boolean; error?: string }>('installSurgeXt');
  }

  onSurgeXtStatus(listener: (status: SurgeXtStatus) => void): UnsubscribeFn {
    const safeEmit = (status: SurgeXtStatus): void => {
      try {
        listener(status);
      } catch (err) {
        console.error('[renderer-plugin-host] onSurgeXtStatus listener threw:', err);
      }
    };
    // Optional-chained: older preloads / test electronAPI mocks may not carry
    // the surge event surface — degrade to a no-op subscription.
    const offStatus = window.electronAPI.surge?.onStatusUpdate?.(
      (status: { installed?: boolean; installing?: boolean; error?: string }) => {
        safeEmit({
          installed: Boolean(status?.installed),
          installing: Boolean(status?.installing),
          ...(status?.error ? { progressMessage: status.error } : {}),
        });
      }
    );
    const offProgress = window.electronAPI.surge?.onInstallProgress?.(
      (data: { message: string }) => {
        safeEmit({ installed: false, installing: true, progressMessage: data?.message });
      }
    );
    return () => {
      offStatus?.();
      offProgress?.();
    };
  }

  // --- Transport & Events ---
  onTransportEvent(listener: TransportEventListener): UnsubscribeFn {
    return window.electronAPI.pluginHost.subscribe(
      this.pluginId,
      'transportEvent',
      (...args: unknown[]) => listener(args[0] as Parameters<TransportEventListener>[0])
    );
  }
  onDeckBoundary(listener: DeckBoundaryListener): UnsubscribeFn {
    return window.electronAPI.pluginHost.subscribe(
      this.pluginId,
      'deckBoundary',
      (...args: unknown[]) => listener(args[0] as Parameters<DeckBoundaryListener>[0])
    );
  }
  onSceneChange(listener: SceneChangeListener): UnsubscribeFn {
    return window.electronAPI.pluginHost.subscribe(
      this.pluginId,
      'sceneChange',
      (...args: unknown[]) => listener(args[0] as string | null)
    );
  }
  onTrackStateChange(listener: TrackStateChangeListener): UnsubscribeFn {
    return window.electronAPI.pluginHost.subscribe(
      this.pluginId,
      'trackStateChange',
      (...args: unknown[]) => listener(
        args[0] as string,
        args[1] as Parameters<TrackStateChangeListener>[1]
      )
    );
  }
  /**
   * Engine-pushed bus levels for this plugin (sceneId-keyed, ~15 Hz,
   * change-suppressed) — the SDK strip prefers this over polling
   * `getPanelBusLevels` when present. @since SDK 2.70.0
   */
  onPanelBusLevels(listener: (updates: PanelBusLevelsUpdate[]) => void): UnsubscribeFn {
    return window.electronAPI.pluginHost.subscribe(
      this.pluginId,
      'panelBusLevels',
      (...args: unknown[]) => listener(args[0] as PanelBusLevelsUpdate[])
    );
  }
  async getTransportState(): Promise<PluginTransportState> {
    return this.invoke<PluginTransportState>('getTransportState');
  }
  /** Mono peak levels for this plugin's tracks (cosmetic strip meters). */
  async getTrackLevels(): Promise<PluginTrackLevel[]> {
    // S-222: while the arrangement plays, Compose is gated silent — its meters read the floor here.
    if (composeMetersPaused()) return [];
    return this.invoke<PluginTrackLevel[]>('getTrackLevels');
  }

  // --- LLM ---
  /** Asks the AI service. The panel stops waiting the moment it says so, and the app cuts the request off. */
  private async generate<T>(method: string, request: unknown, { trackId, signal }: GenerationOptions = {}): Promise<T> {
    const generationId = crypto.randomUUID();
    const answer = (): Promise<T> => this.invoke<T>(method, request, { generationId, ...(trackId ? { trackId } : {}) });
    if (!signal) return answer();
    const stopped = (): PluginError => new PluginError('CANCELLED', 'Generating was stopped.', { reason: 'STOPPED', ...(trackId ? { trackId } : {}) });
    if (signal.aborted) throw stopped();
    let stop = (): void => undefined;
    const end = new Promise<never>((_, reject) => {
      stop = (): void => {
        void window.electronAPI.pluginHost.stopGeneration?.(this.pluginId, generationId).catch(() => undefined);
        reject(stopped());
      };
    });
    signal.addEventListener('abort', stop, { once: true });
    try {
      return await Promise.race([answer(), end]);
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }
  async generateWithLLM(request: LLMGenerationRequest, options?: GenerationOptions): Promise<LLMGenerationResult> {
    return this.generate<LLMGenerationResult>('generateWithLLM', request, options);
  }
  async generateWithLLMTools(request: LLMToolUseRequest, options?: GenerationOptions): Promise<LLMToolUseResponse> {
    return this.generate<LLMToolUseResponse>('generateWithLLMTools', request, options);
  }
  async isLLMAvailable(): Promise<boolean> {
    return this.invoke<boolean>('isLLMAvailable');
  }
  /**
   * Renderer cannot spawn subprocesses. Plugins that need CLI paths must run
   * their tool-use loop in main and call this method there. Returning null
   * here signals "not available in this context" — chat plugin's renderer UI
   * proxies to main via IPC anyway, so it never reaches this stub in
   * practice.
   */
  getCliPaths(): { appExe: string; cliEntry: string } | null {
    return null;
  }

  async getBundledResourcePath(name: string): Promise<string | null> {
    return this.invoke<string | null>('getBundledResourcePath', name);
  }

  // --- Sample Pack Distribution (since SDK 2.7.0) ---
  async getSamplePackRoot(packId: string): Promise<string | null> {
    return this.invoke<string | null>('getSamplePackRoot', packId);
  }
  async isSamplePackCurrent(packId: string): Promise<boolean> {
    return this.invoke<boolean>('isSamplePackCurrent', packId);
  }
  async getSamplePackInstalledVersion(packId: string): Promise<string | null> {
    return this.invoke<string | null>('getSamplePackInstalledVersion', packId);
  }
  async getSamplePackInfo(packId: string): Promise<SamplePackPublicInfo | null> {
    return this.invoke<SamplePackPublicInfo | null>('getSamplePackInfo', packId);
  }

  // --- User-imported sample packs (since SDK 2.20.0) ---
  async getUserSampleRoots(kind: 'drums' | 'instruments'): Promise<string[]> {
    return this.invoke<string[]>('getUserSampleRoots', kind);
  }
  async getAudioFileInfo(filePath: string): Promise<PluginAudioFileInfo> {
    return this.invoke<PluginAudioFileInfo>('getAudioFileInfo', filePath);
  }
  get alsoImports(): readonly 'loops'[] {
    return isBrowserShimActive(window.electronAPI) ? [] : ['loops'];
  }
  openSampleImportWizard(kind: 'drums' | 'instruments' | 'loops'): void {
    // The wizard is an app-level modal mounted by the workstation page;
    // plugins request it through this capability instead of reaching into the
    // app's DOM. Fire-and-forget by design.
    window.dispatchEvent(
      new CustomEvent(OPEN_SAMPLE_IMPORT_WIZARD_EVENT, { detail: { kind } })
    );
  }

  // --- App Tool Bridge (since SDK 1.3.0) ---
  async listAppTools(opts?: {
    scope?: 'scene' | 'project';
    includeDeferred?: boolean;
  }): Promise<PluginAppTool[]> {
    return this.invoke<PluginAppTool[]>('listAppTools', opts);
  }
  async executeAppTool(
    name: string,
    params: Record<string, unknown>,
    // S-522: `runId` (SDK 3.26.0) is forwarded; on a core project main groups the turn's writes under `plan:<runId>`.
    opts?: { provenance?: 'agent' | 'user'; runId?: string; request?: string; askedAt?: number }
  ): Promise<PluginAppToolResult> {
    return this.invoke<PluginAppToolResult>('executeAppTool', name, params, opts);
  }

  // --- Host capabilities (SDK 3.26.0, S-522) ---

  private _caps: HostCapabilities | null = null;
  private _capsStarted = false;
  private _capsUnsubscribe: (() => void) | null = null;
  /** Bumped by {@link disposeCapabilities}: a relay of an older subscription is ignored. */
  private _capsGeneration = 0;
  private readonly _capsListeners = new Set<(c: HostCapabilities) => void>();

  /**
   * Starts once: the subscription (every later snapshot), then the first pull. A stale pull never wins.
   * S-525 (red team NIT-8): the bridge callback holds this host only weakly, and the subscription is released when
   * the host is dropped (a panel remount makes a new host) or {@link disposeCapabilities} is called, so remounts
   * leave no listener behind.
   */
  private startCapabilities(): void {
    if (this._capsStarted) return;
    this._capsStarted = true;
    try {
      const self = new WeakRef<RendererPluginHost>(this);
      const generation = this._capsGeneration;
      const unsubscribe = window.electronAPI.pluginHost.subscribe(this.pluginId, 'hostCapabilitiesChanged', (...args: unknown[]) => {
        const host = self.deref();
        if (!host || host._capsGeneration !== generation) return;
        const c = asHostCapabilities(args[0]);
        if (c) host.acceptCapabilities(c);
      });
      if (typeof unsubscribe === 'function') {
        this._capsUnsubscribe = unsubscribe;
        capsFinalizer?.register(this, unsubscribe, this);
      }
    } catch {
      // No subscription bridge (a test window): the pull alone keeps it.
    }
    this.invoke<unknown>('getHostCapabilities')
      .then((v) => {
        const c = asHostCapabilities(v);
        if (c) this.acceptCapabilities(c);
      })
      .catch(() => undefined);
  }

  /** Release the capability subscription and its listeners now (a later read starts a fresh one). */
  disposeCapabilities(): void {
    const unsubscribe = this._capsUnsubscribe;
    this._capsUnsubscribe = null;
    this._capsStarted = false;
    this._capsGeneration += 1;
    this._capsListeners.clear();
    capsFinalizer?.unregister(this);
    if (unsubscribe) releaseCapabilitySubscription(unsubscribe);
  }

  private acceptCapabilities(c: HostCapabilities): void {
    if (this._caps !== null && c.revision <= this._caps.revision) return;
    this._caps = c;
    for (const l of [...this._capsListeners]) {
      try {
        l(c);
      } catch {
        // a panel's listener must not break the others
      }
    }
  }

  /** Optimistic (`true`) until the first snapshot arrives, then exactly what main's gate refuses. */
  isSupported(method: PluginHostMethodName): boolean {
    this.startCapabilities();
    return this._caps === null || !this._caps.unsupported.includes(method);
  }

  getHostCapabilities(): HostCapabilities {
    this.startCapabilities();
    return this._caps ?? { projectKind: 'none', unsupported: [], revision: 0 };
  }

  onHostCapabilitiesChanged(listener: (capabilities: HostCapabilities) => void): UnsubscribeFn {
    this.startCapabilities();
    this._capsListeners.add(listener);
    return (): void => {
      this._capsListeners.delete(listener);
    };
  }

  /**
   * Renderer-side stub for `host.getMutationSeq()` (SDK 2.6+).
   *
   * The actual mutation counter lives in main; we don't ferry it across
   * the IPC boundary because the only renderer consumer is the chat
   * plugin's `buildAmbientContext`, which runs in main (it imports the
   * host via the in-process bridge, not the renderer one). Returning 0
   * preserves the SDK contract — callers see a constant, which means
   * "cache is always valid" semantics they should not rely on. Plugins
   * that DO need a real mutation-seq from the renderer should request
   * an IPC bump.
   */
  getMutationSeq(): number {
    return 0;
  }

  // --- Presets ---
  async getPresetCategories(pluginName: string): Promise<string[]> {
    return this.invoke<string[]>('getPresetCategories', pluginName);
  }
  async getRandomPreset(category: string): Promise<PluginPresetData | null> {
    return this.invoke<PluginPresetData | null>('getRandomPreset', category);
  }
  async getPresetByName(category: string, name: string): Promise<PluginPresetData | null> {
    return this.invoke<PluginPresetData | null>('getPresetByName', category, name);
  }
  async classifyPresetCategory(description: string): Promise<string> {
    return this.invoke<string>('classifyPresetCategory', description);
  }

  // --- Storage ---
  getDataDirectory(): string {
    // Synchronous — return a placeholder, the real path is on main process
    return '';
  }

  // --- Scoped Data ---
  async getSceneData<T = unknown>(sceneId: string, key: string): Promise<T | null> {
    return this.invoke<T | null>('getSceneData', sceneId, key);
  }
  async setSceneData(sceneId: string, key: string, value: unknown): Promise<void> {
    return this.invoke<void>('setSceneData', sceneId, key, value);
  }
  async getAllSceneData(sceneId: string): Promise<Record<string, unknown>> {
    return this.invoke<Record<string, unknown>>('getAllSceneData', sceneId);
  }
  async deleteSceneData(sceneId: string, key: string): Promise<void> {
    return this.invoke<void>('deleteSceneData', sceneId, key);
  }
  async getProjectData<T = unknown>(key: string): Promise<T | null> {
    return this.invoke<T | null>('getProjectData', key);
  }
  async setProjectData(key: string, value: unknown): Promise<void> {
    return this.invoke<void>('setProjectData', key, value);
  }

  // --- Notifications ---
  showToast(type: 'info' | 'success' | 'warning' | 'error', title: string, message?: string): void {
    window.electronAPI.pluginHost.invoke(this.pluginId, 'showToast', [type, title, message]).catch(() => {});
  }
  setProgress(trackId: string, progress: number): void {
    window.electronAPI.pluginHost.invoke(this.pluginId, 'setProgress', [trackId, progress]).catch(() => {});
  }
  setStatusMessage(message: string | null): void {
    window.electronAPI.pluginHost.invoke(this.pluginId, 'setStatusMessage', [message]).catch(() => {});
  }
  async confirmAction(title: string, message: string): Promise<boolean> {
    return this.invoke<boolean>('confirmAction', title, message);
  }

  // --- File System ---
  async showOpenDialog(options: PluginFileDialogOptions): Promise<string[] | null> {
    return this.invoke<string[] | null>('showOpenDialog', options);
  }
  async showSaveDialog(options: PluginFileDialogOptions): Promise<string | null> {
    return this.invoke<string | null>('showSaveDialog', options);
  }
  async downloadFile(url: string, filename: string, options?: PluginDownloadOptions): Promise<string> {
    return this.invoke<string>('downloadFile', url, filename, options);
  }
  async importFile(sourcePath: string, destFilename: string): Promise<string> {
    return this.invoke<string>('importFile', sourcePath, destFilename);
  }

  // --- Plugin data-directory files (@since SDK 3.14.0) ---
  async writePluginFile(
    relativePath: string,
    contents: string | Uint8Array,
    options?: PluginWriteFileOptions
  ): Promise<string> {
    return this.invoke<string>('writePluginFile', relativePath, contents, options);
  }
  async listPluginFiles(relativeDir: string): Promise<PluginFileEntry[]> {
    return this.invoke<PluginFileEntry[]>('listPluginFiles', relativeDir);
  }
  async openExternalPath(absolutePath: string): Promise<void> {
    return this.invoke<void>('openExternalPath', absolutePath);
  }

  // --- External desktop automation (@since SDK 3.15.0, capability-gated) ---
  async automateExternalApp(request: ExternalAppRequest): Promise<ExternalAppResult> {
    return this.invoke<ExternalAppResult>('automateExternalApp', request);
  }

  // --- Text from a link (@since SDK 3.23.0, capability- and consent-gated) ---
  async fetchUrlText(request: UrlTextRequest): Promise<UrlTextResult> {
    return this.invoke<UrlTextResult>('fetchUrlText', request);
  }

  // --- Network ---
  async httpRequest(options: PluginHttpRequestOptions): Promise<PluginHttpResponse> {
    return this.invoke<PluginHttpResponse>('httpRequest', options);
  }

  // --- Secrets ---
  async storeSecret(key: string, value: string): Promise<void> {
    return this.invoke<void>('storeSecret', key, value);
  }
  async getSecret(key: string): Promise<string | null> {
    return this.invoke<string | null>('getSecret', key);
  }
  async deleteSecret(key: string): Promise<void> {
    return this.invoke<void>('deleteSecret', key);
  }

  // --- Credential Management (SDK 3.7.0) ---
  async credentialSetProfile(providerId: string, fields: Record<string, string>): Promise<void> {
    return this.invoke<void>('credentialSetProfile', providerId, fields);
  }
  async credentialGetProfile(providerId: string): Promise<Record<string, string> | null> {
    return this.invoke<Record<string, string> | null>('credentialGetProfile', providerId);
  }
  async credentialDeleteProfile(providerId: string): Promise<void> {
    return this.invoke<void>('credentialDeleteProfile', providerId);
  }
  async credentialGetStatus(providerId: string): Promise<PluginCredentialStatus> {
    return this.invoke<PluginCredentialStatus>('credentialGetStatus', providerId);
  }
  async oauth2Authorize(req: PluginOAuth2AuthorizeRequest): Promise<PluginCredentialStatus> {
    return this.invoke<PluginCredentialStatus>('oauth2Authorize', req);
  }
  async oauth2CompleteWithCode(providerId: string, code: string): Promise<PluginCredentialStatus> {
    return this.invoke<PluginCredentialStatus>('oauth2CompleteWithCode', providerId, code);
  }
  async oauth2GetAccessToken(providerId: string): Promise<string | null> {
    return this.invoke<string | null>('oauth2GetAccessToken', providerId);
  }
  async oauth2Disconnect(providerId: string): Promise<void> {
    return this.invoke<void>('oauth2Disconnect', providerId);
  }

  // --- Sample Library ---
  async getSamples(filter?: PluginSampleFilter): Promise<PluginSampleInfo[]> {
    return this.invoke<PluginSampleInfo[]>('getSamples', filter);
  }
  async getSampleById(id: string): Promise<PluginSampleInfo | null> {
    return this.invoke<PluginSampleInfo | null>('getSampleById', id);
  }
  async importSamples(filePaths: string[]): Promise<PluginSampleImportResult> {
    return this.invoke<PluginSampleImportResult>('importSamples', filePaths);
  }
  async createSampleTrack(sampleId: string, options?: { name?: string }): Promise<PluginTrackHandle> {
    return this.invoke<PluginTrackHandle>('createSampleTrack', sampleId, options);
  }
  async deleteSampleTrack(trackId: string): Promise<void> {
    return this.invoke<void>('deleteSampleTrack', trackId);
  }
  async getSampleTrackInfo(
    dbId: string,
  ): Promise<{ sampleId: string; fileName?: string; bpm?: number; key?: string } | null> {
    return this.invoke('getSampleTrackInfo', dbId);
  }
  async renderSampleEffect(
    sampleId: string,
    spec: LoopEffect,
  ): Promise<PluginSampleInfo> {
    return this.invoke('renderSampleEffect', sampleId, spec);
  }
  async getPluginSampleTracks(): Promise<PluginSampleTrackInfo[]> {
    return this.invoke<PluginSampleTrackInfo[]>('getPluginSampleTracks');
  }
  async timeStretchSample(sampleId: string, targetBpm: number): Promise<PluginSampleInfo> {
    return this.invoke<PluginSampleInfo>('timeStretchSample', sampleId, targetBpm);
  }
  async fitSampleToScene(sampleId: string): Promise<PluginSampleInfo> {
    return this.invoke<PluginSampleInfo>('fitSampleToScene', sampleId);
  }
  async previewSample(filePath: string): Promise<void> {
    return this.invoke<void>('previewSample', filePath);
  }
  async stopPreview(): Promise<void> {
    return this.invoke<void>('stopPreview');
  }

  // --- Audio Generation ---
  async generateAudioTexture(request: PluginAudioTextureRequest, options?: GenerationOptions): Promise<PluginAudioTextureResult> {
    return this.generate<PluginAudioTextureResult>('generateAudioTexture', request, options);
  }

  // --- Vocal rendering (@since SDK 3.4.0) ---
  async renderVocalLine(request: RenderVocalLineRequest): Promise<RenderVocalLineResult> {
    return this.invoke<RenderVocalLineResult>('renderVocalLine', request);
  }

  async listSystemVoices(): Promise<PluginSystemVoice[]> {
    return this.invoke<PluginSystemVoice[]>('listSystemVoices');
  }

  async listVocalModels(): Promise<VocalModelStatusInfo[]> {
    return this.invoke<VocalModelStatusInfo[]>('listVocalModels');
  }

  async installVocalModel(modelId: string): Promise<void> {
    return this.invoke<void>('installVocalModel', modelId);
  }

  async uninstallVocalModel(modelId: string): Promise<void> {
    return this.invoke<void>('uninstallVocalModel', modelId);
  }

  // --- Audio Cue Points + Offset (Migration 060) ---
  async setCuePoints(trackId: string, cues: PluginCuePoints | null): Promise<void> {
    return this.invoke<void>('setCuePoints', trackId, cues);
  }

  async getCuePoints(trackId: string): Promise<PluginCuePoints | null> {
    return this.invoke<PluginCuePoints | null>('getCuePoints', trackId);
  }

  async setAudioOffsetSamples(trackId: string, offsetSamples: number): Promise<void> {
    return this.invoke<void>('setAudioOffsetSamples', trackId, offsetSamples);
  }

  async getAudioOffsetSamples(trackId: string): Promise<number> {
    return this.invoke<number>('getAudioOffsetSamples', trackId);
  }

  // --- Raw / pre-trim audio metadata (stems trim editor) ---
  async getAudioFileBytes(filePath: string): Promise<ArrayBuffer> {
    // Buffer arrives as a Uint8Array via IPC (Electron serialises typed arrays).
    // Convert to a fresh ArrayBuffer so the caller can decode with WebAudio.
    const buf = await this.invoke<Uint8Array | ArrayBuffer>('getAudioFileBytes', filePath);
    if (buf instanceof ArrayBuffer) return buf;
    // Slice produces a standalone ArrayBuffer copy independent of the source view.
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
  }

  async setRawAudioFilePath(trackId: string, filePath: string | null): Promise<void> {
    return this.invoke<void>('setRawAudioFilePath', trackId, filePath);
  }

  async getRawAudioFilePath(trackId: string): Promise<string | null> {
    return this.invoke<string | null>('getRawAudioFilePath', trackId);
  }

  async setRawCuePoints(trackId: string, cues: PluginCuePoints | null): Promise<void> {
    return this.invoke<void>('setRawCuePoints', trackId, cues);
  }

  async getRawCuePoints(trackId: string): Promise<PluginCuePoints | null> {
    return this.invoke<PluginCuePoints | null>('getRawCuePoints', trackId);
  }

  async setTrimWindow(trackId: string, window: PluginTrimWindow | null): Promise<void> {
    return this.invoke<void>('setTrimWindow', trackId, window);
  }

  async getTrimWindow(trackId: string): Promise<PluginTrimWindow | null> {
    return this.invoke<PluginTrimWindow | null>('getTrimWindow', trackId);
  }

  async commitTrimWindow(
    trackId: string,
    startSample: number,
    durationSamples: number,
  ): Promise<{ filePath: string; cuePoints: PluginCuePoints | null }> {
    return this.invoke<{ filePath: string; cuePoints: PluginCuePoints | null }>(
      'commitTrimWindow', trackId, startSample, durationSamples,
    );
  }

  // --- Scene Composition ---
  async composeScene(options: ComposeSceneOptions): Promise<ComposeSceneResult> {
    return this.invoke<ComposeSceneResult>('composeScene', options);
  }

  onComposeProgress(listener: ComposeProgressListener): UnsubscribeFn {
    return window.electronAPI.pluginHost.subscribe(
      this.pluginId,
      'composeProgress',
      (...args: unknown[]) => listener(args[0] as ComposeProgressEvent)
    );
  }

  onEngineReady(listener: () => void): UnsubscribeFn {
    return window.electronAPI.pluginHost.subscribe(
      this.pluginId,
      'engineReady',
      () => listener()
    );
  }

  onAfterAgentMutation(listener: (change?: { undone?: boolean }) => void): UnsubscribeFn {
    // Bridges the legacy main→renderer "mutations:tool-executed" broadcast
    // (HTTP API path) into the plugin-SDK surface so panels can react to
    // agent/CLI mutations without touching window.electronAPI directly.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const subscribe = (window.electronAPI as any)?.mutations?.onToolExecuted as
      | ((cb: (data: { action: string }) => void) => () => void)
      | undefined;
    if (typeof subscribe !== 'function') return () => {};
    return subscribe((data) => listener({ undone: /^(user_|undo\.)?(undo|redo)$/.test(data?.action ?? '') }));
  }

  /** S-216: reveal requests (an arranger selection, later the agents) — the panel opens what it owns. */
  onRevealRequest(listener: (request: PluginRevealRequest) => void): UnsubscribeFn {
    return subscribeReveal(listener);
  }

  // --- MIDI Extensions ---
  async auditionNote(trackId: string, pitch: number, velocity: number, durationMs: number): Promise<void> {
    return this.invoke<void>('auditionNote', trackId, pitch, velocity, durationMs);
  }

  // --- Plugin Presets ---
  async getPluginPresets(category?: string): Promise<PluginPresetInfo[]> {
    return this.invoke<PluginPresetInfo[]>('getPluginPresets', category);
  }
  async savePluginPreset(options: SavePluginPresetOptions): Promise<PluginPresetInfo> {
    return this.invoke<PluginPresetInfo>('savePluginPreset', options);
  }
  async renamePluginPreset(id: string, name: string): Promise<PluginPresetInfo> {
    return this.invoke<PluginPresetInfo>('renamePluginPreset', id, name);
  }
  async deletePluginPreset(id: string): Promise<void> {
    return this.invoke<void>('deletePluginPreset', id);
  }

  // --- Performance ---
  logMetric(name: string, durationMs: number, metadata?: Record<string, unknown>): void {
    window.electronAPI.pluginHost.invoke(this.pluginId, 'logMetric', [name, durationMs, metadata]).catch(() => {});
  }
  startTimer(name: string): () => void {
    const start = performance.now();
    return () => {
      const duration = performance.now() - start;
      this.logMetric(name, duration);
    };
  }

  // --- Stem Splitting ---
  async splitStems(trackId: string): Promise<PluginStemSplitResult> {
    return this.invoke<PluginStemSplitResult>('splitStems', trackId);
  }

  async isStemSplitterAvailable(): Promise<boolean> {
    return this.invoke<boolean>('isStemSplitterAvailable');
  }

  // --- Audio Processing Bridge (SDK 1.2.0) ---

  async exportTrackAudio(trackId: string): Promise<ExportTrackAudioResult> {
    return this.invoke<ExportTrackAudioResult>('exportTrackAudio', trackId);
  }

  async processAudio(
    inputPath: string,
    operations: AudioProcessingOp[]
  ): Promise<ProcessAudioResult> {
    return this.invoke<ProcessAudioResult>('processAudio', inputPath, operations);
  }

  async replaceTrackAudio(trackId: string, audioPath: string): Promise<void> {
    await this.invoke<void>('replaceTrackAudio', trackId, audioPath);
  }

  // --- Audio Recording (since SDK 2.1.0) ---

  async getAudioInputDevices(): Promise<AudioInputDevice[]> {
    return this.invoke<AudioInputDevice[]>('getAudioInputDevices');
  }

  async getRecordingTargetInfo(): Promise<RecordingTargetInfo> {
    return this.invoke<RecordingTargetInfo>('getRecordingTargetInfo');
  }

  async prepareTrackRecording(deviceId?: string): Promise<RecordingInputReady> {
    return this.invoke<RecordingInputReady>('prepareTrackRecording', deviceId);
  }

  async startTrackRecording(deviceId?: string): Promise<void> {
    await this.invoke<void>('startTrackRecording', deviceId);
  }

  // S-474: forward the host-time anchor (it was dropped, so every chunk event carried -1).
  async markRecordingChunkBoundary(boundaryHostTimeNs?: number): Promise<void> {
    await this.invoke<void>('markRecordingChunkBoundary', boundaryHostTimeNs);
  }

  async stopTrackRecording(): Promise<{ finalChunkPath: string; durationMs: number }> {
    return this.invoke<{ finalChunkPath: string; durationMs: number }>('stopTrackRecording');
  }

  onRecordingChunkFinalized(
    listener: (event: RecordingChunkFinalizedEvent) => void
  ): UnsubscribeFn {
    // Subscribe via the existing pluginHost event channel exposed in
    // preload. The IPC handler routes the chunk-finalized event from
    // PluginHostImpl._dispatchRecordingChunkFinalized to this listener.
    return window.electronAPI.pluginHost.subscribe(
      this.pluginId,
      'recordingChunkFinalized',
      (event: unknown) => {
        listener(event as RecordingChunkFinalizedEvent);
      }
    );
  }

  onRecordingEnded(listener: (event: RecordingEndedEvent) => void): UnsubscribeFn {
    return window.electronAPI.pluginHost.subscribe(this.pluginId, 'recordingEnded', (event: unknown) => {
      listener(event as RecordingEndedEvent);
    });
  }

  // SDK 2.2.0 — platform-owned input device + latency accessors.

  async getCurrentInputDevice(): Promise<AudioInputDevice | null> {
    return this.invoke<AudioInputDevice | null>('getCurrentInputDevice');
  }

  async getRecordingLatencyOffsetSamples(): Promise<number> {
    return this.invoke<number>('getRecordingLatencyOffsetSamples');
  }

  // SDK 2.3.0 — input level + clip indicator (Phase 8.10).
  async getRecordingInputLevel(): Promise<{
    peakDb: number;
    peakLinear: number;
    clipped: boolean;
    active: boolean;
  }> {
    return this.invoke<{
      peakDb: number;
      peakLinear: number;
      clipped: boolean;
      active: boolean;
    }>('getRecordingInputLevel');
  }

  async clearRecordingInputClipIndicator(): Promise<void> {
    await this.invoke<void>('clearRecordingInputClipIndicator');
  }

  async getMetronome(): Promise<PluginMetronomeState> {
    return this.invoke<PluginMetronomeState>('getMetronome');
  }

  async setMetronome(enabled: boolean): Promise<PluginMetronomeState> {
    return this.invoke<PluginMetronomeState>('setMetronome', enabled);
  }

  onMetronomeChange(listener: () => void): UnsubscribeFn {
    const safeCall = (): void => {
      try {
        listener();
      } catch (err) {
        console.error('[renderer-plugin-host] onMetronomeChange listener threw:', err);
      }
    };
    const { events } = (window.electronAPI ?? {}) as {
      events?: { onDomainEvent?: (type: string, cb: (event: { payload?: Record<string, unknown> }) => void) => () => void };
    };
    const offDomain = events?.onDomainEvent?.('settings:changed', (event: { payload?: Record<string, unknown> }) => {
      if (event?.payload?.key === 'transport.metronomeEnabled') safeCall();
    });
    const onBrowserChange = (): void => safeCall();
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('sas:metronome-changed', onBrowserChange);
    }
    return () => {
      offDomain?.();
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('sas:metronome-changed', onBrowserChange);
      }
    };
  }
}
