import { resolveModelId, GEMINI_THINKING } from '../../shared/config/llm-models';
import { cutText, jsonToSend } from '../../shared/cut-text';
import { RECORDING_GAP_TITLE, recordingGapWords } from '../../shared/recording-gap';
import { isPageUndoStep } from '../../shared/utils/page-undo-step';
import { afterTrackMix, beforeTrackMix, putTrackMix, sameTrackMix, type TrackMixStep } from './browserTrackMixUndo';
import { geminiNativeGenerateContentPath } from '../../shared/types/gateway-client.types';
import { browserFill, browserHarmony, browserPattern, browserToolBody, browserToolPattern } from './browserPanelPatterns';
import { getBrowserAudioEngine } from './browserAudioEngine';
import { BrowserChangeEvents } from './browserChangeEvents';
import { auditionGrimoire, drumFiles, refreshStarterPackCatalog } from './browserGrimoireSampler';
import { BrowserStarterPacks } from './browserStarterPacks';
import {
  getWebSynthPresetById,
  getWebSynthPresetCategories,
  getWebSynthPresets,
  resolveDefaultWebSynthPreset,
} from '../../shared/audio/webSynthPresets';
import { auditionWebSynthPreset } from './browserPolySynth';
import {
  getSurgeCategories,
  getSurgePresetById,
  getSurgePresets,
  isSurgeAvailable,
  isSurgePresetId,
  resolveDefaultSurgePreset,
  SURGE_INSTRUMENT_ID,
} from './browserSurgePresets';
import { auditionSurgePreset } from './browserSurgeSynth';
import {
  deleteUserSynthPreset,
  getLoadedWasmInstrumentSpecs,
  getOrderedCategoriesForInstrument,
  getAnySynthPresetById,
  isSimulacrumAvailable,
  isWasmInstrumentPresetId,
  listBrowserSynthEngines,
  listPresetsForInstrument,
  normalizeInstrumentAlias,
  renameUserSynthPreset,
  resolveDefaultBrowserSynthInstrumentId,
  resolveDefaultPresetForInstrument,
  saveUserSynthPreset,
  SIMULACRUM_INSTRUMENT_ID,
  toggleFavoriteSynthPreset,
  unwrapPlayablePresetId,
} from './browserWasmInstruments';
import { auditionWasmInstrumentPreset } from './browserWasmSynth';
import { computeDeckPhaseSnapshot, createBrowserDeckPhaseController } from './browserDeckPhase';
import { grimoireReady, initGrimoire, usesGrimoire } from './browserGrimoireControl';
import { syncActiveSceneChords, syncGeneratedContractChords } from './browserSceneChordsSync';
import { browserStorageKey, hasClerkAccount, initBrowserClerk, isVisitorPage, noteSignInAsked } from './browserClerkLoader';
import { copySignInLink, openSignInTab } from './browserSignInTab';
import { getBrowserSamplePackCache } from './browserSamplePackCache';
import { isOwnSoundPath, parseOwnSound } from '../../shared/audio/own-sounds';
import { buildLyriaChordTimeline } from '../../shared/audio/lyria-chord-timeline';
import { buildWav, encodeSamples, parseWavHeader, type WavFmt } from '../../shared/audio/loop-wav';
import { fitLoop } from '../../shared/audio/loop-fit';
import { BrowserOwnSamples } from './browserOwnSamples';
import { getBrowserUserSampleRoots, listBrowserAudioFiles } from './browserSampleRoots';
import { importAudioBytes, getLocalImportedBlobs } from './browserWavImport';
import {
  collectProjectAudioBlobs,
  hydrateProjectBlobsFromCloud,
  isValidBlobRef,
  uploadProjectBlobsToCloud,
  type ProjectAudioBlobRef,
} from './browserCloudBlobSync';
import { browserLoopEngine } from './browserLoopEngine';
import { BrowserAccountRequests, profileFailure, StudioApiError } from './browserAccountRequests';
import { createByteStore } from './browserByteStore';
import { BrowserSamples, keepAudio, SampleError, sweepAudio } from './browserSamples';
import { encodePluginErrorForIpc } from '../../shared/plugin-error-ipc';
import { buildSasplayZip, exportSasplayTrack } from './browserSasplayExport';
import { DESKTOP_PROJECT_MESSAGE, hasDesktopProjectName, isDesktopProject } from '../../shared/sasplay/desktop-project';
import { parseSasplayZip, restoreSasplayProject } from './browserSasplayImport';
import {
  beginFreezeOperation, endFreezeOperation, freezePlayRefusal, getFreezeOperationSnapshot, setFreezeOperationPush,
} from '../../shared/freeze/freeze-operation-state';
import type { FreezeOperationSnapshot } from '../../shared/types/freeze-operation.types';
import {
  beginProjectDocumentSave, configureProjectSaveProgressBroadcaster, type ProjectSaveProgressEvent,
} from '../../main/services/project-save-progress';
import { readSasplayMidi } from './browserSasplayMidi';
import { activeProjectKey as BROWSER_ACTIVE_PROJECT_KEY, BrowserProjectSession, changedInAnotherTab, openProjectId } from './browserProjectSession';
import { CLIP_EDITS, clipEditsInTurn, type ClipEdit } from './browserClipEdits';
import { refuseMissingCalls } from './webMissingCalls';
import { BrowserLostTakes } from './browserLostTakes';
import { holdUnplacedRecording, holdUnsavedRecording } from './browserUnplacedRecording';
import { tellWhenAnotherTabPlays } from './browserOtherPlayer';
import { dropNotesForRoom, holdLateEdit, keepLateEdits, watchPageLeaving } from './browserLateWrites';
import { showFxEditor } from './browserFxEditor';
import { BrowserMasterFxStore } from './browserMasterFx';
import {
  getBrowserAudioEngineStatus,
  getBrowserConnectionStatus,
  getBrowserSurgeStatus,
  setBrowserEngineProbe,
  subscribeBrowserConnectionStatus,
  subscribeBrowserSurgeStatus,
} from './browserConnectionStatus';
import {
  createSceneInBrowser as persistCreateScene,
  createTransitionSceneInBrowser as persistCreateTransitionScene,
  deleteProjectState as deleteBrowserProjectState,
  deleteScene as persistDeleteScene,
  duplicateScene as persistDuplicateScene,
  projectStateKey,
  activeSceneOf,
  loadProjectState as loadBrowserProjectState,
  performBrowserSaveProjectAs,
  saveProjectState as saveBrowserProjectState,
  SCENE_NOT_FOUND,
  saveSceneChordProgression as persistSaveSceneChordProgression,
  saveSceneContractPrompt as persistSceneContractPrompt,
  saveSceneExtractionAudit as persistSceneExtractionAudit,
  saveSceneGenre as persistSceneGenre,
  setPanelBus as persistPanelBus,
  setSceneLevel as persistSceneLevel,
  setSceneAnimations as persistSceneAnimations,
  setProjectBpm as persistProjectBpm,
  setSceneBars as persistSceneBars,
  setSceneName as persistSceneName,
  setSceneTimeSignature as persistSceneTimeSignature,
  STUDIO_PROJECT_FORMAT_VERSION,
  type ProjectOrigin,
} from './browserProjectPersistence';
import { buildSasseedContainer } from './sasseedContainer';
import { generateContractPromptViaGateway, type BrowserContractPromptParams } from './browserContractPrompt';
import { generateBrowserTransitionChords } from './browserTransitionContract';
import { browserBpmLockStatus, refusedTempo } from './browserBpmLock';
import { ALLOWED_SCENE_BARS } from '../../music-engine/services/transition-bars';
import { expandChordsToBeats } from '../../music-engine/services/contract-prompt-pure';
import { recordDiagnostic } from './browserDiagnostics';
import type { ArrangementDoc } from '@signalsandsorcery/arranger-contract';
import { fnv1aHash } from '../../shared/glyphs/glyph-compiler';
import { hashString } from '../../shared/transition/crossfade-meta';
import { getBrowserPluginStateStore, leftUnreadKey, pluginSnapshotKey, type HeldSceneTracks, type RemovedTrack, type BrowserPluginTrack } from './browserPluginState';
import { storageErrorWords, tellRefusedWrite } from './browserStoredRecords';
import { createBrowserArrangement, copyArrangement } from './browserArrangement';
import { BrowserAnchorMix, type AnchorMixRequest } from './browserAnchorMix';
import { renderTrackStem } from './browserFreezeRender';
import { BrowserAltGroups, type AltGroupStep } from './browserAltGroups';
import { BrowserRecorder } from './browserRecorder';
import { BrowserRecordingCalls, type RecordingScene } from './browserRecordingCalls';
import { BrowserTrackCopies } from './browserTrackCopies';
import { animateToolsOf } from '../../main/tools/animate-tool-handlers';
import { assembleGenerationContext } from '../../main/services/generation-context-service';
import type { PluginAppToolResult, TrackSoundNotice } from '../../shared/types/plugin-sdk.types';
import { newBrowserEntityId } from '../../shared/utils/browser-ids';
import { BrowserPluginPresets } from './browserPluginPresets';
import { runTransitionCall, TRANSITION_TOOLS } from '../../main/tools/lib/song-transition-calls';
import { EXPORT_TOOL, runExportTool, type ExportToolHost } from './browserExportTool';
import { exportSceneFile } from './browserSceneExport';
import type { SceneLevelWrite } from './browserSceneMatch';
import { animationsOnCopy, BrowserAnimate } from './browserAnimations';
import { animateToolScene, BrowserAppTools, type AppToolsHost } from './browserAppTools';
import { BrowserPanels } from './browserPanels';
import { BrowserSongLyrics } from './browserSongLyrics';
import { BrowserSongCalls, type ProjectDataStep, type SongCallsHost } from './browserSongCalls';
import { BrowserFreeze, type FreezeRenderEvent } from './browserFreeze';
import { BrowserTrackSound, soundFamily, type SoundStep } from './browserTrackSound';
import { BUS_FX_CALLS, type FxChainPlace, fxCall, refusedFxCall, TRACK_FX_CALLS } from './browserFxCalls';
import { availableWebFx, MAX_PANEL_FX, panelFxEntries, toPanelFxChain, type PanelFx } from './browserPanelFx';
import { sceneKicks } from './browserBusShape';
import { clipLoopBeats } from './browserGrimoireControl';
import { clipLength } from './browserLoopWindow';
import { normalizeMidiNotes } from './browserAudioEngine';
import { laneAtNewLength, toVolumeLane, volumeLaneFrom, type VolumeLanePoint } from '../../shared/sasplay/volume-lane';
import { duckFrom, motionWith, NO_DUCK, NO_MOTION, type MotionSettings } from '../../shared/sasplay/panel-shape';
import { clampSceneBars } from '../../shared/utils/bars-clamp';
import { NEUTRAL_BUS, toPanelBus, toSceneLevelDb, type BrowserPanelBus, type StereoDb } from './browserMixer';
import { createBrowserShimFallbacks } from './browserShimFallbacks';
import { RECORDER_WORKLET } from './browserWorklets';
import {
  barsToQn,
  barsToSeconds,
  DEFAULT_TIME_SIGNATURE,
  formatMeter,
  tryParseTimeSignature,
} from '../../shared/utils/time-signature';
import { normalizeLoopRange, type SceneLoopRange } from '../../shared/utils/scene-loop-range';
import { toErrorMessage } from '../../shared/utils/error-message';
import { isTempoInRange, tempoRangeMessage } from '../../shared/constants/tempo-range';
import { DEFAULT_ENGINE_BPM } from '../../shared/utils/bpm-clamp';
import { unsupportedOnWeb } from './unsupportedOnWeb';
import type { PluginMidiNote, PostProcessOptions } from '../../shared/types/plugin-sdk.types';
import { postProcessNotes } from '../../services/midi/post-processing/post-process-notes';
import { WEB_UNSUPPORTED_CALLS, answerUnbuiltPanelCall, missingTrackError } from './webPanelCalls';

// Browser-mode window.electronAPI shim for running sas-app/src/renderer outside Electron.
// Desktop-only namespaces are safe no-op/graceful stubs; auth, store, deck, projectBinding,
// pack, and gateway wire to Clerk (when present) and same-origin /v1/studio/* endpoints.

type Unsub = () => void;
const noopUnsub: Unsub = () => {};

const STORE_PREFIX = browserStorageKey('sas-');
const LEGACY_STORE_PREFIX = browserStorageKey('reaper-chat-');

function getGatewayBase(): string {
  const envUrl = (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_GATEWAY_URL;
  if (!envUrl || envUrl === 'same-origin') return '';
  return envUrl.replace(/\/+$/, '');
}

async function getAuthHeader(renew = false): Promise<Record<string, string>> {
  try {
    // A visitor's page has no token to wait for, and works while the sign-in service does not answer.
    const ready = initBrowserClerk();
    if (!isVisitorPage()) await ready;
    const win = window as unknown as { __SAS_CLERK_GET_TOKEN__?: (renew?: boolean) => Promise<string | null> };
    if (typeof win.__SAS_CLERK_GET_TOKEN__ === 'function') {
      const token = await win.__SAS_CLERK_GET_TOKEN__(renew);
      return token ? { Authorization: `Bearer ${token}` } : {};
    }
    const stored = localStorage.getItem(`${STORE_PREFIX}auth_token`);
    if (stored) return { Authorization: `Bearer ${JSON.parse(stored)}` };
  } catch {
    // Ignore storage/token errors in unauthenticated preview mode
  }
  return {};
}

const account = new BrowserAccountRequests(getAuthHeader);

async function gatewayFetch(path: string, init: RequestInit): Promise<Response> {
  const started = performance.now();
  try {
    const response = await fetch(`${getGatewayBase()}${path}`, init);
    if (!response.ok) recordDiagnostic('api_error', response.status);
    return response;
  } catch (error) {
    if (!init.signal?.aborted) recordDiagnostic('api_error', 0);
    throw error;
  } finally {
    recordDiagnostic('api_duration', performance.now() - started);
  }
}

async function studioFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const auth = await getAuthHeader();
  const res = await account.send(auth, (signIn) => gatewayFetch(path, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...signIn,
      ...(init?.headers ?? {}),
    },
  }));
  if (!res.ok) {
    if (res.status !== 401) {
      console.warn('[studio-shim]', {
        path,
        method: init?.method ?? 'GET',
        status: res.status,
      });
    }
    throw new StudioApiError(res.status, path);
  }
  return (await res.json()) as T;
}

/** To make, copy or name a song in the account. A window waits for it with Cancel switched off, so the wait has an end. */
async function askForSong(path: string, method: 'POST' | 'PATCH', title: string): Promise<StudioProjectDetail> {
  const signal = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(SONG_ANSWER_MS) : undefined;
  try {
    return await studioFetch<StudioProjectDetail>(path, { method, body: jsonToSend({ title }), ...(signal && { signal }) });
  } catch (error) {
    throw signal?.aborted ? Error('The service did not answer. Try again.') : error;
  }
}
const SONG_ANSWER_MS = 15_000;

interface StudioProjectMeta {
  id: string;
  user_id?: string;
  title?: string;
  name?: string;
  current_generation?: number;
  created_at?: string;
  updated_at?: string;
  updatedAt?: string;
}

interface StudioProjectDetail {
  meta?: StudioProjectMeta;
  project?: Record<string, unknown>;
  scenes?: Record<string, unknown>;
  mixer_graph?: Record<string, unknown>;
  // Flat fallbacks for older test mocks
  id?: string;
  projectId?: string;
  name?: string;
  title?: string;
}

const remoteProjectGenerations = new Map<string, number>();
const REMOTE_GENS_KEY = browserStorageKey('sas-remote-project-gens-v1');

function readPersistedRemoteGenerations(): Record<string, number> {
  try {
    const raw = localStorage.getItem(REMOTE_GENS_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!isRecordObject(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number' && Number.isInteger(v) && v >= 1) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function getLastSyncedGeneration(id: string): number | undefined {
  const persisted = readPersistedRemoteGenerations()[id];
  return remoteProjectGenerations.get(id) ?? persisted;
}

function isLocalOnlyProjectId(id: string): boolean {
  return id.startsWith('browser-') || id.startsWith('web-');
}

function isLocalOnlyProjectRecord(rec: Pick<BrowserProjectRecord, 'id' | 'origin'>): boolean {
  return isLocalOnlyProjectId(rec.id) || rec.origin === 'local';
}

function isLocalOnlyProject(id: string): boolean {
  if (isLocalOnlyProjectId(id)) return true;
  const rec = readLocalProjects().find((p) => p.id === id);
  return rec?.origin === 'local';
}

/** Marks a song that was open when the page started, and whose data was gone: what is stored since is a stand-in for the account's song. */
const standInKey = (id: string): string => browserStorageKey('sas-browser-stand-in') + '::' + id;

/** Why Save did not reach the account, and what the musician can do. The song is saved in this browser each time. */
const NOT_IN_ACCOUNT = {
  newer: 'Your account has a newer version of this song than the one that is open here, so it was not replaced. To keep both, use Save As.',
  missing: 'The data of this song was missing in this browser, so your account keeps the song as it was. Open it again from the list of songs to get it back.',
  signedOut: 'You are not signed in, so your account keeps the song as it was. Sign in, then save again.',
  unreached: 'Your account could not be reached, so it keeps the song as it was. Check your connection, then save again.',
  emptyCopy: 'The new song is in the list of your account, but its music could not be sent there. Check your connection, then save again.',
};
/** For a caller that cannot ask. */
const UNSAVED_HERE = 'Your account has a newer version of this song, and this browser has changes that were not saved to your account. Open the song from the list of songs to choose one.';
const whyNotInAccount = (error: unknown): string => (error instanceof StudioApiError && error.status === 409 ? NOT_IN_ACCOUNT.newer : NOT_IN_ACCOUNT.unreached);

/** A song of the account whose own data this browser does not have. Only the account can open it: from here it would be an empty one. */
const onlyInAccount = (id: string): boolean =>
  !isLocalOnlyProject(id) && (localStorage.getItem(projectStateKey(id)) === null || localStorage.getItem(standInKey(id)) !== null);

function recordRemoteGeneration(id: string, gen: unknown): void {
  if (typeof gen === 'number' && Number.isInteger(gen) && gen >= 1) {
    remoteProjectGenerations.set(id, gen);
    try {
      const all = readPersistedRemoteGenerations();
      all[id] = gen;
      localStorage.setItem(REMOTE_GENS_KEY, JSON.stringify(all));
    } catch {
      // Ignore storage quota errors for sync metadata
    }
  }
}

/** What each song was when it was last the same here and in the account. */
const PRINTS_KEY = browserStorageKey('sas-account-prints-v1');
type SongPrint = { music: string; arrangement: string };
/** The same for the same values, in whatever order an account or a browser keeps them. */
const printOf = (value: unknown): string => {
  const text = JSON.stringify(value, (_, one: unknown) => (isRecordObject(one) ? Object.fromEntries(Object.entries(one).sort(([a], [b]) => (a < b ? -1 : 1))) : one)) ?? '';
  return `${text.length}-${fnv1aHash(text)}-${hashString(text)}`;
};
/** What a musician makes in a song, as the account stores it. Not the scene that is open, and not the name, which is stored by itself. */
function songPrint({ project, scenes, mixer_graph: mixer }: StudioProjectDetail): SongPrint {
  const { tracks = [], kv = {} } = isRecordObject(mixer?.plugin_snapshot) ? mixer.plugin_snapshot : {};
  return {
    music: printOf([project?.bpm ?? null, scenes?.scenes ?? {}, tracks, kv]),
    arrangement: scenes?.arrangement_edited === true ? printOf(scenes.arrangement) : '',
  };
}
function readSongPrints(): Record<string, SongPrint> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(PRINTS_KEY) ?? '{}');
    return isRecordObject(stored) ? stored as Record<string, SongPrint> : {};
  } catch {
    return {};
  }
}
function writeSongPrint(id: string, print: SongPrint | null): void {
  const others = readSongPrints();
  delete others[id];
  try {
    localStorage.setItem(PRINTS_KEY, JSON.stringify(print ? { ...others, [id]: print } : others));
  } catch {
    // Without it Lab asks once more than it had to.
  }
}
/** Everything of a stored song that the account has too. Null: it cannot be read. */
function storedSongPrint(id: string): SongPrint | null {
  try {
    const { tracks = [], kv = {} } = JSON.parse(localStorage.getItem(pluginSnapshotKey(id)) ?? '{}') as { tracks?: BrowserPluginTrack[]; kv?: Record<string, unknown> };
    return songPrint(buildRemoteCommitBody(id, 1, '', undefined, { tracks, kv }));
  } catch {
    return null;
  }
}
const samePrint = (a: SongPrint | null | undefined, b: SongPrint | null | undefined): boolean => !!a && !!b && a.music === b.music && a.arrangement === b.arrangement;

function forgetRemoteGeneration(id: string): void {
  writeSongPrint(id, null);
  remoteProjectGenerations.delete(id);
  try {
    const all = readPersistedRemoteGenerations();
    if (id in all) {
      delete all[id];
      localStorage.setItem(REMOTE_GENS_KEY, JSON.stringify(all));
    }
  } catch {
    // Ignore storage errors
  }
}

/** The list only says which version the account has, not that this browser has it too. */
function mapRemoteProjectMeta(raw: StudioProjectMeta): BrowserProjectRecord {
  return {
    id: raw.id,
    name: (raw.title ?? raw.name ?? 'Untitled Lab Project').trim() || 'Untitled Lab Project',
    kind: 'core',
    origin: 'cloud',
    formatVersion: STUDIO_PROJECT_FORMAT_VERSION,
    updatedAt: raw.updated_at ?? raw.updatedAt ?? raw.created_at ?? new Date().toISOString(),
  };
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function buildRemoteCommitBody(
  pid: string,
  expectedGeneration: number,
  summary: string,
  overrideBpm?: number,
  pluginSnapshot?: { tracks: BrowserPluginTrack[]; kv: Record<string, unknown> },
  audioBlobs?: readonly ProjectAudioBlobRef[],
): Record<string, unknown> {
  const snap = loadBrowserProjectState(pid);
  const activeProject = readLocalProjects().find((p) => p.id === pid);
  const title = cutText(activeProject?.name ?? 'Untitled Lab Project', 200) || 'Untitled Lab Project';
  const bpm = typeof overrideBpm === 'number' && Number.isFinite(overrideBpm) ? overrideBpm : snap.bpm;
  return {
    expected_generation: expectedGeneration,
    summary: summary.slice(0, 500),
    project: {
      title,
      bpm,
      formatVersion: STUDIO_PROJECT_FORMAT_VERSION,
      origin: 'web',
    },
    scenes: {
      active_scene_id: snap.activeSceneId ?? null, scenes: snap.scenes ?? {},
      arrangement: snap.arrangement ?? null, arrangement_edited: snap.arrangementEdited === true,
    },
    mixer_graph: {
      master: { eq_cutoff_hz: 20000, delay_mix: 0.0, gain: 1.0 },
      tracks: [],
      ...(pluginSnapshot ? { plugin_snapshot: pluginSnapshot } : {}),
      ...(audioBlobs && audioBlobs.length > 0 ? { audio_blobs: audioBlobs } : {}),
    },
  };
}

function extractRemoteHydration(detail: StudioProjectDetail, projectId: string): {
  state: ReturnType<typeof loadBrowserProjectState> | null;
  pluginSnapshot: { tracks: BrowserPluginTrack[]; kv: Record<string, unknown> } | null;
  formatVersion: number;
  audioBlobs: ProjectAudioBlobRef[];
} {
  const rawScenesBlock = isRecordObject(detail.scenes) ? detail.scenes : null;
  const rawScenes = rawScenesBlock && isRecordObject(rawScenesBlock.scenes) ? rawScenesBlock.scenes : null;
  const hasScenes = rawScenes !== null && Object.keys(rawScenes).length > 0;
  const rawProject = isRecordObject(detail.project) ? detail.project : null;
  const rawBpm = rawProject && typeof rawProject.bpm === 'number' && Number.isFinite(rawProject.bpm) ? rawProject.bpm : undefined;
  const rawFormatVersion =
    rawProject && typeof rawProject.formatVersion === 'number' && Number.isInteger(rawProject.formatVersion) && rawProject.formatVersion >= 1
      ? rawProject.formatVersion
      : STUDIO_PROJECT_FORMAT_VERSION;
  const rawActiveSceneId =
    rawScenesBlock && typeof rawScenesBlock.active_scene_id === 'string' && rawScenesBlock.active_scene_id.trim()
      ? rawScenesBlock.active_scene_id
      : null;

  const rawMixer = isRecordObject(detail.mixer_graph) ? detail.mixer_graph : null;
  const rawSnap = rawMixer && isRecordObject(rawMixer.plugin_snapshot) ? rawMixer.plugin_snapshot : null;
  const pluginSnapshot =
    rawSnap && Array.isArray(rawSnap.tracks) && isRecordObject(rawSnap.kv)
      ? { tracks: rawSnap.tracks as BrowserPluginTrack[], kv: rawSnap.kv }
      : null;

  const declaredBlobs = rawMixer && Array.isArray(rawMixer.audio_blobs)
    ? rawMixer.audio_blobs.filter(isValidBlobRef)
    : [];
  const referencedBlobs = pluginSnapshot ? collectProjectAudioBlobs(pluginSnapshot.tracks) : [];
  const blobMap = new Map<string, ProjectAudioBlobRef>();
  for (const ref of [...declaredBlobs, ...referencedBlobs]) {
    if (!blobMap.has(ref.sha256)) blobMap.set(ref.sha256, ref);
  }

  const state = hasScenes
    ? {
        projectId,
        formatVersion: rawFormatVersion,
        origin: 'cloud' as const,
        ...(rawBpm !== undefined ? { bpm: rawBpm } : {}),
        activeSceneId: rawActiveSceneId && Object.hasOwn(rawScenes!, rawActiveSceneId)
          ? rawActiveSceneId
          : Object.keys(rawScenes!)[0] ?? null,
        scenes: rawScenes as ReturnType<typeof loadBrowserProjectState>['scenes'],
        // A version from before the account had the arrangement says nothing about it: then the one that is here stays.
        ...(rawScenesBlock && 'arrangement_edited' in rawScenesBlock
          ? isRecordObject(rawScenesBlock.arrangement) && rawScenesBlock.arrangement.projectId === projectId
            ? { arrangement: rawScenesBlock.arrangement as unknown as ArrangementDoc, arrangementEdited: rawScenesBlock.arrangement_edited === true }
            : {}
          : (({ arrangement, arrangementEdited }) => ({ arrangement, arrangementEdited }))(loadBrowserProjectState(projectId))),
        updatedAt: detail.meta?.updated_at ?? new Date().toISOString(),
      }
    : null;
  return { state, pluginSnapshot, formatVersion: rawFormatVersion, audioBlobs: Array.from(blobMap.values()) };
}

function createBrowserStore() {
  return {
    get: async (key: string) => {
      try {
        if (key === 'setupComplete') return true;
        let value = localStorage.getItem(`${STORE_PREFIX}${key}`);
        if (value === null) {
          value = localStorage.getItem(`${LEGACY_STORE_PREFIX}${key}`);
          if (value !== null) {
            localStorage.setItem(`${STORE_PREFIX}${key}`, value);
            localStorage.removeItem(`${LEGACY_STORE_PREFIX}${key}`);
          }
        }
        return value ? JSON.parse(value) : null;
      } catch {
        return null;
      }
    },
    set: async (key: string, value: unknown) => {
      try {
        localStorage.setItem(`${STORE_PREFIX}${key}`, JSON.stringify(value));
      } catch (error) {
        const words = storageErrorWords(error);
        tellRefusedWrite(words);
        throw new Error(words);
      }
    },
    delete: async (key: string) => {
      try {
        localStorage.removeItem(`${STORE_PREFIX}${key}`);
        localStorage.removeItem(`${LEGACY_STORE_PREFIX}${key}`);
      } catch {
        // Ignore storage errors
      }
    },
    clear: async () => {
      try {
        const toRemove: string[] = [];
        for (let i = 0; i < localStorage.length; i += 1) {
          const k = localStorage.key(i);
          const prefix = [STORE_PREFIX, LEGACY_STORE_PREFIX].find((start) => k?.startsWith(start));
          // A setting's name is one word. The songs, their tracks and their sounds share the prefix (`browser-projects`,
          // `web-plugin-state-v1`): a reset of the settings leaves them, as Desktop's does.
          if (k && prefix && /^\w+$/.test(k.slice(prefix.length))) toRemove.push(k);
        }
        for (const k of toRemove) {
          localStorage.removeItem(k);
        }
      } catch {
        // Ignore storage errors
      }
    },
  };
}

export interface BrowserSceneQueueState {
  playing: boolean;
  activeSceneId: string | null;
  playingSceneId: string | null;
  queuedSceneId: string | null;
}

interface BrowserSceneQueueController {
  snapshot(): BrowserSceneQueueState;
  getPlayingSceneId(): string | null;
  getQueuedSceneId(): string | null;
  effectiveSceneId(): string | null;
  subscribe(cb: (state: BrowserSceneQueueState) => void): Unsub;
  emit(): void;
  onPlayStart(activeSceneId: string | null): void;
  onQueue(playingId: string | null, targetId: string, state: ReturnType<typeof loadBrowserProjectState>): void;
  cancelQueue(): void;
  onBoundary(): void;
  onStop(): void;
  onSceneDeleted(deletedId: string, nextActiveId: string | null): void;
  bindPhaseBars(fn: (bars: number) => void): void;
}

function createBrowserDeck(
  session: BrowserProjectSession,
  setTempo: (bpm: number, undoStep?: string) => Promise<{ success: boolean }>,
  beforePlay: () => void,
  setSceneLength: (sceneId: string, bars: number) => Promise<{ success: boolean; error?: string }>,
  projectOpened: () => Promise<void> | null,
  sceneQueue: BrowserSceneQueueController,
) {
  const audio = getBrowserAudioEngine();
  /** The newest Play or Stop. A Play that waits for a project gives way to it. */
  let turn = 0;
  const read = () => loadBrowserProjectState(session.id());
  const phaseController = createBrowserDeckPhaseController(audio);
  sceneQueue.bindPhaseBars((bars) => phaseController.setLoopBars(bars));
  // While playing, the playhead tracks the scene actually being heard (not a queued target).
  phaseController.readLoopBarsFrom(() => {
    const { activeSceneId, scenes } = read();
    const sid = sceneQueue.effectiveSceneId() ?? activeSceneId;
    return sid ? scenes[sid]?.bars : null;
  });
  return {
    addTrack: async (trackId: string, deckId: string) => ({ success: true, trackId, deckId }),
    getBpmLockStatus: async () => {
      const bpm = audio.getState().bpm;
      const lockStatus = browserBpmLockStatus(read(), bpm);
      return { success: true, lockStatus, locked: lockStatus.isLocked, bpm };
    },
    getPhase: async () => {
      const st = audio.getState();
      const { activeSceneId, scenes } = read();
      const sid = sceneQueue.effectiveSceneId() ?? activeSceneId;
      const loopBars = (sid && scenes[sid]?.bars) || 4;
      const { phase, currentBar, currentBeat } = computeDeckPhaseSnapshot({ ...st, deckId: 'loop-a', loopBars });
      const loopCount = Math.floor(st.positionBeats / (loopBars * st.beatsPerBar));
      return { success: true, data: { phase, currentBar, currentBeat, loopCount }, playing: st.playing };
    },
    getSceneQueue: async () => sceneQueue.snapshot(),
    getState: async (deckId: string) => {
      const st = audio.getState();
      const { activeSceneId, scenes } = read();
      const sid = sceneQueue.effectiveSceneId() ?? activeSceneId;
      return {
        success: true,
        deck: {
          id: deckId,
          playing: st.playing,
          bpm: st.bpm,
          activeSceneId,
          loopBars: (sid && scenes[sid]?.bars) || 4,
        },
      };
    },
    list: async () => ({ decks: [] }),
    mute: async () => audio.setMuted(true),
    unmute: async () => audio.setMuted(false),
    onLoopBoundary: (cb: (data: { deckId: string; loopCount: number; boundaryTime: number }) => void): Unsub =>
      audio.onLoopWrapped(({ loop, at }) => cb({ deckId: 'loop-a', loopCount: loop, boundaryTime: at })),
    onPhaseUpdate: (cb: (p: unknown) => void): Unsub => phaseController.onPhaseUpdate(cb),
    onSceneQueueChanged: (cb: (state: BrowserSceneQueueState) => void): Unsub => sceneQueue.subscribe(cb),
    play: async (deckId?: string) => {
      if (typeof deckId === 'string') {
        phaseController.setActiveDeckId(deckId);
      }
      const mine = ++turn;
      const opening = projectOpened();
      if (opening) {
        // A browser lets sound start only near the click.
        void audio.resume();
        await opening;
        if (mine !== turn) return { success: false, state: 'cancelled' };
      }
      const refusal = freezePlayRefusal();
      if (refusal) return { success: false, error: refusal.message, code: refusal.code };
      beforePlay();
      sceneQueue.onPlayStart(read().activeSceneId);
      const result = await audio.play();
      if (result.success) sceneQueue.emit();
      else sceneQueue.onStop();
      return result;
    },
    stop: async (deckId?: string) => {
      if (typeof deckId === 'string') {
        phaseController.setActiveDeckId(deckId);
      }
      turn++;
      const res = audio.stop();
      sceneQueue.onStop();
      return res;
    },
    stopAll: async () => {
      turn++;
      beforePlay();
      const res = audio.stop();
      sceneQueue.onStop();
      return res;
    },
    releaseAudioFocus: async () => {
      audio.suspendIdle();
      return { success: true };
    },
    pause: async () => {
      turn++;
      const res = audio.pause();
      sceneQueue.onStop();
      return res;
    },
    setActiveScene: async (deckIdOrSceneId: string, contentId?: string) => {
      // Canonical preload signature: setActiveScene(deckId, contentId, contentType?, trigger?)
      const hasDeckArg = typeof contentId === 'string' && contentId.length > 0;
      const sceneId = hasDeckArg ? contentId : deckIdOrSceneId;
      if (hasDeckArg && typeof deckIdOrSceneId === 'string') {
        phaseController.setActiveDeckId(deckIdOrSceneId);
      }
      const next = read();
      if (!Object.hasOwn(next.scenes, sceneId)) return { success: false, error: SCENE_NOT_FOUND };
      // DeckContext sends a trailing, debounced projection. Replaying it as
      // an edit can revert a newer project selection and stop the Arranger.
      if (next.activeSceneId !== sceneId) {
        return { success: false, error: 'Scene is no longer selected in the project' };
      }
      const effectiveId = sceneQueue.effectiveSceneId() ?? sceneId;
      phaseController.setLoopBars(next.scenes[effectiveId]?.bars ?? 4);
      return { success: true, sceneId };
    },
    setBPM: async (_deckId: string, bpm: number) => setTempo(bpm),
    setGlobalBPM: async (bpm: number, undoStep?: string) => setTempo(bpm, undoStep),
    setLoopBars: async (deckIdOrBars: string | number, maybeBars?: number) => {
      const bars = typeof maybeBars === 'number' ? maybeBars : Number(deckIdOrBars);
      const state = read();
      const sid = state.activeSceneId;
      if (!sid || !state.scenes[sid] || !Number.isInteger(bars) || bars < 1) {
        return { success: false, error: 'Invalid scene or bar count' };
      }
      if (state.scenes[sid].bars !== bars) {
        const saved = await setSceneLength(sid, bars);
        if (!saved.success) return saved;
      }
      const committed = read().scenes[sid]?.bars;
      if (!committed) return { success: false, error: 'Missing scene' };
      phaseController.setLoopBars(committed);
      return { success: true, bars: committed };
    },
    setOutputDevice: unsupportedDesktopTool,
  };
}

const BROWSER_PROJECTS_KEY = `${STORE_PREFIX}browser-projects`;

interface BrowserProjectRecord {
  id: string;
  name: string;
  kind: 'core';
  origin?: ProjectOrigin;
  formatVersion?: number;
  updatedAt: string;
  fileName?: string;
}

function normalizeProjectRecord(rec: BrowserProjectRecord): BrowserProjectRecord {
  return {
    ...rec,
    origin: isLocalOnlyProjectId(rec.id) ? 'local' : (rec.origin ?? 'cloud'),
    formatVersion: rec.formatVersion ?? STUDIO_PROJECT_FORMAT_VERSION,
  };
}

function checkedProjects(): BrowserProjectRecord[] {
  const raw = localStorage.getItem(BROWSER_PROJECTS_KEY);
  if (raw === null) return [];
  const rows: unknown = JSON.parse(raw);
  const ids = new Set<string>();
  if (!Array.isArray(rows) || rows.some(row => {
    if (!row || typeof row.id !== 'string' || !row.id.trim() || typeof row.name !== 'string' || ids.has(row.id)) return true;
    ids.add(row.id);
    return false;
  })) throw Error('Invalid project list. Existing projects were left untouched.');
  return rows;
}

function availableId(prefix: string, requested?: string): string {
  const ids = new Set(checkedProjects().map(p => p.id));
  ids.add(readActiveProjectId() || 'browser-default');
  for (let i = 0; i < 8; i++) {
    const id = requested && i === 0 ? requested : prefix + '-' + crypto.randomUUID();
    if (!ids.has(id) && localStorage.getItem(projectStateKey(id)) === null &&
      localStorage.getItem(pluginSnapshotKey(id)) === null) return id;
  }
  throw Error('The song could not be made. Try again.');
}

function readLocalProjects(): BrowserProjectRecord[] {
  try {
    return checkedProjects();
  } catch {
    return [];
  }
}

/** The song read last and its timing: an edit finds the song as the one before left it, and a long one takes a moment to parse. */
let timed: { text: string; timing: string } | null = null;

/** What a render depends on besides its own track: the song's tempo, and each scene's length and meter. */
function timingOf(projectId: string): string {
  try {
    const text = localStorage.getItem(projectStateKey(projectId)) ?? '{}';
    if (timed?.text === text) return timed.timing;
    const { bpm, scenes } = JSON.parse(text) as { bpm?: number; scenes?: Record<string, { bars?: number; timeSignature?: string }> };
    const timing = JSON.stringify([bpm, Object.entries(scenes ?? {}).map(([id, { bars, timeSignature }]) => [id, bars, timeSignature])]);
    timed = { text, timing };
    return timing;
  } catch { return ''; }
}

/** Another tab made, renamed or deleted a song. The browser tells the other tabs only; a song that is merely saved again changes no list. */
function onSongListChanged(cb: () => void): Unsub {
  const names = (list: string | null): string => {
    try { return JSON.stringify((JSON.parse(list ?? '[]') as BrowserProjectRecord[]).map(({ id, name }) => [id, name])); } catch { return ''; }
  };
  const heard = ({ key, oldValue, newValue }: StorageEvent): void => {
    if (key === BROWSER_PROJECTS_KEY && names(oldValue) !== names(newValue)) cb();
  };
  window.addEventListener('storage', heard);
  return () => window.removeEventListener('storage', heard);
}

/** Nobody has made a song in this browser yet. A list that cannot be read, or that somebody has emptied, is something else. */
function nothingHere(): boolean {
  try {
    return localStorage.getItem(BROWSER_PROJECTS_KEY) === null && localStorage.getItem(BROWSER_ACTIVE_PROJECT_KEY) === null;
  } catch {
    return false;
  }
}

function writeLocalProjects(projects: BrowserProjectRecord[]): { ok: boolean; error?: string } {
  try {
    localStorage.setItem(BROWSER_PROJECTS_KEY, JSON.stringify(projects));
    return { ok: true };
  } catch (err) {
    return { ok: false, error: storageErrorWords(err) };
  }
}

function readActiveProjectId(): string | null {
  try {
    return localStorage.getItem(BROWSER_ACTIVE_PROJECT_KEY);
  } catch {
    return null;
  }
}

/**
 * The project as the page reads it, with a first scene if it has none. `bpm` is the tempo of a project that has
 * none stored. A caller that opens or creates a project passes `DEFAULT_ENGINE_BPM`, so a new project starts at
 * 120 as on Desktop, whatever was playing before; a caller that reads the open project passes the engine's tempo.
 */
function ensureDefaultBrowserScene(projectId: string, bpm: number, initialize = false) {
  const pid = projectId || 'default';
  const existing = loadBrowserProjectState(pid);
  const sceneKeys = Object.keys(existing.scenes);
  let state = existing;
  if (sceneKeys.length === 0) {
    const defaultId = 'scene-1';
    const isStarter = pid === 'browser-default';
    state = {
      ...existing,
      projectId: pid,
      bpm: existing.bpm ?? bpm,
      beatsPerBar: existing.beatsPerBar ?? 4,
      activeSceneId: defaultId,
      scenes: {
        [defaultId]: {
          id: defaultId,
          name: 'Scene 1',
          ...(isStarter
            ? {
                genre: 'Electronic',
                contractPrompt: 'Starter groove in C major',
              }
            : {}),
          key: { tonic: 'C', mode: 'major' },
          chords: expandChordsToBeats(['C:maj', 'A:min', 'F:maj', 'G:maj'], 4, 4),
          bars: 4,
          timeSignature: '4/4',
          updatedAt: new Date().toISOString(),
        },
      },
      updatedAt: new Date().toISOString(),
    };
    if (initialize) saveBrowserProjectState(state);
  } else if (!state.activeSceneId || !state.scenes[state.activeSceneId]) {
    state = {
      ...state,
      activeSceneId: sceneKeys[0],
      updatedAt: new Date().toISOString(),
    };
    if (initialize) saveBrowserProjectState(state);
  }
  const scenes = Object.values(state.scenes).map((sc, idx) => {
    const isStarter = pid === 'browser-default';
    const genre = sc.genre ?? (isStarter ? 'Electronic' : null);
    const contractPrompt = sc.contractPrompt ?? (isStarter ? 'Starter groove in C major' : null);
    const bars = sc.bars ?? 4;
    const ts = sc.timeSignature ?? '4/4';
    const beatsPerBar = tryParseTimeSignature(ts)?.slotsPerBar ?? 4;
    const baseChords =
      Array.isArray(sc.chords)
        ? [...sc.chords]
        : ['C:maj', 'A:min', 'F:maj', 'G:maj'];
    const chords =
      baseChords.length === 0 || baseChords.length === bars * beatsPerBar
        ? baseChords
        : expandChordsToBeats(baseChords, bars, beatsPerBar);
    const chordProgression = {
      key: sc.key
        ? { tonic: sc.key.tonic, mode: sc.key.mode as 'major' | 'minor' }
        : { tonic: 'C', mode: 'major' as const },
      chords,
      barsPerChord: 1,
      locked: false,
      seed: 12345,
    };
    return {
    id: sc.id,
    name: sc.name ?? `Scene ${idx + 1}`,
    displayName: sc.name ?? `Scene ${idx + 1}`,
    display_name: sc.name ?? `Scene ${idx + 1}`,
    position: idx,
    color: sc.color ?? '#3B82F6',
    bars: sc.bars ?? 4,
    length_bars: sc.bars ?? 4,
    startBar: 1,
    start_bar: 1,
    timeSignature: sc.timeSignature ?? '4/4',
    time_signature: sc.timeSignature ?? '4/4',
    genre,
    contractPrompt,
    contract_prompt: contractPrompt,
    chordProgression,
    chord_progression: chordProgression,
    engineFolderId: null,
    engine_folder_id: null,
    collapsed: false,
    frozen: Boolean(sc.frozen),
    sceneType: sc.sceneType ?? 'scene',
    scene_type: sc.sceneType ?? 'scene',
    transitionFromSceneId: sc.transitionFromSceneId ?? null,
    transition_from_scene_id: sc.transitionFromSceneId ?? null,
    transitionToSceneId: sc.transitionToSceneId ?? null,
    transition_to_scene_id: sc.transitionToSceneId ?? null,
    createdAt: sc.updatedAt,
    created_at: sc.updatedAt,
  };
  });
  const activeSceneId = state.activeSceneId ?? scenes[0]?.id ?? 'scene-1';
  const localRec = readLocalProjects().find((p) => p.id === pid);
  const activeScene = scenes.find((s) => s.id === activeSceneId) ?? scenes[0];
  const tracks = getBrowserPluginStateStore().listAllTracks();
  const project = {
    id: pid,
    name: localRec?.name ?? 'Untitled Lab Project',
    tempo: state.bpm ?? bpm,
    activeSceneId,
    active_scene_id: activeSceneId,
    scenes,
    tracks,
    currentLoop: {
      id: 'default-loop',
      name: 'Loop 1',
      bars: activeScene?.bars ?? 4,
      startBar: 1,
      chordProgression: activeScene?.chordProgression ?? {
        key: { tonic: 'C', mode: 'major' as const },
        chords: expandChordsToBeats(['C:maj', 'A:min', 'F:maj', 'G:maj'], 4, 4),
        barsPerChord: 1,
        locked: false,
        seed: 12345,
      },
      tracks: tracks.filter(track => track.sceneId === activeSceneId),
    },
  };
  return { project, scenes, activeSceneId };
}

function onBrowserProjectLoaded(cb?: (payload: unknown) => void): Unsub {
  if (typeof cb !== 'function' || typeof window === 'undefined') return noopUnsub;
  const handler = (ev: Event): void => cb((ev as CustomEvent).detail);
  window.addEventListener('newProjectSceneData', handler);
  return () => window.removeEventListener('newProjectSceneData', handler);
}

function emitNewProjectSceneData(
  projectId: string,
  scene: {
    id: string;
    name: string;
    position: number;
    color: string;
    bars: number;
    chordProgression?: {
      key: { tonic: string; mode: string };
      chords: string[];
      barsPerChord?: number;
      locked?: boolean;
      seed?: number;
    };
  },
) {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function' || typeof CustomEvent !== 'function') {
    return;
  }
  const cp = scene.chordProgression;
  const chord_progression =
    cp && Array.isArray(cp.chords) && cp.chords.length > 0
      ? {
          key: { tonic: cp.key.tonic, mode: cp.key.mode },
          chords: cp.chords.map((chord, position) => {
            const [root, quality] = String(chord).split(':');
            return { root: root || 'C', quality: quality ?? 'maj', position };
          }),
          barsPerChord: cp.barsPerChord ?? 1,
          locked: Boolean(cp.locked),
          seed: cp.seed ?? 12345,
        }
      : null;
  try {
    window.dispatchEvent(
      new CustomEvent('newProjectSceneData', {
        detail: {
          projectId,
          activeSceneId: scene.id,
          scene: {
            id: scene.id,
            name: scene.name,
            position: scene.position,
            color: scene.color,
            chord_progression,
            length_bars: scene.bars,
            start_bar: 1,
            engine_folder_id: null,
            collapsed: false,
          },
        },
      }),
    );
  } catch {
    // Ignore event dispatch errors in headless/non-DOM environments
  }
}

function writeActiveProjectId(id: string | null): { ok: boolean; error?: string } {
  try {
    if (id === null) localStorage.removeItem(BROWSER_ACTIVE_PROJECT_KEY);
    else localStorage.setItem(BROWSER_ACTIVE_PROJECT_KEY, id);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: storageErrorWords(err) };
  }
}

function emitProjectSwitched(projectId: string, projectName: string): void {
  try {
    if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function' || typeof CustomEvent !== 'function') {
      return;
    }
    window.dispatchEvent(new CustomEvent('sas:project-switched', { detail: { projectId, projectName } }));
  } catch {
    // Ignore event dispatch errors in headless/non-DOM environments
  }
}

let previewTold = false;
/** Once a page: a part made without an account is not what the musician described. */
function tellPreview(): void {
  if (previewTold) return;
  previewTold = true;
  window.dispatchEvent(new CustomEvent('sas:plugin-toast', {
    detail: { pluginId: 'studio', type: 'info', title: 'A preview', message: 'These notes are an example. Sign in, and the AI writes the part you describe. Your song comes with you.' },
  }));
}

function emitOpenErrorToast(message: string): void {
  try {
    if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function' || typeof CustomEvent !== 'function') {
      return;
    }
    window.dispatchEvent(
      new CustomEvent('sas:plugin-toast', {
        detail: { pluginId: 'studio', type: 'error', title: 'Could not open the song', message },
      }),
    );
  } catch {
    // Ignore event dispatch errors in headless/non-DOM environments
  }
}

interface PickedProjectFile {
  canceled: boolean;
  fileName?: string;
  /** Absent when the browser could not read the file. */
  bytes?: Uint8Array;
}

function pickLocalProjectFile(): Promise<PickedProjectFile> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.sasplay';
    input.style.display = 'none';
    let settled = false;
    const done = (res: PickedProjectFile) => {
      if (settled) return;
      settled = true;
      input.remove();
      resolve(res);
    };
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      if (!file) {
        done({ canceled: true });
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const buf = reader.result instanceof ArrayBuffer ? new Uint8Array(reader.result) : new Uint8Array(0);
        done({ canceled: false, fileName: file.name, bytes: buf });
      };
      reader.onerror = () => done({ canceled: false, fileName: file.name });
      reader.readAsArrayBuffer(file);
    });
    input.addEventListener('cancel', () => done({ canceled: true }));
    document.body.appendChild(input);
    input.click();
  });
}

/** What the AI service is being asked, by the name the panel gave it: Stop cuts that request off. */
const asking = new Map<string, AbortController>();
async function stoppable<T>(options: unknown, ask: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const id = String((options as { generationId?: unknown } | undefined)?.generationId ?? crypto.randomUUID());
  const request = new AbortController();
  asking.set(id, request);
  try {
    return await ask(request.signal);
  } finally {
    asking.delete(id);
  }
}

async function callGatewayJson(
  path: string,
  body?: Record<string, unknown>,
  method: 'GET' | 'POST' = body ? 'POST' : 'GET',
  signal?: AbortSignal,
): Promise<{
  success: boolean;
  data?: unknown;
  error?: string;
  status?: number;
  errorCategory?: 'no_token' | 'auth' | 'quota' | 'network';
}> {
  const hdr = await getAuthHeader();
  if (!hdr.Authorization) {
    return {
      success: false,
      error: 'Please sign in to use Signals & Sorcery AI features.',
      status: 401,
      errorCategory: 'no_token',
    };
  }
  try {
    const res = await account.send(hdr, (signIn) => gatewayFetch(path, {
      method,
      ...(signal ? { signal } : {}),
      headers: {
        'Content-Type': 'application/json',
        ...signIn,
      },
      ...(body !== undefined ? { body: jsonToSend(body) } : {}),
    }));
    if (res.status === 429) {
      return {
        success: false,
        error: await account.tellLimited(res) ?? 'Daily usage limit reached. Please wait for reset or upgrade your plan.',
        status: 429,
        errorCategory: 'quota',
      };
    }
    if (res.status === 401 || res.status === 403) {
      if (res.status === 401) account.tellExpired();
      return {
        success: false,
        error: 'Your session expired. Please sign in again.',
        status: res.status,
        errorCategory: 'auth',
      };
    }
    if (!res.ok) {
      return {
        success: false,
        error: 'The AI service had a problem, so nothing was made. Wait a moment, then try again.',
        status: res.status,
        errorCategory: 'network',
      };
    }
    const data = await res.json();
    return { success: true, data };
  } catch {
    return {
      success: false,
      error: 'The AI service cannot be reached. Check the internet connection, then try again.',
      errorCategory: 'network',
    };
  }
}

// Read requests and musical generation never hold the storage lock.
const pluginEdits = new Set([
  'addTrack', 'createTrack', 'removeTrack', 'deleteTrack', 'updateTrack', 'setTrackMix',
  'setTrackMute', 'setTrackSolo', 'setTrackVolume', 'setTrackPan', 'setTrackName', 'setTrackRole',
  'duplicateTrack', 'reorderTracks', 'clearMidi', 'shufflePreset', 'setTrackDrumKit',
  'setTrackInstrumentSampler', 'save', 'delete', 'setSceneData', 'deleteSceneData', 'settings.set',
]);

/** Plug-in host edits after which a panel must list its tracks again: the track list, or what a row shows. */
const trackListEdits = new Set([
  'addTrack', 'createTrack', 'duplicateTrack', 'removeTrack', 'deleteTrack', 'updateTrack', 'setTrackMix',
  'setTrackName', 'setTrackRole', 'setTrackVolume', 'setTrackPan', 'shufflePreset', 'setTrackDrumKit',
  'setTrackInstrumentSampler', 'clearMidi',
]);

/**
 * The page API takes no id from the caller when it creates a track, as on Desktop: the store mints the id and the
 * reply carries it. Returns the call's arguments without `id` and `dbId`.
 */
function withoutCallerIds(args: unknown[]): unknown[] {
  const [options, ...rest] = args;
  if (typeof options !== 'object' || options === null) return args;
  const kept: Record<string, unknown> = { ...(options as Record<string, unknown>) };
  delete kept.id;
  delete kept.dbId;
  return [kept, ...rest];
}

/** False for a refusal (`false`, `{ success: false }`, `{ ok: false }`): a refused edit changed nothing and sends nothing. */
function succeeded(result: unknown): boolean {
  if (result === false) return false;
  if (typeof result !== 'object' || result === null) return true;
  const answer = result as { success?: unknown; ok?: unknown };
  return answer.success !== false && answer.ok !== false;
}

/** The panel bus calls Web answers. A panel's bus is its part of the scene: a level, a mute, a solo and a meter. */
const BUS_CALLS: ReadonlySet<string> = new Set([
  'getPanelBusState', 'getPanelBusLevels', 'setPanelBusVolume', 'setPanelBusMute', 'setPanelBusSolo', 'disengagePanelBus',
  'getPanelBusSidechain', 'setPanelBusSidechain', 'getPanelBusMotion', 'setPanelBusMotion',
  ...BUS_FX_CALLS.keys(),
]);
/** The effect calls of one track that Web answers. */
const TRACK_FX: ReadonlySet<string> = new Set(['setTrackVolumeAutomation', 'getTrackExternalFx', 'copyTrackFxFrom', ...TRACK_FX_CALLS.keys()]);
/** Quick changes of one fader without a named step join, as on Desktop. */
const FADER_DRAG_MS = 1000;
const BUS_LABELS: Readonly<Record<string, string>> = {
  setPanelBusVolume: 'Change panel volume', setPanelBusMute: 'Mute panel', setPanelBusSolo: 'Solo panel',
  setPanelBusSidechain: 'Change panel ducking', setPanelBusMotion: 'Change panel Motion',
};

/** A desktop-only tool, refused with the one Web refusal (./unsupportedOnWeb). */
const unsupportedDesktopTool = unsupportedOnWeb('This desktop tool');

/** The edit-history label of a track rename (setTrackName, or updateTrack with a name), or null for any other call. */
function trackRenameLabel(method: string, args: unknown[] | undefined): string | null {
  if (method === 'setTrackName') return 'Rename track';
  const patch = args?.[1];
  if (method === 'updateTrack' && patch && typeof patch === 'object' && typeof (patch as { name?: unknown }).name === 'string') {
    return 'Rename track';
  }
  return null;
}

function createBrowserElectronAPI() {
  const store = createBrowserStore();
  const audioEngine = getBrowserAudioEngine();
  // The engine status reads this engine each time (browserConnectionStatus), never a constant.
  setBrowserEngineProbe(() => ({
    webAudio: Boolean(window.AudioContext || (window as unknown as { webkitAudioContext?: unknown }).webkitAudioContext),
    contextState: audioEngine.contextState(),
    stoppedBySuspension: audioEngine.stoppedBySuspension(),
    wasmEngine: usesGrimoire(),
    wasmReady: grimoireReady(),
  }));
  /**
   * Start the Web engine: a context, resumed if a gesture allows, and the WASM engine loaded when this build uses it.
   * `restart` first closes the old context. The reply is the status read afterwards: success only when it runs.
   */
  const startWebEngine = async (restart: boolean) => {
    if (restart) audioEngine.reset();
    await audioEngine.resume();
    let cause: string | undefined;
    if (usesGrimoire() && !grimoireReady()) {
      try {
        await initGrimoire();
      } catch (error: unknown) {
        cause = toErrorMessage(error);
      }
    }
    const status = getBrowserAudioEngineStatus();
    const error = status.error && cause ? `${status.error} (${cause})` : status.error;
    return { ...status, ...(error ? { error } : {}), success: status.status === 'running' };
  };
  // A track whose voice could not start stays silent while its scene plays: say which, with each Play and once per change while it plays.
  const silent = new Map<string, string>();
  audioEngine.onVoicesFailed((failed) => {
    const before = [...silent.keys()];
    silent.clear();
    for (const { trackId, error } of failed) silent.set(trackId, error);
    // The row says it too, for as long as it is so.
    for (const id of new Set([...before, ...silent.keys()])) tellTrackState(id);
    if (!failed.length) return;
    const tracks = getBrowserPluginStateStore().listAllTracks();
    const names = failed.map((f) => tracks.find((t) => t.id === f.trackId)?.name || f.trackId);
    const reasons = Array.from(new Set(failed.map((f) => f.error))).join('; ');
    try {
      window.dispatchEvent(new CustomEvent('sas:plugin-toast', {
        detail: {
          pluginId: 'studio',
          type: 'warning',
          title: failed.length === 1 ? 'One track is silent' : `${failed.length} tracks are silent`,
          message: `${names.length > 4 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', ')}: ${reasons.replace(/\.$/, '')}. The rest of the scene plays.`,
        },
      }));
    } catch {
      // Ignore event dispatch errors in headless/non-DOM environments
    }
  });
  const session = new BrowserProjectSession();
  session.makeRoom = dropNotesForRoom;
  const currentId = session.id;
  const refuse = (error: unknown) => ({ success: false as const, error: toErrorMessage(error) });
  const commit = <T>(apply: () => T) => session.write(apply).catch(refuse);
  const saveListeners = new Set<(event: ProjectSaveProgressEvent) => void>();
  configureProjectSaveProgressBroadcaster(event => { for (const listener of saveListeners) listener(event); });
  /** A save the musician asked for. It can wait for another tab's write, and the page shows that. */
  const commitSave = <T>(projectId: string, apply: () => T) => {
    const filePath = readLocalProjects().find(p => p.id === projectId)?.fileName ?? 'browser storage';
    return commit(apply).finally(beginProjectDocumentSave({ projectId, filePath }));
  };
  // #683 3f: a call that changes the document tells the renderer on the channels Desktop's handlers use, so the
  // page shows the edit at once whoever made it. See ./browserChangeEvents.
  const changes = new BrowserChangeEvents();
  /** The stored project without its save stamps. Equal before and after an edit: the edit changed nothing. */
  const storedProject = (id: string): string | null => {
    try {
      return localStorage.getItem(projectStateKey(id))?.replace(/,?"updatedAt":"[^"]*"/g, '') ?? null;
    } catch {
      return null;
    }
  };
  /**
   * Commits one document edit. When it succeeded and changed the document: `core:document-changed` with what it
   * touched, then `then`. An edit that stored what was already there sends nothing, so a listener that reacts to
   * the event by writing the same value again cannot keep the page re-reading. Track edits are not compared:
   * their store also holds every note, too much to compare on each fader move. A step of a drag of a track's own knob
   * is stored as a step of its fader is: at once or a moment later.
   */
  const edit = <T>(scope: string, apply: () => T, then?: () => void, step = false) => {
    let id = currentId();
    let before: string | null = null;
    let timing = '';
    const store = <R>(change: () => R) => (step ? session.writeStep(() => plugins.step(change)).catch(refuse) : commit(change));
    return store(() => {
      id = currentId();
      // A project is never edited without a stored scene. What the page shows for a project that has none is a
      // default scene that exists on screen only, and an edit of it would be refused as a scene the project does
      // not have. It is stored here, under the write fence of a tab that is still current; a read never stores.
      ensureDefaultBrowserScene(id, audioEngine.getState().bpm, true);
      if (scope !== 'tracks') [before, timing] = [storedProject(id), timingOf(id)];
      return apply();
    }).then((result) => {
      if (succeeded(result) && (scope === 'tracks' || before === null || storedProject(id) !== before)) {
        changes.documentChanged(id, [scope]);
        // A frozen track is a render at one tempo and one length: the rows and the counts read again whether it still holds.
        if (scope !== 'tracks' && timingOf(id) !== timing) window.dispatchEvent(new CustomEvent('sas:freeze-changed'));
        then?.();
      }
      return result;
    });
  };
  /** An alternative says whether another one plays now. Its Mute stays the musician's own. */
  const waitingOf = (track: BrowserPluginTrack): { waiting?: boolean } =>
    (track.altGroupId ? { waiting: audioEngine.isWaitingForTurn(track.id) } : {});
  /** Why its row says that it is silent: its sound could not start with the last Play. */
  const soundNoticeOf = (id: string): { soundNotice?: TrackSoundNotice } => {
    const message = silent.get(id);
    return message === undefined ? {} : { soundNotice: { title: 'Silent', message } };
  };
  /** One track's Mute and Solo as its panel row shows them (the plug-in host's `trackStateChange`). */
  const tellTrackState = (trackId: string): void => {
    const track = getBrowserPluginStateStore().listAllTracks().find(t => t.id === trackId);
    if (!track) return;
    changes.trackState(track.pluginId, trackId, {
      id: trackId, muted: track.muted === true, ...waitingOf(track), ...soundNoticeOf(trackId), solo: track.soloed === true, volume: track.volume, pan: track.pan,
    });
  };
  const plugins = getBrowserPluginStateStore();
  /** The open song is stored and the list does not name it: a page died while it was being added or removed. */
  const unlisted = (): boolean => {
    const id = readActiveProjectId();
    try { return !!id && id === currentId() && localStorage.getItem(projectStateKey(id)) !== null && !checkedProjects().some(p => p.id === id); } catch { return false; }
  };
  // Unlisted it would count as no open song, and be out of reach once another one is opened.
  const relisted = unlisted()
    ? session.write(() => (unlisted()
      ? writeLocalProjects([{ id: currentId(), name: 'Recovered song', kind: 'core', updatedAt: new Date().toISOString() }, ...checkedProjects()])
      : { ok: true })).catch(() => undefined)
    : null;
  session.beforeEdit = () => {
    try {
      plugins.flushSteps();
    } catch (error) {
      // The storage refused the steps: the faders, the knobs and the sound go back to what is stored.
      const tracks = plugins.listAllTracks();
      for (const pluginId of new Set(tracks.map(track => track.pluginId))) notifyTracks(pluginId, null);
      emitUndoChanged(); // an effect's open controls read their values again
      throw error;
    }
  };
  // An edit that does nothing itself stores what waits, and tells the user when it is refused.
  plugins.setSaveSteps(() => { void session.write(() => undefined).catch(() => undefined); });
  const storeStepsNow = (): void => {
    if (!plugins.hasWaitingSteps()) return;
    try {
      session.writeBeforeLeaving(() => plugins.flushSteps());
    } catch { /* The storage refused it, and the page is no longer there to say so. */ }
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', storeStepsNow);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') storeStepsNow(); });
  }
  const arrangement = createBrowserArrangement(session, audioEngine, {
    songName: () => readLocalProjects().find((p) => p.id === currentId())?.name,
    setSceneLevels: (levels, label) => setSceneLevels(levels, label),
    account: {
      signedIn: async () => Boolean((await getAuthHeader()).Authorization),
      request: async (path, init) => {
        const forceFresh = Boolean(init.method && init.method !== 'GET' && (path.startsWith('/v1/lyria/') || path.startsWith('/v1/songs')));
        return account.send(await getAuthHeader(forceFresh), (signIn) => gatewayFetch(path, { ...init, headers: { ...init.headers, ...signIn } }));
      },
      origin: () => getGatewayBase() || window.location.origin,
    },
  });
  /** The projects that are being opened now: a Play in the same moment is meant for the one that comes. */
  const openings = new Set<Promise<unknown>>();
  const opensProject = <A extends unknown[], T>(open: (...args: A) => Promise<T>) => (...args: A): Promise<T> => {
    const opening = open(...args);
    openings.add(opening);
    const done = (): void => { openings.delete(opening); };
    opening.then(done, done);
    return opening;
  };
  const allOpened = async (): Promise<void> => {
    while (openings.size) await Promise.allSettled(openings);
  };
  let queuePlayingSceneId: string | null = null;
  let queueQueuedSceneId: string | null = null;
  let setPhaseLoopBars: (bars: number) => void = () => undefined;
  const sceneQueueListeners = new Set<(state: BrowserSceneQueueState) => void>();
  const sceneQueue: BrowserSceneQueueController = {
    snapshot(): BrowserSceneQueueState {
      const st = loadBrowserProjectState(currentId());
      const playing = audioEngine.getState().playing;
      const playingSceneId = playing
        ? (queuePlayingSceneId && Object.hasOwn(st.scenes, queuePlayingSceneId) ? queuePlayingSceneId : st.activeSceneId)
        : st.activeSceneId;
      const queuedSceneId = playing && queueQueuedSceneId && Object.hasOwn(st.scenes, queueQueuedSceneId) && queueQueuedSceneId !== playingSceneId
        ? queueQueuedSceneId
        : null;
      return {
        playing,
        activeSceneId: st.activeSceneId ?? null,
        playingSceneId: playingSceneId ?? null,
        queuedSceneId,
      };
    },
    getPlayingSceneId: () => queuePlayingSceneId,
    getQueuedSceneId: () => queueQueuedSceneId,
    effectiveSceneId() {
      if (audioEngine.getState().playing && queuePlayingSceneId) {
        const st = loadBrowserProjectState(currentId());
        if (Object.hasOwn(st.scenes, queuePlayingSceneId)) return queuePlayingSceneId;
      }
      return loadBrowserProjectState(currentId()).activeSceneId ?? null;
    },
    subscribe(cb: (state: BrowserSceneQueueState) => void): Unsub {
      sceneQueueListeners.add(cb);
      return () => { sceneQueueListeners.delete(cb); };
    },
    emit(): void {
      const snap = sceneQueue.snapshot();
      for (const cb of [...sceneQueueListeners]) {
        try { cb(snap); } catch { /* ignore listener errors */ }
      }
    },
    onPlayStart(activeSceneId: string | null): void {
      queuePlayingSceneId = activeSceneId;
      queueQueuedSceneId = null;
      audioEngine.clearQueuedWarm();
    },
    onQueue(playingId: string | null, targetId: string, state: ReturnType<typeof loadBrowserProjectState>): void {
      queuePlayingSceneId = playingId;
      queueQueuedSceneId = targetId;
      audioEngine.warmQueuedScene({ ...state, activeSceneId: targetId }, getBrowserPluginStateStore().listAllTracks());
      sceneQueue.emit();
    },
    cancelQueue(): void {
      queueQueuedSceneId = null;
      audioEngine.clearQueuedWarm();
      sceneQueue.emit();
    },
    onBoundary(): void {
      if (!audioEngine.getState().playing || !queueQueuedSceneId) return;
      const pid = currentId();
      const seeded = ensureDefaultBrowserScene(pid, audioEngine.getState().bpm);
      const st = loadBrowserProjectState(pid);
      const nextSceneId = queueQueuedSceneId;
      if (!Object.hasOwn(st.scenes, nextSceneId)) {
        queueQueuedSceneId = null;
        audioEngine.clearQueuedWarm();
        sceneQueue.emit();
        return;
      }
      queuePlayingSceneId = nextSceneId;
      queueQueuedSceneId = null;
      const handedOver = typeof audioEngine.commitQueuedHandoverIfReady === 'function'
        && audioEngine.commitQueuedHandoverIfReady(nextSceneId);
      if (!handedOver) {
        audioEngine.clearQueuedWarm();
        audioEngine.syncTracks(getBrowserPluginStateStore().listAllTracks());
      }
      syncActiveSceneChords({ audioEngine, scenes: seeded.scenes, activeSceneId: nextSceneId });
      setPhaseLoopBars(st.scenes[nextSceneId]?.bars ?? 4);
      sceneQueue.emit();
    },
    onStop(): void {
      const st = loadBrowserProjectState(currentId());
      const diverged = Boolean(queueQueuedSceneId || (queuePlayingSceneId && queuePlayingSceneId !== st.activeSceneId));
      queuePlayingSceneId = null;
      queueQueuedSceneId = null;
      audioEngine.clearQueuedWarm();
      if (diverged) {
        const seeded = ensureDefaultBrowserScene(currentId(), audioEngine.getState().bpm);
        audioEngine.syncTracks(getBrowserPluginStateStore().listAllTracks());
        syncActiveSceneChords({ audioEngine, scenes: seeded.scenes, activeSceneId: st.activeSceneId });
        if (st.activeSceneId && st.scenes[st.activeSceneId]) {
          setPhaseLoopBars(st.scenes[st.activeSceneId].bars ?? 4);
        }
      }
      sceneQueue.emit();
    },
    onSceneDeleted(deletedId: string, nextActiveId: string | null): void {
      if (queueQueuedSceneId === deletedId) {
        queueQueuedSceneId = null;
        audioEngine.clearQueuedWarm();
        sceneQueue.emit();
        return;
      }
      if (queuePlayingSceneId === deletedId) {
        queuePlayingSceneId = audioEngine.getState().playing ? nextActiveId : null;
        queueQueuedSceneId = null;
        audioEngine.clearQueuedWarm();
        audioEngine.syncTracks(getBrowserPluginStateStore().listAllTracks());
        sceneQueue.emit();
      }
    },
    bindPhaseBars(fn: (bars: number) => void): void {
      setPhaseLoopBars = fn;
    },
  };
  const deck = createBrowserDeck(session, setLocalTempo, () => { void arrangement.stop(true); },
    (sceneId, bars) => setSceneLength(sceneId, bars), () => (openings.size ? allOpened() : null), sceneQueue);
  const renderListeners = new Set<(event: FreezeRenderEvent) => void>();
  void sweepAudio();
  const warnMusician = (title: string, message: string): void => {
    window.dispatchEvent(new CustomEvent('sas:plugin-toast', { detail: { pluginId: 'studio', type: 'warning', title, message } }));
  };
  const samples = new BrowserSamples({
    engine: browserLoopEngine,
    audio: audioEngine,
    scene: (sceneId) => {
      const state = loadBrowserProjectState(currentId());
      const scene = state.scenes[sceneId ?? state.activeSceneId ?? ''];
      return { bars: scene?.bars ?? 4, bpm: audioEngine.getState().bpm, timeSignature: scene?.timeSignature };
    },
    tracks: (sceneId, pluginId) => plugins.listAllTracks().filter(t => t.pluginId === pluginId && (sceneId == null || t.sceneId === sceneId)),
    warn: warnMusician,
  });
  const ownSamples = new BrowserOwnSamples(warnMusician);
  const starterPacks = new BrowserStarterPacks({
    loadCatalog: refreshStarterPackCatalog,
    cache: getBrowserSamplePackCache(),
    samples,
  });
  /** A refusal with a code reaches the panel as the desktop's host sends it; anything else is thrown. */
  const asPluginError = (error: unknown): unknown => {
    const envelope = encodePluginErrorForIpc(error);
    if (!envelope) throw error;
    return envelope;
  };
  const freeze = new BrowserFreeze(session, () => audioEngine.syncTracks(plugins.listAllTracks()), () => {
    const played = audioEngine.getState().playing || arrangement.plays();
    void arrangement.stop(true);
    audioEngine.stop();
    sceneQueue.onStop();
    return played ? ['loop-a'] : [];
  }, event => { for (const listener of renderListeners) listener(event); });
  const freezeOperationListeners = new Set<(snapshot: FreezeOperationSnapshot) => void>();
  setFreezeOperationPush(snapshot => { for (const listener of freezeOperationListeners) listener(snapshot); });
  const masterFx = new BrowserMasterFxStore();
  audioEngine.attachMasterFxStore(masterFx);
  // Open controls of a master effect follow it, and close when it is removed.
  masterFx.onChanged(() => { window.dispatchEvent(new Event('sas:master-fx-changed')); });
  /** The scenes' loop markers. Playback only: never saved, copied or undone, as on Desktop. */
  // Every project's first scene has the same id, so the project is part of the key.
  const loopRanges = new Map<string, SceneLoopRange>();
  const loopRangeKey = (sceneId: string): string => JSON.stringify([currentId(), sceneId]);
  /** The markers of a scene as it is now: a scene made shorter pulls them in, or loses them. */
  const loopRangeOf = (sceneId: string): SceneLoopRange | null => {
    const range = loopRanges.get(loopRangeKey(sceneId));
    const scene = loadBrowserProjectState(currentId()).scenes[sceneId];
    if (!range || !scene) return null;
    const bars = scene.bars ?? 4;
    const fitted = normalizeLoopRange(Math.min(range.startBar, bars - 1), Math.min(range.endBar, bars), bars);
    return fitted.kind === 'range' ? fitted.range : null;
  };
  audioEngine.bindLoopWindows((sceneId) => {
    const range = loopRangeOf(sceneId);
    if (!range) return null;
    const meter = loadBrowserProjectState(currentId()).scenes[sceneId]?.timeSignature ?? DEFAULT_TIME_SIGNATURE;
    return { startBeat: barsToQn(range.startBar, meter), beats: barsToQn(range.endBar - range.startBar, meter) };
  });
  const setLoopRange = async (sceneId: string, range: SceneLoopRange | null) => {
    const state = loadBrowserProjectState(currentId());
    const scene = state.scenes[sceneId];
    if (!scene) return { success: false, error: 'Scene not found' };
    const sceneBars = scene.bars ?? 4;
    const asked = range === null ? { kind: 'full' as const } : normalizeLoopRange(range.startBar, range.endBar, sceneBars);
    if (asked.kind === 'invalid') return { success: false, error: asked.error };
    if (asked.kind === 'range') loopRanges.set(loopRangeKey(sceneId), asked.range);
    else loopRanges.delete(loopRangeKey(sceneId));
    if (state.activeSceneId === sceneId) audioEngine.syncTracks(plugins.listAllTracks());
    return { success: true, range: asked.kind === 'range' ? asked.range : null, sceneBars };
  };
  audioEngine.bindSceneSnapshot(() => {
    const st = loadBrowserProjectState(currentId());
    if (audioEngine.getState().playing && queuePlayingSceneId && Object.hasOwn(st.scenes, queuePlayingSceneId)) {
      return { ...st, activeSceneId: queuePlayingSceneId };
    }
    return st;
  });
  audioEngine.onLoopWrapped(() => sceneQueue.onBoundary());
  audioEngine.onStoppedItself(() => sceneQueue.onStop());
  audioEngine.attachPluginStateStore(getBrowserPluginStateStore());
  const initialPid = currentId();
  if (readLocalProjects().some(({ id }) => id === initialPid) && onlyInAccount(initialPid)) {
    try { localStorage.setItem(standInKey(initialPid), '1'); } catch { /* full: then the empty song is not stored either */ }
  }
  const initialSeeded = ensureDefaultBrowserScene(initialPid, DEFAULT_ENGINE_BPM, true);
  audioEngine.setTempo(initialSeeded.project.tempo);
  syncActiveSceneChords({
    audioEngine,
    scenes: initialSeeded.scenes,
    activeSceneId: initialSeeded.activeSceneId,
  });
  const fallbacks = createBrowserShimFallbacks({
    getAuthToken: async () => {
      const hdr = await getAuthHeader();
      return hdr.Authorization ? hdr.Authorization.replace(/^Bearer\s+/i, '') : null;
    },
    getTransportState: () => audioEngine.getState(),
    getActiveProjectId: currentId,
  });

  type UndoSnap = ReturnType<typeof loadBrowserProjectState>;
  /** One track before and after an edit: null where the track did not exist (before an add). */
  type TrackStep = { pluginId: string; sceneId: string; id: string; before: RemovedTrack | null; after: RemovedTrack | null };
  /** The volume curve of a fade that went with a change of its scene's length in seconds. */
  type FadeStep = { trackId: string; sceneId: string; before: VolumeLanePoint[]; after: VolumeLanePoint[] };
  /** A scene that was added or deleted, with all it holds, its place in the list, and the scene that was shown on each side. */
  type SceneStep = { id: string; added: boolean; held: HeldScene | null; shown: { before: string | null; after: string | null } };
  type HeldScene = HeldSceneTracks & { scene: UndoSnap['scenes'][string]; place: number };
  /** `step`: the page's name for the action this entry records; later saves with it join the entry. */
  type UndoEntry = { label: string; projectId: string; step?: string } & (
    | { before: UndoSnap; after: UndoSnap; fades?: FadeStep[] }
    | { removed: RemovedTrack[] }
    | { scene: SceneStep }
    | { track: TrackStep }
    | { tracks: TrackStep[]; takes?: { recording: string; at: number } }
    | { alternatives: AltGroupStep }
    | { sound: SoundStep }
    | { mix: TrackMixStep }
    | { projectData: ProjectDataStep }
  );
  const MAX_BROWSER_UNDO = 50;
  /** Takes of one recording that follow each other within this time were placed together. */
  const TAKES_TOGETHER_MS = 10_000;
  const FRESH_TAKE_MS = 2000;
  const undoStack: UndoEntry[] = [];
  const redoStack: UndoEntry[] = [];
  /** The history of the open song once had more steps than it keeps. */
  let olderDropped = false;
  const cloneSnap = (s: UndoSnap): UndoSnap => JSON.parse(JSON.stringify(s)) as UndoSnap;
  const emitUndoChanged = (): void => {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('edit:undo-changed'));
    }
  };
  const pushUndo = (entry: UndoEntry): void => {
    if (entry.projectId !== currentId()) return;
    undoStack.push(entry);
    if (undoStack.length > MAX_BROWSER_UNDO) {
      undoStack.shift();
      olderDropped = true;
    }
    redoStack.length = 0;
    emitUndoChanged();
  };
  const holdScene = (state: UndoSnap, id: string): HeldScene | null => {
    const scene = state.scenes[id];
    return scene ? { scene: cloneSnap(state).scenes[id], place: Object.keys(state.scenes).indexOf(id), ...plugins.captureSceneTracks(id) } : null;
  };
  /** Take the scene away or put it back: the document and the tracks, or neither. */
  const putScene = (pid: string, step: SceneStep, there: boolean, shown: string | null): void => {
    const result = plugins.transition([projectStateKey(pid)], () => {
      const state = loadBrowserProjectState(pid);
      if (there) {
        if (!step.held || state.scenes[step.id] || !plugins.restoreSceneTracks(step.held)) return { success: false, error: 'The scene could not be put back' };
        const all = Object.entries(state.scenes);
        all.splice(step.held.place, 0, [step.id, step.held.scene]);
        state.scenes = Object.fromEntries(all);
      } else {
        // What it holds now, with what is no step of its own: it comes back the same.
        step.held = holdScene(state, step.id);
        if (!step.held || Object.keys(state.scenes).length < 2) return { success: false, error: 'The scene could not be taken away' };
        delete state.scenes[step.id];
        plugins.removeSceneTracks(step.id);
      }
      state.activeSceneId = shown !== null && state.scenes[shown] ? shown : Object.keys(state.scenes)[0];
      return saveBrowserProjectState(state);
    });
    if (!result.success) throw new Error(result.error);
  };
  const recordScene = (label: string, pid: string, id: string, added: boolean, held: HeldScene | null, before: string | null): void =>
    pushUndo({ label, projectId: pid, scene: { id, added, held, shown: { before, after: activeSceneOf(pid) } } });
  /** Two snapshots hold the same document. Every write stamps a scene's `updatedAt`, so the stamp alone is no change. */
  const sameSnap = (a: UndoSnap, b: UndoSnap): boolean => {
    const unstamped = (snap: UndoSnap): string =>
      JSON.stringify(Object.entries(snap.scenes).map(([id, scene]) => [id, { ...scene, updatedAt: '' }]));
    return a.bpm === b.bpm && a.activeSceneId === b.activeSceneId && unstamped(a) === unstamped(b);
  };
  /**
   * One action by the musician is one Undo. A save that carries the page's undo step joins the
   * last entry when that entry was made with the same step, so one Undo restores every save of the action and one Redo
   * brings them all back. Only the last entry can be joined: any other edit in between ends the step. A save without
   * a step is its own entry, as before. The page names the step; nothing here joins edits by time.
   */
  const recordBrowserUndo = (label: string, pid: string, before: UndoSnap, after: UndoSnap, step?: unknown, fades: FadeStep[] = []): void => {
    const named = isPageUndoStep(step) ? step : undefined;
    const last = undoStack.at(-1);
    if (named && last && last.step === named && last.projectId === pid && 'before' in last) {
      last.after = cloneSnap(after);
      last.fades = [...fades, ...(last.fades ?? []).filter((held) => !fades.some((fade) => sameFade(fade, held)))];
      // Saves of different kinds in one page action are a scene's description; a slider's are all of one kind.
      if (last.label !== label) last.label = 'Describe scene';
      // Saves that brought the document back to where the action began leave nothing to undo.
      if (sameSnap(last.before, last.after)) undoStack.pop();
      redoStack.length = 0;
      emitUndoChanged();
      return;
    }
    if (sameSnap(before, after)) return;
    pushUndo({ label, projectId: pid, before: cloneSnap(before), after: cloneSnap(after), ...(fades.length > 0 ? { fades } : {}), ...(named ? { step: named } : {}) });
  };
  const sameFade = (a: { trackId: string; sceneId: string }, b: { trackId: string; sceneId: string }): boolean =>
    a.trackId === b.trackId && a.sceneId === b.sceneId;
  const putFades = (fades: readonly FadeStep[], side: 'before' | 'after') =>
    (fades.length === 0 ? { success: true } : plugins.setVolumeLanes(fades.map((fade) => ({ ...fade, points: fade[side] }))));
  /**
   * Save a change of the tempo, or of a scene's length or meter, and with it the fades that last as long as their scene:
   * both or neither, and one Undo step. A drag saves many times in one step; each time the fades are taken from where the
   * drag began, so no rounding adds up.
   */
  const saveTiming = <T extends { success: boolean; error?: string; state?: UndoSnap }>(label: string, pid: string, step: unknown, save: () => T): T | { success: false; error: string } => {
    const before = cloneSnap(loadBrowserProjectState(pid));
    const result = save();
    if (!result.success || !result.state) return result;
    const { state } = result;
    const last = undoStack.at(-1);
    const joined = last && isPageUndoStep(step) && last.step === step && last.projectId === pid && 'before' in last ? last : null;
    const seconds = (snap: UndoSnap, sceneId: string): number => {
      const scene = snap.scenes[sceneId];
      const meter = tryParseTimeSignature(scene?.timeSignature)?.quarterNotesPerBar ?? 4;
      return scene ? ((scene.bars ?? 4) * meter * 60) / (snap.bpm ?? DEFAULT_ENGINE_BPM) : 0;
    };
    const fades = plugins.listAllTracks().flatMap((track): FadeStep[] => {
      const at = { trackId: track.id, sceneId: track.sceneId };
      const held = joined?.fades?.find((fade) => sameFade(fade, at));
      const [from, points] = held && joined ? [joined.before, held.before] : [before, toVolumeLane(track.meta?.volumeLane)];
      const after = laneAtNewLength(points, seconds(from, track.sceneId), seconds(state, track.sceneId)) ?? held?.before;
      return after ? [{ ...at, before: points, after }] : [];
    });
    const followed = putFades(fades, 'after');
    if (!followed.success) {
      saveBrowserProjectState(before);
      return { success: false, error: followed.error ?? 'The project could not be saved' };
    }
    recordBrowserUndo(label, pid, before, state, step, fades);
    if (fades.length > 0) audioEngine.syncTracks(plugins.listAllTracks());
    return result;
  };
  let drag: { key: string; at: number; entry: UndoEntry } | null = null;
  /**
   * Record a mixer edit. A press of a fader names its own `step`. Without one (the keyboard, an agent), values of the
   * fader `dragKey` that follow each other quickly are one step.
   */
  const recordMix = (label: string, before: ReturnType<typeof loadBrowserProjectState>, after: ReturnType<typeof loadBrowserProjectState>, dragKey?: string, step?: unknown): void => {
    if (isPageUndoStep(step)) {
      drag = null;
      recordBrowserUndo(label, after.projectId, before, after, step);
      return;
    }
    const last = undoStack.at(-1);
    const same = dragKey !== undefined && drag !== null && drag.key === dragKey && drag.entry === last
      && Date.now() - drag.at < FADER_DRAG_MS;
    if (same && last && 'after' in last) {
      last.after = cloneSnap(after);
      redoStack.length = 0;
      emitUndoChanged();
    } else recordBrowserUndo(label, after.projectId, before, after);
    const entry = undoStack.at(-1);
    drag = dragKey !== undefined && entry ? { key: dragKey, at: Date.now(), entry } : null;
  };
  /** The same rules for a track's own fader, pan, mute and solo: a press is one step, quick changes without one join. */
  const recordTrackMix = (label: string, mix: TrackMixStep, step?: unknown): void => {
    const named = isPageUndoStep(step) ? step : undefined;
    const last = undoStack.at(-1);
    const quick = drag !== null && drag.entry === last && Date.now() - drag.at < FADER_DRAG_MS;
    const joins = named ? last?.step === named : typeof mix.after === 'number' && quick;
    if (last && 'mix' in last && last.projectId === currentId() && joins && sameTrackMix(last.mix, mix)) {
      last.mix.after = mix.after;
      if (last.mix.before === last.mix.after) undoStack.pop();
      redoStack.length = 0;
      emitUndoChanged();
    } else if (mix.before !== mix.after) {
      pushUndo({ label, projectId: currentId(), mix, ...(named ? { step: named } : {}) });
    }
    const entry = undoStack.at(-1);
    drag = !named && entry && 'mix' in entry ? { key: '', at: Date.now(), entry } : null;
  };
  /** A change of a scene's mix: at once when it is the one that sounds, and with its first note when it waits for its turn. */
  const mixScene = (sceneId: string, atOnce: () => void): void => {
    if (sceneQueue.effectiveSceneId() === sceneId) atOnce();
    else if (sceneQueue.getQueuedSceneId() === sceneId) audioEngine.refreshQueuedScene();
  };
  const setSceneLevel = async (sceneId: string, levelDb: number, step?: unknown) => {
    if (typeof levelDb !== 'number' || !Number.isFinite(levelDb)) return { success: false, error: 'invalid level' };
    return edit('scenes', () => {
      const pid = currentId();
      const before = cloneSnap(loadBrowserProjectState(pid));
      const res = persistSceneLevel(pid, sceneId, levelDb);
      if (!res.success || !res.state) return { success: false, error: res.error };
      recordMix('Change scene level', before, res.state, JSON.stringify([pid, sceneId]), step);
      const set = toSceneLevelDb(levelDb);
      mixScene(sceneId, () => audioEngine.setSceneLevel(set));
      return { success: true, levelDb: set };
    });
  };
  /** Several scenes' levels, set other than by a scene's fader, as one step. */
  const setSceneLevels = (levels: readonly SceneLevelWrite[], label: string) => edit('scenes', () => {
    const pid = currentId();
    const before = cloneSnap(loadBrowserProjectState(pid));
    for (const { sceneId, levelDb } of levels) {
      const res = persistSceneLevel(pid, sceneId, levelDb);
      if (!res.success || !res.state) {
        saveBrowserProjectState(before);
        return { success: false, error: res.error ?? 'The scene levels could not be saved.' };
      }
    }
    const after = loadBrowserProjectState(pid);
    recordMix(label, before, after);
    for (const { sceneId } of levels) {
      const set = toSceneLevelDb(after.scenes[sceneId]?.levelDb);
      mixScene(sceneId, () => audioEngine.setSceneLevel(set));
      changes.sceneLevelChanged(sceneId, set);
    }
    return { success: true };
  });
  /** The scene cards' meters: only the playing scene has sound, and a frame is sent only when it changed. */
  const sceneMeters = { listeners: new Set<(push: { levels: Record<string, StereoDb> }) => void>(), wanted: 0, timer: 0, last: '' };
  const pushSceneMeter = (): void => {
    const sceneId = activeSceneOf(currentId());
    if (!sceneId) return;
    const levels = { [sceneId]: audioEngine.getSceneLevel() };
    const frame = JSON.stringify(levels);
    if (frame === sceneMeters.last) return;
    sceneMeters.last = frame;
    for (const listener of [...sceneMeters.listeners]) listener({ levels });
  };
  /** One panel bus call on Web. The bus is saved in its scene, so Save, a scene copy and Undo carry it. */
  const panelBusCall = async (
    pluginId: string, method: string, args: unknown[], activeSceneId: string | null, step?: unknown,
  ): Promise<unknown> => {
    const sceneId = typeof args[0] === 'string' && args[0] ? args[0] : activeSceneId ?? '';
    if (method === 'getPanelBusLevels') {
      return activeSceneOf(currentId()) === sceneId ? audioEngine.getPanelBusLevels(pluginId) : null;
    }
    const scene = loadBrowserProjectState(currentId()).scenes[sceneId];
    if (method === 'getPanelBusState') {
      const bus = toPanelBus(scene?.panelBuses?.[pluginId]);
      const engaged = scene?.panelBuses?.[pluginId] !== undefined || plugins.listSceneTracks(sceneId).some((t) => t.pluginId === pluginId);
      return { engaged, volume: bus.volumeDb, muted: bus.muted, soloed: bus.soloed, fx: panelFxEntries(bus.fx ?? []) };
    }
    /** The panel's effects in this scene as they are saved now. */
    const chainNow = (): PanelFx[] =>
      toPanelBus(loadBrowserProjectState(currentId()).scenes[sceneId]?.panelBuses?.[pluginId]).fx ?? [];
    const change = (to: Partial<BrowserPanelBus> | (() => Partial<BrowserPanelBus> | null), label: string, dragKey?: string, press: unknown = step, stored?: () => void) => edit('scenes', () => {
      const pid = currentId();
      const before = cloneSnap(loadBrowserProjectState(pid));
      const values = typeof to === 'function' ? to() : to;
      if (!values) return { success: true };
      const res = persistPanelBus(pid, sceneId, pluginId, values);
      if (!res.success || !res.state) return { success: false, error: res.error };
      recordMix(label, before, res.state, dragKey, press);
      stored?.();
      const buses = res.state.scenes[sceneId]?.panelBuses;
      mixScene(sceneId, () => audioEngine.setPanelBuses(buses));
      return { success: true };
    });
    const label = BUS_LABELS[method] ?? 'Reset panel bus';
    if (method === 'setPanelBusVolume') {
      if (typeof args[1] !== 'number' || !Number.isFinite(args[1])) return { success: false, error: 'invalid volume' };
      return change({ volumeDb: args[1] }, label, JSON.stringify([currentId(), sceneId, pluginId]));
    }
    if (method === 'getPanelBusSidechain') {
      const { duck } = toPanelBus(scene?.panelBuses?.[pluginId]);
      const barQn = tryParseTimeSignature(scene?.timeSignature)?.quarterNotesPerBar ?? 4;
      const kicks = sceneKicks(plugins.listSceneTracks(sceneId).map((t) => {
        const saved = plugins.get(t.pluginId, `track:${t.id}:midi`, sceneId);
        const notes = normalizeMidiNotes(saved);
        return { pluginId: t.pluginId, role: t.role, notes, loopQn: clipLength(notes, clipLoopBeats(saved, notes), barQn) };
      }), pluginId, clampSceneBars(scene?.bars) * barQn);
      return { engaged: duck !== undefined, ...(duck ?? NO_DUCK), kickTrackCount: kicks.kickTrackCount, kickOnsetCount: kicks.onsetsQn.length };
    }
    if (method === 'getPanelBusMotion') {
      const { motion } = toPanelBus(scene?.panelBuses?.[pluginId]);
      return { engaged: motion !== undefined, ...(motion ?? NO_MOTION) };
    }
    if (method === 'setPanelBusSidechain') {
      const duck = duckFrom(args[1], args[2], args[3], args[4]);
      if (typeof duck === 'string') return refusedFxCall(method, 'VALIDATION_ERROR', duck);
      return change({ duck }, label, JSON.stringify([currentId(), sceneId, pluginId, 'duck']));
    }
    if (method === 'setPanelBusMotion') {
      const motionNow = (): MotionSettings =>
        toPanelBus(loadBrowserProjectState(currentId()).scenes[sceneId]?.panelBuses?.[pluginId]).motion ?? NO_MOTION;
      const refused = motionWith(motionNow(), args[1]);
      if (typeof refused === 'string') return refusedFxCall(method, 'VALIDATION_ERROR', refused);
      return change(() => {
        const motion = motionWith(motionNow(), args[1]);
        return typeof motion === 'string' ? null : { motion };
      }, label, JSON.stringify([currentId(), sceneId, pluginId, 'motion', Object.keys(args[1] as object).sort()]));
    }
    if (method === 'disengagePanelBus') return change({ ...NEUTRAL_BUS, fx: [], duck: undefined, motion: undefined }, label);
    if (method === 'setPanelBusMute' || method === 'setPanelBusSolo') {
      if (typeof args[1] !== 'boolean') return { success: false, error: 'invalid value' };
      return change(method === 'setPanelBusMute' ? { muted: args[1] } : { soloed: args[1] }, label);
    }
    const edits = BUS_FX_CALLS.get(method);
    const pid = currentId();
    return edits ? fxCall(edits, method, args.slice(1), {
      read: () => (currentId() === pid && loadBrowserProjectState(pid).scenes[sceneId] ? chainNow() : null),
      bpm: () => audioEngine.getState().bpm,
      save: async (edited, words, dragged, press, stored) => {
        let chain: PanelFx[] | null = null;
        const saved = await change(() => {
          chain = currentId() === pid ? edited(chainNow()) : null;
          return chain && { fx: chain };
        }, words, dragged && JSON.stringify([pid, sceneId, pluginId, dragged]), press ?? step, stored);
        return { success: succeeded(saved), chain, error: 'The project could not be saved' };
      },
      hold: (set) => holdFxValue(pluginId, 'setPanelBusFxParam', [sceneId, ...set], sceneId),
    }) : { success: false, error: 'Unknown panel bus call' };
  };
  /**
   * Record one track's new volume curve. A fade between two tracks writes both curves, and a dragged fade writes them many
   * times: with one page step all of it is one Undo step, and so are quick changes of one track without a step.
   */
  const recordTrackCurve = (made: TrackStep, step?: unknown): void => {
    const named = isPageUndoStep(step) ? step : undefined;
    const last = undoStack.at(-1);
    const key = JSON.stringify([made.id, 'curve']);
    const quick = drag !== null && drag.entry === last && drag.key === key && Date.now() - drag.at < FADER_DRAG_MS;
    if (last && 'tracks' in last && last.projectId === currentId() && (named ? last.step === named : quick)) {
      const held = last.tracks.find((one) => one.id === made.id);
      if (held) held.after = made.after;
      else last.tracks.push(made);
      redoStack.length = 0;
      emitUndoChanged();
    } else pushUndo({ label: 'Change volume curve', projectId: currentId(), tracks: [made], ...(named ? { step: named } : {}) });
    const entry = undoStack.at(-1);
    drag = !named && entry ? { key, at: Date.now(), entry } : null;
  };
  /** Notes a value of an effect's open controls until it is stored, as the panel call that sets the same knob is noted. */
  const holdFxValue = (pluginId: string, method: string, args: unknown[], sceneId: string | null): ((made: boolean) => void) => {
    const done = holdLateEdit({ projectId: currentId, state: () => loadBrowserProjectState(currentId()), plugins }, 'pluginHost.invoke', [pluginId, method, args, sceneId]);
    return (made) => done(made, plugins.hasWaitingSteps());
  };
  /** One effect call on a track. Its effects are saved with it, so a copy of the track or its scene has them too. */
  const trackFxCall = async (pluginId: string, method: string, args: unknown[], activeSceneId: string | null, step?: unknown): Promise<unknown> => {
    const trackId = typeof args[0] === 'string' ? args[0] : '';
    const pid = currentId();
    const find = () => (currentId() === pid ? plugins.captureTrack(pluginId, trackId, activeSceneId) : null);
    const read = (): PanelFx[] | null => {
      const held = find();
      return held && toPanelFxChain(held.track.meta?.fx);
    };
    const save: FxChainPlace['save'] = (edited, label, dragged, press, stored) => edit('tracks', () => {
      const before = find();
      if (!before) return { success: false, error: `Track not found: ${trackId}` };
      const fx = edited(toPanelFxChain(before.track.meta?.fx));
      if (!fx) return { success: true, chain: null };
      const sceneId = before.track.sceneId;
      const after = { ...before, track: { ...before.track, meta: { ...before.track.meta, fx } } };
      if (!plugins.setTrackMeta(pluginId, trackId, sceneId, after.track.meta)) return { success: false, error: 'The project could not be saved' };
      stored?.();
      const named = press ?? step;
      const key = dragged && JSON.stringify([pid, trackId, dragged]);
      const last = undoStack.at(-1);
      const joins = last && 'track' in last && drag !== null && drag.entry === last && key !== undefined && drag.key === key
        && (isPageUndoStep(named) ? last.step === named : Date.now() - drag.at < FADER_DRAG_MS);
      if (joins) {
        last.track.after = after;
        redoStack.length = 0;
        emitUndoChanged();
      } else pushUndo({ label, projectId: pid, track: { pluginId, sceneId, id: trackId, before, after }, ...(isPageUndoStep(named) ? { step: named } : {}) });
      const entry = undoStack.at(-1);
      drag = key !== undefined && entry ? { key, at: Date.now(), entry } : null;
      notifyTracks(pluginId, sceneId);
      audioEngine.syncTracks(plugins.listAllTracks());
      return { success: true, chain: fx };
    }, undefined, dragged !== undefined);
    if (method === 'setTrackVolumeAutomation') {
      const points = volumeLaneFrom(args[1]);
      if (typeof points === 'string') return refusedFxCall(method, 'VALIDATION_ERROR', `setTrackVolumeAutomation: ${points}`);
      return edit('tracks', () => {
        const before = find();
        if (!before) return refusedFxCall(method, 'TRACK_NOT_FOUND', `Track not found: ${trackId}`);
        const { volumeLane: held, ...meta } = before.track.meta ?? {};
        // A panel sends its fades again whenever it opens: the same curve is no edit.
        if (JSON.stringify(toVolumeLane(held)) === JSON.stringify(points)) return { success: true };
        const { sceneId } = before.track;
        const after = { ...before, track: { ...before.track, meta: points.length > 0 ? { ...meta, volumeLane: points } : meta } };
        if (!plugins.setTrackMeta(pluginId, trackId, sceneId, after.track.meta)) return { success: false, error: 'The project could not be saved' };
        recordTrackCurve({ pluginId, sceneId, id: trackId, before, after }, step);
        notifyTracks(pluginId, sceneId);
        audioEngine.syncTracks(plugins.listAllTracks());
        return { success: true };
      });
    }
    if (method === 'getTrackExternalFx') {
      const own = read();
      return own ? panelFxEntries(own) : refusedFxCall(method, 'TRACK_NOT_FOUND', `Track not found: ${trackId}`);
    }
    if (method === 'copyTrackFxFrom') {
      const own = read();
      if (!own) return refusedFxCall(method, 'TRACK_NOT_FOUND', `Track not found: ${trackId}`);
      const source = plugins.listAllTracks().find((t) => (t.dbId ?? t.id) === args[1]);
      if (source?.id === trackId) return refusedFxCall(method, 'SAME_TRACK', 'A track cannot copy its own effects');
      let copied = toPanelFxChain(source?.meta?.fx);
      if (copied.length > 0) {
        const saved = await save((now) => {
          copied = copied.slice(0, MAX_PANEL_FX - now.length);
          return [...now, ...copied];
        }, 'Copy effects');
        if (!saved.success) return saved;
      }
      return { builtIn: [], externalCopied: copied.length, externalMissing: [] };
    }
    const edits = TRACK_FX_CALLS.get(method);
    return edits ? fxCall(edits, method, args.slice(1), {
      read, save, bpm: () => audioEngine.getState().bpm,
      hold: (set) => holdFxValue(pluginId, 'setTrackExternalFxParam', [trackId, ...set], find()?.track.sceneId ?? activeSceneId),
    }) : { success: false, error: 'Unknown track effect call' };
  };
  /** Every control that changes a scene's length ends here: one step, undone with the chords it cleared. */
  const setSceneLength = (sceneId: string, bars: number, undoStep?: string) => edit('scenes', () => {
    const pid = currentId();
    const res = saveTiming('Change scene bars', pid, undoStep, () => persistSceneBars(pid, sceneId, bars));
    if ('state' in res && res.success && res.state?.activeSceneId === sceneId) audioEngine.setSceneBars(bars);
    return res;
  });
  /**
   * Record one track edit as one step, like Desktop: adding a track, renaming one, writing its notes. `before` is the
   * capture taken before the edit (null for an add); nothing is recorded when the edit changed nothing.
   */
  /** Two captures of one track hold the same state. Every write stamps `updatedAt`, so the stamp alone is no change. */
  const sameTrackState = (a: RemovedTrack, b: RemovedTrack): boolean => {
    const unstamped = (t: RemovedTrack): string => JSON.stringify({ ...t, track: { ...t.track, updatedAt: '' } });
    return unstamped(a) === unstamped(b);
  };
  const recordTrackStep = (label: string, pluginId: string, sceneId: string, id: string, before: RemovedTrack | null): void => {
    const after = plugins.captureTrack(pluginId, id, sceneId);
    if (!after && !before) return;
    if (before && after && sameTrackState(before, after)) return;
    pushUndo({ label, projectId: currentId(), track: { pluginId, sceneId, id, before, after } });
  };
  /** An edit that is no step of its own: Redo of the step before it brings it back too. */
  const joinTrackStep = (before: RemovedTrack): void => {
    const last = undoStack.at(-1);
    if (!last || !('track' in last) || last.track.id !== before.track.id || !last.track.after || !sameTrackState(last.track.after, before)) return;
    last.track.after = plugins.captureTrack(before.track.pluginId, before.track.id, before.track.sceneId);
  };
  /**
   * A panel saves the place of a fade's fader after the curves, with the same page step: what the step holds of that track
   * gets it too, or Redo would bring back the curve and not the fader.
   */
  const joinPanelData = (pluginId: string, key: unknown, step: unknown): void => {
    const last = undoStack.at(-1);
    if (!last || !('tracks' in last) || !isPageUndoStep(step) || last.step !== step || last.projectId !== currentId()) return;
    const held = last.tracks.find((one) => one.pluginId === pluginId && typeof key === 'string' && key.startsWith(`track:${one.id}:`));
    if (held?.after) held.after = plugins.captureTrack(pluginId, held.id, held.sceneId);
  };
  /** A take that was just placed: its mute and its offset belong to the same step, once each and at once. */
  let freshTake: { step: TrackStep; until: number; waits: Set<string> } | null = null;
  const refusedTakes = new Set<string>();
  /** Takes the steps of this one track out of the list, and says whether the track was made in one of them. */
  const withdrawSteps = (id: string): boolean => {
    let made = false;
    for (let i = undoStack.length - 1; i >= 0 && !made; i -= 1) {
      const entry = undoStack[i];
      if (!('track' in entry ? entry.track.id === id : 'mix' in entry && entry.mix.trackId === id)) continue;
      made = 'track' in entry && entry.track.before === null;
      undoStack.splice(i, 1);
    }
    return made;
  };
  /** One Undo takes back all that one Stop placed. Takes that waited for their scene are a step of their own. */
  const joinTake = (recording: string, pluginId: string, sceneId: string, id: string): void => {
    const own = undoStack.some((entry) => 'track' in entry && entry.track.id === id && entry.track.before === null);
    const after = plugins.captureTrack(pluginId, id, sceneId);
    if (!own || !after) return;
    withdrawSteps(id);
    const step: TrackStep = { pluginId, sceneId, id, before: null, after };
    const at = Date.now();
    const batch = undoStack.find((entry) => 'tracks' in entry && entry.takes?.recording === recording && at - entry.takes.at < TAKES_TOGETHER_MS);
    if (batch && 'tracks' in batch) {
      batch.tracks.push(step);
      batch.takes = { recording, at };
      emitUndoChanged();
    } else pushUndo({ label: 'Record takes', projectId: currentId(), tracks: [step], takes: { recording, at } });
    freshTake = { step, until: at + FRESH_TAKE_MS, waits: new Set(['setTrackMute', 'setAudioOffsetSamples']) };
  };
  const settleTake = (method: string, id: unknown): void => {
    if (!freshTake || freshTake.step.id !== id || Date.now() > freshTake.until || !freshTake.waits.delete(method)) return;
    const last = undoStack.at(-1);
    if (last && ('track' in last ? last.track.id === id : 'mix' in last && last.mix.trackId === id)) undoStack.pop();
    const { pluginId, sceneId } = freshTake.step;
    freshTake.step.after = plugins.captureTrack(pluginId, freshTake.step.id, sceneId);
    emitUndoChanged();
  };
  /** The take did not get onto its track, and the panel takes the empty track away: nothing happened. */
  const refuseTake = (recording: string | null, id: unknown): void => {
    if (!recording || typeof id !== 'string' || !withdrawSteps(id)) return;
    refusedTakes.add(id);
    emitUndoChanged();
  };
  /** Put several tracks back to one side of their steps: all of them, or none. */
  const setTracks = (steps: readonly TrackStep[], side: 'before' | 'after'): boolean => {
    const put = (step: TrackStep, to: 'before' | 'after'): boolean => plugins.setTrackState(step.pluginId, step.id, step.sceneId, step[to]);
    const failed = steps.findIndex((step) => !put(step, side));
    if (failed >= 0) for (const step of steps.slice(0, failed)) put(step, side === 'before' ? 'after' : 'before');
    for (const pluginId of new Set(steps.map((step) => step.pluginId))) notifyTracks(pluginId, steps[0].sceneId);
    audioEngine.syncTracks(plugins.listAllTracks());
    return failed < 0;
  };
  const anchorMix = new BrowserAnchorMix({
    project: () => loadBrowserProjectState(currentId()),
    tracks: (sceneId) => plugins.listSceneTracks(sceneId),
    busDb: (scene, pluginId) => toPanelBus(scene.panelBuses?.[pluginId]).volumeDb,
    render: (track, scene) => renderTrackStem(track, scene, audioEngine.getState().bpm, 48000),
    move: (sceneId, volumes) => edit('tracks', () => {
      const steps: TrackStep[] = [];
      for (const { id, pluginId } of plugins.listSceneTracks(sceneId)) {
        const volume = volumes.get(id);
        const before = volume === undefined ? null : plugins.captureTrack(pluginId, id, sceneId);
        if (volume === undefined || !before) continue;
        steps.push({ pluginId, sceneId, id, before, after: { ...before, track: { ...before.track, volume } } });
      }
      if (!setTracks(steps, 'after')) return { success: false, error: 'The project could not be saved, so no fader was moved' };
      pushUndo({ label: 'Anchor mix', projectId: currentId(), tracks: steps });
      return { success: true };
    }),
  });
  const trackSound = new BrowserTrackSound({
    store: plugins,
    write: apply => session.write(apply),
    record: step => pushUndo({ label: 'Change sound', projectId: currentId(), sound: step }),
    changed: (method, step) => {
      notifyTracks(step.pluginId, step.sceneId);
      changes.documentChanged(currentId(), ['tracks']);
      changes.toolExecuted(`pluginHost.${method}`, undefined);
    },
  });
  const presets = new BrowserPluginPresets(STORE_PREFIX, warnMusician);
  const RECORDER_PLUGIN_ID = '@signalsandsorcery/recorder';
  const panels = new BrowserPanels(STORE_PREFIX, (type, pluginId) => {
    if (type === 'plugin:disabled' && pluginId === RECORDER_PLUGIN_ID && audioEngine.isMetronomeEnabled()) {
      audioEngine.setMetronomeEnabled(false);
    }
    changes.panelsChanged(type, pluginId);
  });
  if (!panels.isEnabled(RECORDER_PLUGIN_ID) && audioEngine.isMetronomeEnabled()) {
    audioEngine.setMetronomeEnabled(false);
  }
  const appTools = new BrowserAppTools({
    scene: () => sceneNow(),
    invoke: (pluginId, method, args) => {
      const sceneId = loadBrowserProjectState(currentId()).activeSceneId ?? null;
      return (BUS_CALLS.has(method) ? panelBusCall : trackFxCall)(pluginId, method, args, sceneId);
    },
  });
  const lyrics = new BrowserSongLyrics({
    store: plugins,
    project: () => loadBrowserProjectState(currentId()),
    write: apply => session.write(apply),
    changed: (...what) => changes.lyricsChanged(...what),
  });
  arrangement.on('arrangement:doc-changed', () => lyrics.follow());
  window.addEventListener('sas:project-switched', () => changes.tellLyrics(lyrics.read()));
  const animate = new BrowserAnimate({
    scene: (sceneId) => {
      const { scenes } = loadBrowserProjectState(currentId());
      if (!Object.hasOwn(scenes, sceneId)) return null;
      const scene = scenes[sceneId];
      const barQn = tryParseTimeSignature(scene.timeSignature)?.quarterNotesPerBar ?? 4;
      return {
        animations: scene.animations,
        shape: { barQn, loopLengthQn: clampSceneBars(scene.bars) * barQn, bpm: audioEngine.getState().bpm },
        tracks: plugins.listSceneTracks(sceneId).map((t) => {
          const saved = plugins.get(t.pluginId, `track:${t.id}:midi`, sceneId);
          const notes = normalizeMidiNotes(saved);
          return { id: t.id, name: t.name, volumeLane: t.meta?.volumeLane, notes, loopQn: clipLength(notes, clipLoopBeats(saved, notes), barQn) };
        }),
      };
    },
    save: (sceneId, change, step) => edit('scenes', () => {
      const made = change();
      if (!made) return { success: true };
      const { animations, label, dragKey } = made;
      const pid = currentId();
      const before = cloneSnap(loadBrowserProjectState(pid));
      const res = persistSceneAnimations(pid, sceneId, animations);
      if (!res.success || !res.state) return { success: false, error: res.error };
      recordMix(label, before, res.state, dragKey && JSON.stringify([pid, sceneId, 'animate', dragKey]), step);
      audioEngine.syncTracks(plugins.listAllTracks());
      return { success: true };
    }),
  });
  const sceneNow: AppToolsHost['scene'] = () => {
    const { activeSceneId, scenes } = loadBrowserProjectState(currentId());
    return activeSceneId && Object.hasOwn(scenes, activeSceneId)
      ? { id: activeSceneId, tracks: plugins.listSceneTracks(activeSceneId) } : null;
  };
  const animateTools = animateToolsOf({
    ...animateToolScene(sceneNow),
    invoke: <T>(method: string, args: unknown[], sceneId: string) => animate.invoke(method, args, sceneId) as Promise<T>,
    newId: newBrowserEntityId,
  });
  const runAnimateTool = async ({ name, handler }: (typeof animateTools)[number], params: unknown): Promise<PluginAppToolResult> => {
    const result = await handler(params !== null && typeof params === 'object' ? { ...params } : {});
    // An open Animate panel reads its list again.
    if (result.success && name !== 'dsl_animate_list') changes.toolExecuted(name, result);
    return { ...result, message: result.message ?? '', data: result.changes };
  };
  const sceneExport: ExportToolHost = {
    settled: () => session.settled(),
    read: (sceneId) => {
      const state = loadBrowserProjectState(currentId());
      const scene = Object.hasOwn(state.scenes, sceneId) ? state.scenes[sceneId] : undefined;
      return scene ? { scene, tracks: plugins.listSceneTracks(sceneId), bpm: state.bpm } : null;
    },
    scenes: () => {
      const { activeSceneId, scenes } = loadBrowserProjectState(currentId());
      return { active: activeSceneId ?? null, all: Object.values(scenes).map(({ id, name }) => ({ id, name: name ?? id })) };
    },
  };
  const tools: SongCallsHost['tools'] = {
    list: options => [
      ...appTools.list(options), ...lyrics.list(options),
      ...(options?.scope && options.scope !== 'project' ? [] : TRANSITION_TOOLS.map(({ name, description, inputSchema }) => ({ name, description, scope: 'project' as const, inputSchema }))),
      ...(options?.scope === 'project' ? [] : [...animateTools.map(({ name, description, inputSchema }) => ({ name, description, scope: 'scene' as const, inputSchema })), { ...EXPORT_TOOL }]),
    ],
    has: name => name === EXPORT_TOOL.name || arrangement.songExport.has(name) || appTools.has(name) || lyrics.has(name) || TRANSITION_TOOLS.some((one) => one.name === name) || animateTools.some((one) => one.name === name),
    run: async (name, params) => {
      if (name === EXPORT_TOOL.name) return runExportTool(sceneExport, params);
      if (arrangement.songExport.has(name)) return arrangement.songExport.run(name, params);
      if (TRANSITION_TOOLS.some((one) => one.name === name)) {
        const result = await runTransitionCall(arrangement.transitions, name, params !== null && typeof params === 'object' ? { ...params } : {});
        return { ...result, message: result.message ?? '', data: result.changes };
      }
      const animated = animateTools.find((one) => one.name === name);
      return animated ? runAnimateTool(animated, params) : (lyrics.has(name) ? lyrics : appTools).run(name, params);
    },
  };
  const songCalls = new BrowserSongCalls({
    tools,
    lyrics,
    store: plugins,
    project: () => loadBrowserProjectState(currentId()),
    transport: () => audioEngine.getState(),
    write: apply => session.write(apply),
    record: step => pushUndo({ label: 'Change panel data', projectId: currentId(), projectData: step }),
  });
  const recorder: BrowserRecorder = new BrowserRecorder({
    context: () => audioEngine.ensureContext(),
    contextNow: () => audioEngine.contextNow(),
    save: keepAudio,
    makeRoom: (recording) => lostTakes.makeRoom(recording),
    pass: (wrapped) => audioEngine.pass(wrapped),
    refusal: () => (changedInAnotherTab() ? 'This project changed in another tab. Load the latest version, then record.' : null),
  }, RECORDER_WORKLET);
  recorder.onTakeFinished((pluginId, take) => changes.takeFinished(pluginId, take));
  recorder.onEnded((takes) => holdUnplacedRecording(takes));
  recorder.onEnded((_takes, recording) => { void lostTakes.end(recording); });
  recorder.onUnsaved(holdUnsavedRecording);
  recorder.onGap((...gap) => warnMusician(RECORDING_GAP_TITLE, recordingGapWords(...gap)));
  recorder.onInterrupted((pluginId, event, failure) => {
    changes.recordingEnded(pluginId, event);
    const cause = event.reason === 'deviceLost' ? 'The microphone was disconnected. Connect it again, or choose another one.'
      : failure instanceof Error ? failure.message : 'The recording could not be saved in this browser.';
    const kept = event.empty ? 'Nothing was recorded.' : failure ? 'The takes saved before that are kept.' : 'What you played until then is kept.';
    warnMusician('Recording stopped', `${cause} ${kept}`);
  });
  const lostTakes = new BrowserLostTakes({
    place: () => {
      const { sceneId, bars, bpm, timeSignature } = recordedScene();
      return { projectId: currentId(), sceneId, bars: bars ?? 4, bpm, timeSignature };
    },
    latency: () => ({ frames: recorder.latencySamples(), known: recorder.latencyKnown() }),
    hasScene: sceneId => Object.hasOwn(loadBrowserProjectState(currentId()).scenes, sceneId),
    pieces: { store: createByteStore('sas-recording-v1'), save: keepAudio },
    invoke: async (...call) => (window as unknown as { electronAPI: { pluginHost: { invoke(...args: unknown[]): Promise<unknown> } } }).electronAPI.pluginHost.invoke(...call),
    tell: (count) => {
      changes.toolExecuted('recording:recovered', undefined);
      warnMusician('Recorded takes are back', `${count === 1 ? 'A take that was' : `${count} takes that were`} on no track yet ${count === 1 ? 'is' : 'are'} in the Recorder panel, muted.`);
    },
    tellLeft: (why) => warnMusician('Part of a recording is not back yet', {
      room: 'This browser has no room for the take that was being recorded. It is kept: make room, then open this page again.',
      damaged: 'Some of the take that was being recorded cannot be read. Open this page again to try once more. What still cannot be read then is given up.',
      other: 'The take that was being recorded could not be saved. It is kept, and tried again when you open this page again.',
    }[why]),
  });
  recorder.onBegan((recording) => lostTakes.begin(recording));
  recorder.onTakeFinished((...take) => lostTakes.keep(...take));
  recorder.onSound((...sound) => lostTakes.sound(...sound));
  window.addEventListener('sas:project-switched', () => { void lostTakes.recover(); });
  setTimeout(() => { void lostTakes.recover(); }, 0);
  tellWhenAnotherTabPlays(audioEngine);
  const sceneCalled = (id: string) => {
    const { scenes } = loadBrowserProjectState(currentId());
    return Object.hasOwn(scenes, id) ? scenes[id] : undefined;
  };
  /** Desktop's event for each new pass of the loop. The times are the sound card's, in seconds. */
  const onDeckBoundary = (cb: (event: Record<string, unknown>) => void): Unsub => audioEngine.onLoopWrapped(({ loop, at }) => {
    const { bars, bpm, timeSignature } = recordedScene();
    const loopBars = clampSceneBars(bars ?? undefined);
    cb({
      deckId: 'loop-a', loopCount: loop, boundaryTime: at, nextBoundaryTime: at + barsToSeconds(loopBars, bpm, timeSignature),
      loopBars, bpm, boundaryHostTimeNs: at * 1e9,
    });
  });
  audioEngine.onLoopWrapped(({ loop, at }) => changes.deckBoundary({
    deckId: 'loop-a', bar: 1, beat: 1, loopCount: loop, boundaryHostTimeNs: at * 1e9,
  }));
  const recordedScene = (): RecordingScene => {
    const { activeSceneId, scenes } = loadBrowserProjectState(currentId());
    const scene = activeSceneId ? scenes[activeSceneId] : undefined;
    const meter = tryParseTimeSignature(scene?.timeSignature);
    return {
      sceneId: scene ? activeSceneId ?? null : null, bars: scene?.bars ?? null, bpm: audioEngine.getState().bpm,
      timeSignature: meter ? formatMeter(meter) : DEFAULT_TIME_SIGNATURE,
      sampleRate: audioEngine.ensureContext()?.sampleRate ?? 48000,
    };
  };
  const recording = new BrowserRecordingCalls(recorder, recordedScene, {
    isEnabled: () => audioEngine.isMetronomeEnabled(),
    setEnabled: (on) => audioEngine.setMetronomeEnabled(on).enabled,
  });
  const onStalled = (cb: (data: { deckId: string; reason: string }) => void): Unsub =>
    audioEngine.onStoppedItself((reason) => cb({ deckId: 'loop-a', reason }));
  /** Desktop's deck event, for the one deck Web has. */
  const onDeckPlaying = (cb: (event: { deckId: string; property: string; value: unknown }) => void): Unsub => {
    let { playing } = audioEngine.getState();
    return audioEngine.onStateChanged((state) => {
      if (state.playing === playing) return;
      playing = state.playing;
      cb({ deckId: 'loop-a', property: 'playing', value: playing });
    });
  };
  /** Play, Stop and a new tempo, as Electron tells them: the engine's own listeners hear its position eight times a second. */
  const onTransportTurn = (cb: (state: unknown) => void): Unsub => {
    let { playing, bpm } = audioEngine.getState();
    return audioEngine.onStateChanged((state) => {
      if (state.playing === playing && state.bpm === bpm) return;
      ({ playing, bpm } = state);
      cb(state);
    });
  };
  const altGroups = new BrowserAltGroups({
    store: plugins,
    projectId: currentId,
    write: apply => session.write(apply),
    record: (label, step) => pushUndo({ label, projectId: currentId(), alternatives: step }),
    changed: (method, step) => {
      notifyTracks(step.pluginId, step.sceneId);
      changes.documentChanged(currentId(), ['tracks']);
      changes.toolExecuted(`pluginHost.${method}`, undefined);
    },
  });
  const trackCopies = new BrowserTrackCopies({
    store: plugins,
    project: () => loadBrowserProjectState(currentId()),
    bpm: () => audioEngine.getState().bpm,
    write: apply => session.write(apply),
    copied: (track) => {
      recordTrackStep('Import track', track.pluginId, track.sceneId, track.id, null);
      notifyTracks(track.pluginId, track.sceneId);
      audioEngine.syncTracks(plugins.listAllTracks());
      changes.documentChanged(currentId(), ['tracks']);
      changes.toolExecuted('pluginHost.importTrack', undefined);
    },
  });
  audioEngine.setAltRotationHost({
    isPinned: groupId => {
      const sceneId = loadBrowserProjectState(currentId()).activeSceneId;
      return !!sceneId && altGroups.isPinned(sceneId, groupId);
    },
    changed: ids => ids.forEach(tellTrackState),
  });
  const hasEntry = (stack: UndoEntry[]): boolean => stack.at(-1)?.projectId === currentId();
  /** Why there is no step to take back, when the history once had more. The words are Desktop's. */
  const olderStepsGone = (): string | null => (olderDropped && !hasEntry(undoStack) ? 'The older steps are no longer kept.' : null);
  const stepHistory = (direction: 'undo' | 'redo') => {
    const [from, to] = direction === 'undo' ? [undoStack, redoStack] : [redoStack, undoStack];
    const entry = from.at(-1);
    if (!entry || !hasEntry(from)) {
      const notice = direction === 'undo' ? olderStepsGone() : null;
      return { ok: false, success: false, error: `nothing_to_${direction}`, ...(notice ? { notice } : {}) };
    }
    try {
      if ('track' in entry) {
        const step = entry.track;
        if (!loadBrowserProjectState(entry.projectId).scenes[step.sceneId]) throw new Error('Missing track scene');
        const target = direction === 'undo' ? step.before : step.after;
        if (!plugins.setTrackState(step.pluginId, step.id, step.sceneId, target)) {
          throw new Error('Could not ' + direction + ' ' + entry.label.toLowerCase());
        }
        notifyTracks(step.pluginId, step.sceneId);
        audioEngine.syncTracks(plugins.listAllTracks());
        // Notes changed under any frozen render: the same signal a note write sends.
        if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('sas:freeze-changed'));
      } else if ('tracks' in entry) {
        if (!setTracks(entry.tracks, direction === 'undo' ? 'before' : 'after')) {
          throw new Error('Could not ' + direction + ' ' + entry.label.toLowerCase());
        }
      } else if ('alternatives' in entry) {
        const { pluginId, sceneId, before, after } = entry.alternatives;
        if (!loadBrowserProjectState(entry.projectId).scenes[sceneId]) throw new Error('Missing track scene');
        plugins.setAltMemberships(sceneId, direction === 'undo' ? before : after);
        notifyTracks(pluginId, sceneId);
      } else if ('mix' in entry) {
        if (!putTrackMix(plugins, entry.mix, direction === 'undo' ? 'before' : 'after')) throw new Error('Missing track');
        notifyTracks(entry.mix.pluginId, entry.mix.sceneId);
        audioEngine.syncTracks(plugins.listAllTracks());
        tellTrackState(entry.mix.trackId);
      } else if ('projectData' in entry) {
        const { pluginId, key, before, after } = entry.projectData;
        plugins.setProjectData(pluginId, key, direction === 'undo' ? before : after);
      } else if ('sound' in entry) {
        // Only the preset: the panel's own data on the track, such as its sound history, stays as it is.
        const { pluginId, sceneId, trackId, before, after, samplePaths } = entry.sound;
        const sample = samplePaths && { path: samplePaths[direction === 'undo' ? 'before' : 'after'] };
        if (!plugins.setTrackPreset(trackId, sceneId, direction === 'undo' ? before : after, sample)) throw new Error('Missing track');
        notifyTracks(pluginId, sceneId);
      } else if ('removed' in entry) {
        const { scenes } = loadBrowserProjectState(entry.projectId);
        if (entry.removed.some(({ track }) => !scenes[track.sceneId])) throw new Error('Missing track scene');
        // The last one that went is the first to come back, so each finds its own place.
        const all = direction === 'undo' ? [...entry.removed].reverse() : entry.removed;
        const changed = plugins.transition([], () => ({
          success: all.every((one) => (direction === 'undo' ? plugins.restoreTrack(one) : plugins.removeTrack(one.track.pluginId, one.track.id, one.track.sceneId).removed)),
        }));
        if (!changed.success) throw new Error('Could not ' + direction + ' track deletion');
        for (const { track } of all) notifyTracks(track.pluginId, track.sceneId);
      } else if ('scene' in entry) {
        const { added, shown } = entry.scene;
        putScene(entry.projectId, entry.scene, added === (direction === 'redo'), direction === 'undo' ? shown.before : shown.after);
        void arrangement.stop(true);
        const seeded = ensureDefaultBrowserScene(entry.projectId, audioEngine.getState().bpm);
        syncActiveSceneChords({ audioEngine, scenes: seeded.scenes, activeSceneId: seeded.activeSceneId });
        audioEngine.syncTracks(plugins.listAllTracks());
        window.dispatchEvent(new CustomEvent('sas:freeze-changed'));
      } else {
        const snap = cloneSnap(direction === 'undo' ? entry.before : entry.after);
        const shown = loadBrowserProjectState(entry.projectId).scenes;
        // The Arranger owns its own history, independent of Compose edits.
        snap.arrangement = loadBrowserProjectState(entry.projectId).arrangement;
        const [to, back] = direction === 'undo' ? ['before', 'after'] as const : ['after', 'before'] as const;
        const faded = putFades(entry.fades ?? [], to);
        if (!faded.success) throw new Error(faded.error);
        const saved = saveBrowserProjectState(snap);
        if (!saved.success) {
          putFades(entry.fades ?? [], back);
          throw new Error(saved.error);
        }
        if (typeof snap.bpm === 'number') audioEngine.setTempo(snap.bpm);
        const seeded = ensureDefaultBrowserScene(entry.projectId, audioEngine.getState().bpm);
        syncActiveSceneChords({ audioEngine, scenes: seeded.scenes, activeSceneId: seeded.activeSceneId });
        audioEngine.syncTracks(plugins.listAllTracks());
        window.dispatchEvent(new CustomEvent('sas:freeze-changed'));
        for (const [id, scene] of Object.entries(snap.scenes)) {
          const levelDb = scene.levelDb ?? 0;
          if (levelDb !== (shown[id]?.levelDb ?? 0)) changes.sceneLevelChanged(id, levelDb);
        }
      }
      from.pop();
      to.push(entry);
      emitUndoChanged();
      return { ok: true, success: true, label: entry.label };
    } catch (error) {
      return { ok: false, success: false, error: toErrorMessage(error) };
    }
  };
  /** Undo or redo through the write gate. A step that moved changes the document and the track lists. */
  const stepped = (direction: 'undo' | 'redo') => session.write(() => stepHistory(direction))
    .catch(e => ({ ok: false, ...refuse(e) }))
    .then((result) => {
      if (succeeded(result)) {
        changes.documentChanged(currentId(), ['history']);
        changes.toolExecuted(`undo.${direction}`, result);
      }
      return result;
    });

  async function selectScene(sceneId: string): Promise<boolean> {
    if (typeof sceneId !== 'string' || !sceneId.trim()) return false;
    // A queued write can outlive stem preparation. Cancel the request now
    // and stop an already playing timeline only once the switch commits.
    const scene = loadBrowserProjectState(currentId());
    if (!Object.hasOwn(scene.scenes, sceneId)) return false;
    const moving = scene.activeSceneId !== sceneId;
    if (moving) arrangement.cancelPreparation();
    return session.write(() => {
      const pid = currentId();
      const seeded = ensureDefaultBrowserScene(pid, audioEngine.getState().bpm);
      const st = loadBrowserProjectState(pid);
      if (!Object.prototype.hasOwnProperty.call(st.scenes, sceneId)) {
        return false;
      }
      const switching = st.activeSceneId !== sceneId;
      const previousSceneId = st.activeSceneId;
      st.activeSceneId = sceneId;
      if (!saveBrowserProjectState(st).success) return false;
      if (switching) void arrangement.stop(true);
      if (audioEngine.getState().playing) {
        // Electron parity: keep the playing scene running until its loop boundary and pre-warm the queued target.
        const playingId = (queuePlayingSceneId && Object.hasOwn(st.scenes, queuePlayingSceneId))
          ? queuePlayingSceneId
          : previousSceneId;
        if (sceneId === playingId) {
          sceneQueue.cancelQueue();
        } else if (switching) {
          sceneQueue.onQueue(playingId, sceneId, st);
        } else {
          sceneQueue.emit();
        }
        return true;
      }
      audioEngine.syncTracks(getBrowserPluginStateStore().listAllTracks());
      syncActiveSceneChords({ audioEngine, scenes: seeded.scenes, activeSceneId: sceneId });
      setPhaseLoopBars(st.scenes[sceneId]?.bars ?? 4);
      sceneQueue.emit();
      return true;
    }).then((switched) => {
      // Selecting the scene that is already active changes nothing and sends nothing.
      if (switched && moving) changes.documentChanged(currentId(), ['activeScene']);
      return switched;
    }).catch(() => false);
  }

  function saveLocalTempo(pid: string, bpm: number, undoStep?: string) {
    return edit('tempo', () => {
      if (pid !== currentId()) return superseded;
      if (!isTempoInRange(bpm)) return { success: false, error: tempoRangeMessage(bpm) };
      const locked = refusedTempo(browserBpmLockStatus(loadBrowserProjectState(pid), audioEngine.getState().bpm));
      if (locked) return locked;
      const result = saveTiming('Change tempo', pid, undoStep, () => persistProjectBpm(pid, bpm));
      if (result.success) audioEngine.setTempo(bpm);
      return result;
    });
  }

  /**
   * The scene a new track goes to: the one the panel shows, or the song's own while a panel has none for a moment. In a
   * scene that is not there it would be on the page and never be heard.
   */
  function sceneForNewTrack(asked: string | null | undefined): string {
    const { scenes, activeSceneId } = loadBrowserProjectState(currentId());
    const scene = asked?.trim() || activeSceneId;
    // A song that could not be read has none: the write that follows says so.
    const unread = Object.keys(scenes).length === 0;
    if (!scene || (!unread && !Object.hasOwn(scenes, scene))) throw new Error('This scene is no longer there. Choose a scene, and add the track again.');
    return scene;
  }

  async function setLocalTempo(bpm: number, undoStep?: string) {
    const result = await saveLocalTempo(currentId(), bpm, undoStep);
    return { success: result.success, bpm: audioEngine.getState().bpm, error: result.error, ...('lockStatus' in result ? { bpmLocked: true, lockStatus: result.lockStatus } : {}) };
  }

  // Resolve asynchronous opens against the latest request. Publish the active
  // scene only after both the project and its track data have been adopted.
  let bindingRequest = 0;
  const superseded = { success: false, error: 'Another song was opened in the meantime, so this was not done.' };
  let accountTurn: Promise<unknown> = Promise.resolve();
  /**
   * Stores the open song in the account. A commit replaces the whole song there, so it always carries all of it, tracks too.
   * One after another: two at once would name the same generation, and the second would be refused. Null: it was not stored.
   */
  const storeInAccount = (id: string, summary: string, bpm?: number): Promise<number | null> => {
    const mine = accountTurn.then(async () => {
      if (id !== currentId()) return null;
      if (onlyInAccount(id)) {
        warnMusician('Not saved to your account', NOT_IN_ACCOUNT.missing);
        return null;
      }
      let expected = getLastSyncedGeneration(id);
      if (!expected) {
        const detail = await studioFetch<StudioProjectDetail>(`/v1/studio/projects/${encodeURIComponent(id)}`);
        recordRemoteGeneration(id, detail?.meta?.current_generation);
        expected = getLastSyncedGeneration(id);
      }
      const authHeader = await getAuthHeader();
      if (!expected || id !== currentId()) return null;
      const snap = plugins.snapshot();
      const body = buildRemoteCommitBody(id, expected, summary, bpm, snap);
      const { uploaded } = await uploadProjectBlobsToCloud({ projectId: id, tracks: snap.tracks, authHeader });
      if (uploaded.length > 0) (body.mixer_graph as Record<string, unknown>).audio_blobs = uploaded;
      const { generation } = await studioFetch<{ generation?: number }>(`/v1/studio/projects/${encodeURIComponent(id)}/commit`, {
        method: 'POST', body: JSON.stringify(body),
      });
      recordRemoteGeneration(id, generation);
      writeSongPrint(id, songPrint(body));
      return generation ?? expected + 1;
    });
    accountTurn = mine.catch(() => undefined);
    return mine;
  };
  const changedDocument = (id: string): void => {
    session.adopt(id);
    undoStack.length = redoStack.length = 0;
    olderDropped = false;
    arrangement.reset();
    audioEngine.stop();
    sceneQueue.onStop();
    const seeded = ensureDefaultBrowserScene(id, DEFAULT_ENGINE_BPM, true);
    audioEngine.setTempo(seeded.project.tempo);
    audioEngine.syncTracks(plugins.listAllTracks());
    const scene = seeded.scenes.find(s => s.id === seeded.activeSceneId) ?? seeded.scenes[0];
    if (scene) {
      syncActiveSceneChords({ audioEngine, scenes: seeded.scenes, activeSceneId: scene.id });
      emitNewProjectSceneData(id, scene);
    }
    emitUndoChanged();
    emitProjectSwitched(id, seeded.project.name);
    // The panels list their tracks for a scene id, and the first scene of every Web project has the same id. So a
    // panel cannot see by itself that the project under it changed: tell it, as after any edit that changes which
    // tracks a scene has. Without this the last project's tracks stay on screen until a reload.
    changes.toolExecuted('project_switch', { success: true, projectId: id });
  };

  /** A saved file has the notes, the scenes and the sounds by name. What it cannot hold is said. */
  function tellWhatStays(id: string): void {
    const named = (type: string): string => plugins.listAllTracks()
      .filter(t => t.contentType === type || (type === 'sample' && parseOwnSound(t.meta?.presetId))).map(t => t.name).join(', ');
    const loops = named('sample');
    const audio = named('audio');
    const words = lyrics.hasWords();
    const animated = Object.values(loadBrowserProjectState(id).scenes).some((scene) => scene.animations);
    if (loops || audio || words || animated) {
      window.dispatchEvent(new CustomEvent('sas:plugin-toast', {
        detail: {
          pluginId: 'studio', type: 'warning', title: loops || audio ? 'The audio of this song stays on this computer' : 'Part of this song stays in this browser',
          message: [
            loops && `On another computer, import the files again to hear: ${loops}.`,
            audio && `Only this browser can play: ${audio}.`,
            words && 'The saved file does not hold the lyrics and the description of the song.',
            animated && 'The saved file does not hold what Animate does.',
          ].filter(Boolean).join(' '),
        },
      }));
    }
  }

  async function rehomeCloudProjectForCurrentUser(
    oldId: string,
    authHeader: Record<string, string>,
    desiredTitle?: string,
  ): Promise<{ success: boolean; projectId?: string; projectName?: string; filePath?: string; accountWarning?: string; error?: string }> {
    const existingRec = readLocalProjects().find((p) => p.id === oldId);
    if (!existingRec) {
      return { success: false, error: 'Project not found' };
    }
    // Its data is elsewhere: an empty song would take its place in the list.
    if (onlyInAccount(oldId)) {
      return { success: false, error: 'This song is not in the account that you are signed in with, and its data is not in this browser. Sign in with the account that made it.' };
    }
    const targetTitle = cutText((desiredTitle ?? existingRec.name ?? 'Untitled Lab Project').trim(), 200) || 'Untitled Lab Project';
    try {
      const created = await askForSong('/v1/studio/projects', 'POST', targetTitle);
      const meta = created?.meta;
      const newId = meta?.id ?? created?.projectId ?? created?.id;
      if (!newId) throw Error('Missing project ID from server');
      const initialGen = meta?.current_generation ?? 1;
      const resolvedName = cutText((meta?.title ?? created?.title ?? created?.name ?? targetTitle).trim(), 200) || targetTitle;
      const sourceState = loadBrowserProjectState(oldId);
      const copiedArrangement = sourceState.arrangement && copyArrangement(sourceState.arrangement, newId, resolvedName);
      const rec: BrowserProjectRecord = {
        id: newId,
        name: resolvedName,
        kind: 'core',
        origin: 'cloud',
        formatVersion: STUDIO_PROJECT_FORMAT_VERSION,
        updatedAt: meta?.updated_at ?? new Date().toISOString(),
      };

      const readStoredSnap = (pid: string): { tracks: BrowserPluginTrack[]; kv: Record<string, unknown> } => {
        try {
          const raw = localStorage.getItem(pluginSnapshotKey(pid));
          if (!raw) return { tracks: [], kv: {} };
          const parsed: unknown = JSON.parse(raw);
          if (!isRecordObject(parsed)) return { tracks: [], kv: {} };
          return {
            tracks: Array.isArray(parsed.tracks) ? (parsed.tracks as BrowserPluginTrack[]) : [],
            kv: isRecordObject(parsed.kv) ? parsed.kv : {},
          };
        } catch {
          return { tracks: [], kv: {} };
        }
      };

      let snapForCommit: { tracks: BrowserPluginTrack[]; kv: Record<string, unknown> } = { tracks: [], kv: {} };
      const rekeyed = await commit(() => {
        const wasActive = oldId === currentId();
        const snap = wasActive ? plugins.snapshot() : readStoredSnap(oldId);
        snapForCommit = snap;
        const existing = checkedProjects();
        return plugins.transition(
          [
            BROWSER_PROJECTS_KEY,
            projectStateKey(newId),
            projectStateKey(oldId),
            pluginSnapshotKey(newId),
            pluginSnapshotKey(oldId),
            leftUnreadKey(oldId),
          ],
          () => {
            if (wasActive) plugins.checkpoint(oldId);
            const savedState = saveBrowserProjectState({
              ...sourceState,
              projectId: newId,
              formatVersion: STUDIO_PROJECT_FORMAT_VERSION,
              origin: 'cloud',
              arrangement: copiedArrangement,
            });
            if (!savedState.success) return { success: false as const, error: savedState.error };
            const replaced = existing.some((p) => p.id === oldId)
              ? existing.map((p) => (p.id === oldId ? rec : p)).filter((p, i, arr) => arr.findIndex((x) => x.id === p.id) === i)
              : [rec, ...existing.filter((p) => p.id !== newId)];
            const listRes = writeLocalProjects(replaced);
            if (!listRes.ok) return { success: false as const, error: listRes.error };
            if (wasActive) {
              const copiedTracks = plugins.replaceSnapshot(snap, newId);
              if (!copiedTracks.success) return { success: false as const, error: copiedTracks.error };
              const pointer = writeActiveProjectId(newId);
              if (!pointer.ok) return { success: false as const, error: pointer.error };
            } else {
              try {
                localStorage.setItem(pluginSnapshotKey(newId), JSON.stringify(snap));
              } catch (err) {
                return { success: false as const, error: storageErrorWords(err) };
              }
            }
            if (newId !== oldId) {
              const stemPrefix = browserStorageKey('sas-stem-v1:');
              for (let i = localStorage.length - 1; i >= 0; i--) {
                const k = localStorage.key(i);
                if (!k || !k.startsWith(stemPrefix)) continue;
                try {
                  const tuple = JSON.parse(k.slice(stemPrefix.length)) as unknown;
                  if (Array.isArray(tuple) && tuple[0] === oldId) {
                    const val = localStorage.getItem(k);
                    if (val !== null) {
                      localStorage.setItem(`${stemPrefix}${JSON.stringify([newId, ...tuple.slice(1)])}`, val);
                    }
                    localStorage.removeItem(k);
                  }
                } catch {
                  // leave non-matching stem keys untouched
                }
              }
              try {
                localStorage.removeItem(projectStateKey(oldId));
                localStorage.removeItem(pluginSnapshotKey(oldId));
                localStorage.removeItem(leftUnreadKey(oldId));
              } catch {
                // ignore cleanup errors
              }
            }
            return { success: true as const, wasActive };
          },
        );
      });
      if (!rekeyed.success) return rekeyed;
      forgetRemoteGeneration(oldId);
      recordRemoteGeneration(newId, initialGen);
      if ('wasActive' in rekeyed && rekeyed.wasActive) {
        session.adopt(newId);
        emitProjectSwitched(newId, resolvedName);
        changes.toolExecuted('project_switch', { success: true, projectId: newId });
      }
      try {
        const blobSync = await uploadProjectBlobsToCloud({
          projectId: newId,
          tracks: snapForCommit.tracks,
          authHeader,
        });
        const body = buildRemoteCommitBody(newId, initialGen, 'Adopt project into active account', undefined, snapForCommit, blobSync.uploaded);
        const committed = await studioFetch<{ generation?: number }>(
          `/v1/studio/projects/${encodeURIComponent(newId)}/commit`,
          { method: 'POST', body: JSON.stringify(body) },
        );
        recordRemoteGeneration(newId, committed?.generation ?? initialGen + 1);
        writeSongPrint(newId, songPrint(body));
      } catch (commitErr) {
        console.warn('[studio-shim] rehomed project initial commit failed, keeping new cloud ID', {
          newId,
          error: toErrorMessage(commitErr),
        });
        return { success: true, projectId: newId, projectName: resolvedName, filePath: 'browser storage', accountWarning: NOT_IN_ACCOUNT.emptyCopy };
      }
      return { success: true, projectId: newId, projectName: resolvedName, filePath: 'Cloud' };
    } catch (err) {
      return { success: false, error: toErrorMessage(err) || 'Could not re-home project into active account.' };
    }
  }

  function adoptProject(
    rec: BrowserProjectRecord,
    request: number,
    imported?: () => { success: boolean; error?: string },
  ) {
    if (request !== bindingRequest) return superseded;
    const oldId = currentId();
    const { id } = rec;
    const switched = plugins.transition(
      [BROWSER_PROJECTS_KEY, projectStateKey(id), pluginSnapshotKey(oldId), leftUnreadKey(oldId)],
      () => {
        if (oldId !== id) plugins.leave(oldId);
        // The page can die between two writes. A song from a file is written whole before anything names it.
        const file = imported?.();
        if (file && !file.success) return file;
        const list = (): { ok: boolean; error?: string } => writeLocalProjects([rec, ...checkedProjects().filter(p => p.id !== id)]);
        for (const write of file ? [() => writeActiveProjectId(id), list] : [list, () => writeActiveProjectId(id)]) {
          const written = write();
          if (!written.ok) return { success: false, error: written.error };
        }
        const tracks = file ?? plugins.openSnapshot(id);
        if (!tracks.success) return tracks;
        // Not the engine's tempo: that is still the tempo of the project being left.
        ensureDefaultBrowserScene(id, DEFAULT_ENGINE_BPM, true);
        if (!localStorage.getItem(projectStateKey(id))) return { success: false, error: 'Could not store project' };
        return tracks;
      },
    );
    if (!switched.success) return switched;
    changedDocument(id);
    return { ...switched, kind: 'core', projectId: id, projectName: rec.name };
  }

  function notifyTracks(pluginId: string, sceneId?: string | null): void {
    audioEngine.syncTracks(getBrowserPluginStateStore().listAllTracks());
    window.dispatchEvent(new CustomEvent('sas:browser-plugin-tracks-changed', {
      detail: { pluginId, sceneId: sceneId ?? null },
    }));
    window.dispatchEvent(new CustomEvent('sas:freeze-changed'));
  }

  /** The key, meter, length, tempo and chords of a scene of the open project (the active one when none is named). */
  const sceneMusic = (activeSceneId?: string | null) => {
    const pid = currentId();
    const st = loadBrowserProjectState(pid);
    const sid =
      (activeSceneId && Object.hasOwn(st.scenes, activeSceneId) ? activeSceneId : null) ||
      st.activeSceneId ||
      Object.keys(st.scenes)[0] ||
      'scene-1';
    const sc = st.scenes[sid];
    const bars = typeof sc?.bars === 'number' && Number.isFinite(sc.bars) && sc.bars > 0 ? sc.bars : 4;
    const parsedTs = tryParseTimeSignature(sc?.timeSignature);
    const timeSignature = parsedTs ? formatMeter(parsedTs) : DEFAULT_TIME_SIGNATURE;
    const bpm = audioEngine.getState().bpm || 120;
    const key = sc?.key && typeof sc.key === 'object' ? sc.key : { tonic: 'C', mode: 'major' };
    const chords = Array.isArray(sc?.chords) ? sc.chords : [];
    return {
      bpm,
      bars,
      timeSignature,
      key: key.tonic,
      mode: key.mode,
      contractPrompt: sc?.contractPrompt ?? null,
      chords,
      chordProgression: browserHarmony(sc).timing,
      genre: typeof sc?.genre === 'string' ? sc.genre : '',
      sceneId: sid,
      sceneName: typeof sc?.name === 'string' ? sc.name : 'Scene 1',
    };
  };

  return {
    __isBrowserShim: true,
    ...fallbacks.namespaces,
    arrangement,
    undo: {
      canUndo: async () => hasEntry(undoStack),
      canRedo: async () => hasEntry(redoStack),
      undo: async () => stepped('undo'),
      redo: async () => stepped('redo'),
      olderStepsGone: async () => olderStepsGone(),
    },
    capabilities: {
      isWeb: true,
      supportsNativeVst: false,
      supportsNativeSurge: false,
      supportsLocalFs: false,
      supportsWebAudio: true,
      supportsTransitions: true,
      supportsOpfs: typeof navigator !== 'undefined' && typeof navigator.storage?.getDirectory === 'function',
    },
    store,
    deck,
    auth: {
      hasToken: async () => {
        const hdr = await getAuthHeader();
        return { success: true, hasToken: Boolean(hdr.Authorization) };
      },
      isTokenExpired: async () => false,
      clerkLogin: async () => {
        noteSignInAsked();
        const win = window as unknown as { __SAS_CLERK_OPEN_SIGN_IN__?: () => void };
        if (typeof win.__SAS_CLERK_OPEN_SIGN_IN__ !== 'function') {
          await initBrowserClerk();
        }
        if (typeof win.__SAS_CLERK_OPEN_SIGN_IN__ === 'function') {
          win.__SAS_CLERK_OPEN_SIGN_IN__();
          return { success: false, pending: true, code: 'AUTH_PENDING' };
        }
        // Clerk's dialog could not be set up in this tab: the gateway's sign-in page, in a new tab.
        return openSignInTab(getGatewayBase());
      },
      clerkCancelLogin: async () => ({ success: true }),
      clerkLogout: async () => {
        const win = window as unknown as {
          __SAS_CLERK_LOGOUT__?: () => Promise<void>;
          Clerk?: { signOut?: () => Promise<void> };
        };
        try {
          if (typeof win.__SAS_CLERK_LOGOUT__ === 'function') {
            await win.__SAS_CLERK_LOGOUT__();
          } else if (typeof win.Clerk?.signOut === 'function') {
            await win.Clerk.signOut();
          }
        } catch {
          // Always clear local cached token even if Clerk signOut rejects
        }
        try {
          localStorage.removeItem(`${STORE_PREFIX}auth_token`);
        } catch {
          // ignore
        }
        return { success: true };
      },
      copyPendingAuthUrl: async () => copySignInLink(getGatewayBase()),
      ...fallbacks.authExtensions,
    },
    invoke: async (channel: string, ...args: unknown[]) => {
      if (ownSamples.handles(channel)) return ownSamples.invoke(channel, args);
      if (starterPacks.handles(channel)) return starterPacks.invoke(channel, args);
      return unsupportedOnWeb('Desktop IPC')();
    },
    gateway: {
      getUser: async () => {
        const hdr = await getAuthHeader();
        if (!hdr.Authorization) {
          return {
            success: false,
            error: hasClerkAccount() ? 'session_refreshing' : 'unauthenticated',
            errorCategory: hasClerkAccount() ? 'unreachable' : 'no_token',
          };
        }
        try {
          const data = await studioFetch('/v1/me');
          return { success: true, data };
        } catch (err) {
          return {
            success: false,
            error: err instanceof Error ? err.message : 'auth_failed',
            errorCategory: profileFailure(err),
          };
        }
      },
      getUsage: async () => {
        const hdr = await getAuthHeader();
        if (!hdr.Authorization) {
          return { success: false, error: 'unauthenticated', errorCategory: 'no_token' };
        }
        try {
          // The service wraps the tokens beside the audio; Settings reads them flat, as Desktop's main process gives them.
          const { tier, tier_display_name, tokens } = await studioFetch<{ tier: string; tier_display_name: string; tokens: Record<string, unknown> }>('/v1/me/usage');
          return { success: true, data: { tier, tier_display_name, ...tokens } };
        } catch (err) {
          return {
            success: false,
            error: err instanceof Error ? err.message : 'auth_failed',
            errorCategory: profileFailure(err),
          };
        }
      },
      onAuthExpired: account.onAuthExpired,
      onTokenLimitExceeded: account.onTokenLimitExceeded,
      chatCompletion: async (payload: Record<string, unknown>) =>
        callGatewayJson('/v1/openai/chat/completions', payload, 'POST'),
      geminiChatCompletion: async (payload: Record<string, unknown>) =>
        callGatewayJson('/v1/gemini/chat/completions', payload, 'POST'),
      embedText: async (payload: Record<string, unknown>) =>
        callGatewayJson('/v1/embed/text', payload, 'POST'),
      generateLyria: async (payload: Record<string, unknown>) =>
        callGatewayJson('/v1/lyria/generate', payload, 'POST'),
    },
    binding: {
      getState: async () => {
        await relisted;
        const projects = readLocalProjects().map(normalizeProjectRecord);
        const activeId = currentId();
        const active = activeId ? projects.find((p) => p.id === activeId) ?? null : null;
        const formatVersion = active?.formatVersion ?? STUDIO_PROJECT_FORMAT_VERSION;
        const newerFormatBanner = active && formatVersion > STUDIO_PROJECT_FORMAT_VERSION
          ? {
              severity: 'warning' as const,
              title: `Newer format (v${formatVersion})`,
              message: 'This project was saved by a newer Lab version. Some data may not load.',
            }
          : null;
        return {
          success: true,
          state: active ? 'BOUND_CONNECTED' : 'UNBOUND',
          // The page listens for a sign-in that runs out, and for a new plan, only while a song can be worked on.
          canOperate: active !== null,
          boundProject: active
            ? {
                projectId: active.id,
                projectName: active.name,
                path: '',
                documentId: active.id,
                kind: 'core' as const,
                origin: active.origin,
                formatVersion,
                readOnly: false,
                banner: newerFormatBanner,
              }
            : null,
          projects,
          error: null,
        };
      },
      listProjects: async () => {
        // The page greys a song out whose file is gone. A song of the browser or of the account is no file, and is always there.
        const there = <T extends object>(project: T) => ({ ...project, fileExists: true });
        await relisted;
        const hdr = await getAuthHeader();
        if (hdr.Authorization) {
          try {
            const remote = await studioFetch<{ projects?: StudioProjectMeta[] }>('/v1/studio/projects');
            if (Array.isArray(remote?.projects)) {
              // Songs that are only in this browser belong to the list, too.
              const remoteIds = new Set(remote.projects.map((r) => r.id));
              const here = readLocalProjects()
                .filter((rec) => !remoteIds.has(rec.id) && isLocalOnlyProjectRecord(rec))
                .map(normalizeProjectRecord);
              const projects = [...remote.projects.map(mapRemoteProjectMeta), ...here].map(there);
              return { success: true, projects, firstVisit: projects.length === 0 && nothingHere() };
            }
          } catch (err) {
            console.warn('[studio-shim] listProjects failed, using local fallback', {
              error: toErrorMessage(err),
            });
          }
          return { success: true, projects: readLocalProjects().map(normalizeProjectRecord).map(there) };
        }
        return { success: true, projects: readLocalProjects().map(normalizeProjectRecord).map(there), firstVisit: nothingHere() };
      },
      newProject: opensProject(async (payload?: Record<string, unknown>) => {
        // The song that a first visit opens by itself gives way to every song that somebody opens.
        const byItself = payload?.firstVisit === true, givesWay = { success: false, cancelled: true };
        if (byItself && (openings.size > 0 || !nothingHere())) return givesWay;
        const request = byItself ? bindingRequest : ++bindingRequest;
        const adopt = (rec: BrowserProjectRecord) => commit(() => (byItself && !nothingHere() ? givesWay : adoptProject(rec, request)));
        const rawName =
          typeof payload?.title === 'string' && payload.title.trim()
            ? payload.title.trim()
            : typeof payload?.name === 'string' && payload.name.trim()
              ? payload.name.trim()
              : 'Untitled Lab Project';
        const name = cutText(rawName, 200);
        const hdr = await getAuthHeader();
        if (hdr.Authorization) {
          try {
            const created = await askForSong('/v1/studio/projects', 'POST', name);
            const meta = created?.meta;
            const id = meta?.id ?? created?.projectId ?? created?.id;
            if (!id) throw Error('Missing project ID from server');
            if (meta?.current_generation) recordRemoteGeneration(id, meta.current_generation);
            const resolvedName = (meta?.title ?? created?.title ?? created?.name ?? name).trim() || name;
            const rec: BrowserProjectRecord = {
              id,
              name: resolvedName,
              kind: 'core',
              origin: 'cloud',
              formatVersion: STUDIO_PROJECT_FORMAT_VERSION,
              updatedAt: meta?.updated_at ?? new Date().toISOString(),
            };
            const made = await adopt(rec);
            if (made.success) writeSongPrint(id, songPrint(buildRemoteCommitBody(id, 1, '', undefined, plugins.snapshot()))); // nobody has changed it yet
            return made;
          } catch (err) {
            console.warn('[studio-shim] newProject failed, using local fallback', {
              error: toErrorMessage(err),
            });
          }
        }
        return adopt({
          id: availableId('browser'),
          name,
          kind: 'core',
          origin: 'local',
          formatVersion: STUDIO_PROJECT_FORMAT_VERSION,
          updatedAt: new Date().toISOString(),
        });
      }),
      // `unsaved`: what to open when the account has a newer version and this browser has changes that it lacks.
      openProject: opensProject(async (id: string, unsaved?: 'keep' | 'account') => {
        const request = ++bindingRequest;
        const hdr = await getAuthHeader();
        if (request !== bindingRequest) return superseded;
        try { session.assertCurrent(); } catch (error) { return refuse(error); }
        // Picking the active song again must not replace its current working
        // copy with an older checkpoint or discard the user's edit history.
        if (id === currentId() && !onlyInAccount(id)) {
          const current = readLocalProjects().find(project => project.id === id);
          if (current) return { success: true, kind: 'core', projectId: id, projectName: current.name };
        }
        if (hdr.Authorization && !isLocalOnlyProject(id)) {
          try {
            const detail = await studioFetch<StudioProjectDetail>(`/v1/studio/projects/${encodeURIComponent(id)}`);
            const remoteGen = detail?.meta?.current_generation;
            const prevSyncedGen = getLastSyncedGeneration(id);
            const hasLocalState = !onlyInAccount(id);
            const lastSame = readSongPrints()[id];
            // Without a print it is not certain which version this browser has: the list of songs once noted the account's.
            const maybeNewer = typeof remoteGen === 'number' && (prevSyncedGen === undefined || remoteGen > prevSyncedGen || !lastSame);
            const here = hasLocalState && maybeNewer ? storedSongPrint(id) : null;
            const there = here && detail ? songPrint(detail) : null;
            // A version that says nothing about the arrangement is the same as any.
            const saysArrangement = isRecordObject(detail?.scenes) && 'arrangement_edited' in detail.scenes;
            const same = !!here && !!there && here.music === there.music && (!saysArrangement || here.arrangement === there.arrangement);
            const isRemoteNewer = maybeNewer && !same;
            const name = detail?.meta?.title ?? detail?.title ?? detail?.name ??
              readLocalProjects().find(p => p.id === id)?.name ?? 'Untitled Lab Project';
            const hydration = (!hasLocalState || isRemoteNewer) && detail
              ? extractRemoteHydration(detail, id)
              : null;
            if (hydration && (hydration.state || hydration.pluginSnapshot) && here && !samePrint(here, lastSame) && unsaved !== 'account') {
              if (unsaved !== 'keep') return { success: false, cancelled: true, unsavedHere: { name }, error: UNSAVED_HERE };
              // Save goes on naming an older version than the account's, so it is refused there.
              if (remoteGen && !(prevSyncedGen !== undefined && prevSyncedGen < remoteGen)) recordRemoteGeneration(id, remoteGen - 1);
              const mine = readLocalProjects().find((p) => p.id === id);
              return await commit(() => adoptProject(normalizeProjectRecord(mine ?? { id, name, kind: 'core', updatedAt: new Date().toISOString(), origin: 'cloud' }), request));
            }
            if (hydration && hydration.audioBlobs.length > 0) {
              await hydrateProjectBlobsFromCloud({
                projectId: id,
                blobs: hydration.audioBlobs,
                authHeader: hdr,
              }).catch((err) => {
                console.warn('[studio-shim] blob hydration incomplete', { id, error: toErrorMessage(err) });
              });
            }
            const hydrateFromRemote = hydration && (hydration.state || hydration.pluginSnapshot)
              ? () => {
                  if (hydration.state) {
                    const savedState = saveBrowserProjectState(hydration.state);
                    if (!savedState.success) return { success: false, error: savedState.error };
                  }
                  if (hydration.pluginSnapshot) {
                    return plugins.replaceSnapshot(hydration.pluginSnapshot, id);
                  }
                  return { success: true };
                }
              : undefined;
            const adopted = await commit(() =>
              adoptProject(
                {
                  id,
                  name,
                  kind: 'core',
                  origin: 'cloud',
                  formatVersion: hydration?.formatVersion ?? STUDIO_PROJECT_FORMAT_VERSION,
                  updatedAt: detail?.meta?.updated_at ?? new Date().toISOString(),
                },
                request,
                hydrateFromRemote,
              ),
            );
            if (adopted.success) localStorage.removeItem(standInKey(id));
            if (adopted.success && remoteGen) recordRemoteGeneration(id, remoteGen);
            // An arrangement that the account does not have stays one that is not saved there.
            if (adopted.success && detail && (hydrateFromRemote || same)) {
              writeSongPrint(id, { ...songPrint(buildRemoteCommitBody(id, 1, '', undefined, plugins.snapshot())), arrangement: songPrint(detail).arrangement });
            }
            return adopted;
          } catch (err) {
            if (err instanceof StudioApiError && (err.status === 403 || err.status === 404)) {
              forgetRemoteGeneration(id);
            }
            console.warn('[studio-shim] openProject failed, using local lookup', {
              id,
              error: toErrorMessage(err),
            });
          }
        }
        const found = readLocalProjects().find((p) => p.id === id);
        if (!found) return { success: false, error: 'Project not found' };
        if (onlyInAccount(id)) {
          return { success: false, error: 'This song is in your account, and its data is not in this browser. Your account could not be reached: check your connection and that you are signed in, then try again.' };
        }
        return commit(() => adoptProject(normalizeProjectRecord(found), request));
      }),
      openProjectFile: async () => {
        const request = ++bindingRequest;
        const picked = await pickLocalProjectFile();
        if (request !== bindingRequest) return superseded;
        if (picked.canceled) {
          return { success: false, canceled: true, error: 'Open cancelled' };
        }
        const refuse = (error: string) => {
          emitOpenErrorToast(error);
          return { success: false, error };
        };
        if (picked.bytes ? isDesktopProject(picked.bytes) : hasDesktopProjectName(picked.fileName)) return refuse(DESKTOP_PROJECT_MESSAGE);
        if (!picked.bytes) return refuse('The browser could not read this file. Check that it is still there, then try again.');
        const parsed = parseSasplayZip(picked.bytes);
        if (!parsed.ok) return refuse(hasDesktopProjectName(picked.fileName) ? DESKTOP_PROJECT_MESSAGE : parsed.error);
        const result = await opensProject(() => commit(() => {
          const { project } = parsed;
          const id = availableId('web', project.projectId);
          const imported = id === project.projectId ? project : {
            ...project, projectId: id,
            arrangement: project.arrangement && copyArrangement(project.arrangement, id, project.projectName),
          };
          return adoptProject({
            id, name: project.projectName, kind: 'core', origin: 'local', fileName: picked.fileName,
            updatedAt: new Date().toISOString(),
          }, request, () => restoreSasplayProject(imported, { storage: localStorage, pluginStore: plugins }));
        }))();
        if (!result.success) emitOpenErrorToast(result.error ?? 'Failed to restore project');
        return result;
      },
      onSaveProgress: (listener: (event: ProjectSaveProgressEvent) => void): Unsub => {
        saveListeners.add(listener);
        return () => { saveListeners.delete(listener); };
      },
      saveProject: async () => {
        const activeId = currentId();
        const localResult = await commitSave(activeId, () => {
          const projects = checkedProjects();
          const active = projects.find((p) => p.id === activeId);
          const now = new Date().toISOString();
          return plugins.transition([BROWSER_PROJECTS_KEY, pluginSnapshotKey(activeId)], () => {
            plugins.checkpoint(activeId);
            if (active) {
              const saved = writeLocalProjects(projects.map(p =>
                p.id === activeId ? { ...p, updatedAt: now } : p));
              if (!saved.ok) return { success: false, error: saved.error };
            }
            return {
              success: true,
              projectId: activeId,
              projectName: active?.name ?? 'Untitled Lab Project',
              filePath: active?.fileName ?? 'browser storage',
            };
          });
        });
        if (!localResult.success) return localResult;
        if (isLocalOnlyProject(activeId)) return localResult;
        const onlyHere = (accountWarning: string) => ({ ...localResult, accountWarning });
        if (onlyInAccount(activeId)) return onlyHere(NOT_IN_ACCOUNT.missing);
        const hdr = await getAuthHeader();
        if (!hdr.Authorization) return onlyHere(NOT_IN_ACCOUNT.signedOut);
        try {
          if (await storeInAccount(activeId, 'Save project') !== null) return { ...localResult, filePath: 'Cloud' };
        } catch (err) {
          if (err instanceof StudioApiError && (err.status === 403 || err.status === 404)) {
            const rehomed = await rehomeCloudProjectForCurrentUser(activeId, hdr);
            if (rehomed.success) return rehomed;
          }
          console.warn('[studio-shim] remote saveProject commit failed, keeping local save', {
            projectId: activeId,
            error: toErrorMessage(err),
          });
          return { ...onlyHere(whyNotInAccount(err)), ...(err instanceof StudioApiError && err.status === 409 ? { accountNewer: true } : {}) };
        }
        // Another song was opened before its turn came.
        return localResult;
      },
      saveProjectAs: async (projectId?: string) => {
        const targetId = projectId || currentId();
        if (targetId !== currentId()) return superseded;
        try { session.assertCurrent(); } catch (error) { return refuse(error); }
        const current = readLocalProjects().find((p) => p.id === targetId);
        const defaultName = current?.name ?? 'Untitled Lab Project';
        const entered = typeof window !== 'undefined' && typeof window.prompt === 'function'
          ? window.prompt('Save project as:', defaultName)
          : defaultName;
        if (entered === null) {
          return { success: false, canceled: true };
        }
        const projectName = cutText(entered.trim() || defaultName, 200) || defaultName;
        const request = ++bindingRequest;
        const hdr = await getAuthHeader();

        // Signed-in SaaS Save As: create a real cloud project copy (no ZIP download).
        if (hdr.Authorization) {
          try {
            const created = await askForSong('/v1/studio/projects', 'POST', projectName);
            const meta = created?.meta;
            const newId = meta?.id ?? created?.projectId ?? created?.id;
            if (!newId) throw Error('Missing project ID from server');
            const initialGen = meta?.current_generation ?? 1;
            const resolvedName = (meta?.title ?? created?.title ?? created?.name ?? projectName).trim() || projectName;
            const snap = plugins.snapshot();
            const sourceState = loadBrowserProjectState(targetId);
            const copied = sourceState.arrangement && copyArrangement(sourceState.arrangement, newId, resolvedName);
            const rec: BrowserProjectRecord = {
              id: newId,
              name: resolvedName,
              kind: 'core',
              origin: 'cloud',
              formatVersion: STUDIO_PROJECT_FORMAT_VERSION,
              updatedAt: meta?.updated_at ?? new Date().toISOString(),
            };
            const adopted = await commitSave(targetId, () => {
              if (request !== bindingRequest || targetId !== currentId()) return superseded;
              const existing = checkedProjects();
              return plugins.transition(
                [BROWSER_PROJECTS_KEY, projectStateKey(newId), pluginSnapshotKey(targetId)],
                () => {
                  plugins.checkpoint(targetId);
                  const savedState = saveBrowserProjectState({
                    ...sourceState,
                    projectId: newId,
                    formatVersion: STUDIO_PROJECT_FORMAT_VERSION,
                    origin: 'cloud',
                    arrangement: copied,
                  });
                  if (!savedState.success) return { success: false, error: savedState.error };
                  const listRes = writeLocalProjects([rec, ...existing.filter(p => p.id !== newId)]);
                  if (!listRes.ok) return { success: false, error: listRes.error };
                  const copiedTracks = plugins.replaceSnapshot(snap, newId);
                  if (!copiedTracks.success) return { success: false, error: copiedTracks.error };
                  const pointer = writeActiveProjectId(newId);
                  if (!pointer.ok) return { success: false, error: pointer.error };
                  return { success: true, kind: 'core' as const, projectId: newId, projectName: resolvedName, filePath: 'Cloud' };
                },
              );
            });
            if (!adopted.success) return adopted;
            recordRemoteGeneration(newId, initialGen);
            changedDocument(newId);
            // From here on the copy is the open song: what fails now is only its way to the account.
            try {
              const blobSync = await uploadProjectBlobsToCloud({
                projectId: newId,
                tracks: snap.tracks,
                authHeader: hdr,
              });
              const body = buildRemoteCommitBody(newId, initialGen, 'Save As', undefined, snap, blobSync.uploaded);
              const committed = await studioFetch<{ generation?: number }>(
                `/v1/studio/projects/${encodeURIComponent(newId)}/commit`,
                { method: 'POST', body: JSON.stringify(body) },
              );
              recordRemoteGeneration(newId, committed?.generation ?? initialGen + 1);
              writeSongPrint(newId, songPrint(body));
            } catch (err) {
              console.warn('[studio-shim] the copy could not be sent to the account', { newId, error: toErrorMessage(err) });
              return { ...adopted, filePath: 'browser storage', accountWarning: NOT_IN_ACCOUNT.emptyCopy };
            }
            return adopted;
          } catch (err) {
            console.warn('[studio-shim] cloud saveProjectAs failed, falling back to local copy', {
              error: toErrorMessage(err),
            });
          }
        }

        return commitSave(targetId, () => {
          if (request !== bindingRequest || targetId !== currentId()) return superseded;
          const existing = checkedProjects();
          const id = availableId('web');
          const rec: BrowserProjectRecord = {
            id,
            name: projectName,
            kind: 'core',
            origin: 'local',
            formatVersion: STUDIO_PROJECT_FORMAT_VERSION,
            updatedAt: new Date().toISOString(),
          };
          const saved = plugins.transition(
            [BROWSER_PROJECTS_KEY, projectStateKey(id), pluginSnapshotKey(targetId)],
            () => {
              plugins.checkpoint(targetId);
              const st = audioEngine.getState();
              const sourceState = loadBrowserProjectState(targetId);
              const copied = sourceState.arrangement && copyArrangement(sourceState.arrangement, id, projectName);
              const state = saveBrowserProjectState({ ...sourceState, projectId: id, arrangement: copied });
              if (!state.success) return { success: false, error: state.error };
              const tracks = plugins.listAllTracks().filter(t => Object.hasOwn(sourceState.scenes, t.sceneId))
                .map(track => exportSasplayTrack(track, plugins));
              return performBrowserSaveProjectAs({
                projectId: id,
                sourceProjectId: targetId,
                projectName,
                bpm: st.bpm,
                beatsPerBar: st.beatsPerBar,
                tracks,
                persistProjects: () => writeLocalProjects([rec, ...existing]),
                persistActiveProject: () => {
                  const copiedTracks = plugins.replaceSnapshot(plugins.snapshot(), id);
                  return copiedTracks.success ? writeActiveProjectId(id) : { ok: false, error: copiedTracks.error };
                },
                buildZip: input => buildSasplayZip({ ...input, arrangement: copied }),
              });
            },
          );
          if (saved.success) {
            changedDocument(id);
            tellWhatStays(id);
          }
          return saved;
        });
      },
      renameProject: async (projectId: string, newName: string) => {
        const trimmed = cutText((newName ?? '').trim(), 200);
        if (!projectId) return { success: false, error: 'Missing project' };
        if (!trimmed) return { success: false, error: 'Project name cannot be empty.' };
        const hdr = await getAuthHeader();
        if (hdr.Authorization && !isLocalOnlyProject(projectId)) {
          try {
            await askForSong(`/v1/studio/projects/${encodeURIComponent(projectId)}`, 'PATCH', trimmed);
          } catch (err) {
            if (err instanceof StudioApiError && (err.status === 403 || err.status === 404)) {
              const rehomed = await rehomeCloudProjectForCurrentUser(projectId, hdr, trimmed);
              if (!rehomed.success && onlyInAccount(projectId)) return { success: false, error: rehomed.error };
              if (rehomed.success) {
                return {
                  success: true,
                  projectId: rehomed.projectId,
                  projectName: rehomed.projectName,
                };
              }
            }
            return { success: false, error: toErrorMessage(err) || 'Could not rename cloud project.' };
          }
        }
        const res = await commit(() => {
          const projects = checkedProjects();
          if (!projects.some(p => p.id === projectId)) {
            return { success: false, error: 'Project not found' };
          }
          const now = new Date().toISOString();
          const saved = writeLocalProjects(
            projects.map(p => p.id === projectId ? { ...p, name: trimmed, updatedAt: now } : p),
          );
          if (!saved.ok) return { success: false, error: saved.error };
          return { success: true, projectId, projectName: trimmed };
        });
        if (res.success && currentId() === projectId) {
          emitProjectSwitched(projectId, trimmed);
        }
        return res;
      },
      exportSasplayFile: async () => {
        const targetId = currentId();
        const projects = readLocalProjects();
        const current = projects.find((p) => p.id === targetId);
        const projectName = current?.name ?? 'Untitled Lab Project';
        const st = audioEngine.getState();
        const sourceState = loadBrowserProjectState(targetId);
        const tracks = plugins.listAllTracks()
          .filter(t => Object.hasOwn(sourceState.scenes, t.sceneId))
          .map(track => exportSasplayTrack(track, plugins));
        const zip = buildSasplayZip({
          projectId: targetId,
          projectName,
          bpm: st.bpm,
          beatsPerBar: st.beatsPerBar,
          activeSceneId: sourceState.activeSceneId,
          scenes: Object.values(sourceState.scenes).map((scene) => ({ ...scene })),
          tracks,
          arrangement: sourceState.arrangement,
        });
        if (zip.blobUrl && typeof document !== 'undefined') {
          try {
            const a = document.createElement('a');
            a.href = zip.blobUrl;
            a.download = zip.fileName;
            a.rel = 'noopener';
            document.body.appendChild(a);
            a.click();
            a.remove();
          } finally {
            URL.revokeObjectURL(zip.blobUrl);
          }
        }
        tellWhatStays(targetId);
        return { success: true, filePath: zip.fileName };
      },
      removeProject: async (projectId?: string) => {
        if (!projectId) return { success: false, error: 'Missing project' };
        const hdr = await getAuthHeader();
        if (hdr.Authorization && !isLocalOnlyProject(projectId)) {
          try {
            await studioFetch<{ deleted?: boolean }>(`/v1/studio/projects/${encodeURIComponent(projectId)}`, {
              method: 'DELETE',
            });
          } catch (err) {
            if (!(err instanceof StudioApiError && (err.status === 404 || err.status === 403))) {
              return {
                success: false,
                error: 'Could not delete cloud project. Check your connection and try again.',
              };
            }
            forgetRemoteGeneration(projectId);
          }
        }
        return commit(() => {
          const projects = checkedProjects();
          if (!projects.some(p => p.id === projectId)) return { success: false, error: 'Project not found' };
          const remaining = projects.filter(p => p.id !== projectId);
          const active = currentId() === projectId;
          const next = remaining.find(({ id }) => !onlyInAccount(id));
          const nextId = next?.id ?? 'browser-default';
          ++bindingRequest;
          const removed = plugins.transition(
            [BROWSER_PROJECTS_KEY, projectStateKey(projectId), pluginSnapshotKey(projectId), leftUnreadKey(projectId)],
            () => {
              const saved = writeLocalProjects(remaining);
              if (!saved.ok) return { success: false, error: saved.error };
              localStorage.removeItem(pluginSnapshotKey(projectId));
              localStorage.removeItem(leftUnreadKey(projectId));
              localStorage.removeItem(standInKey(projectId));
              forgetRemoteGeneration(projectId);
              // The open song keeps its scenes until another one is open: a page that dies here finds it whole.
              if (active) {
                const pointer = writeActiveProjectId(next?.id ?? null);
                if (!pointer.ok) return { success: false, error: pointer.error };
                const opened = plugins.openSnapshot(nextId);
                if (!opened.success) return opened;
              }
              return deleteBrowserProjectState(projectId).success ? { success: true } : { success: false, error: 'Could not remove project' };
            },
          );
          if (active && removed.success) changedDocument(nextId);
          return removed;
        });
      },
      launchProject: unsupportedDesktopTool,
      emptyCoreProjectTrash: unsupportedDesktopTool,
      exportProjectToAbleton: unsupportedOnWeb('Ableton project export'),
      exportSceneToAbleton: unsupportedOnWeb('Ableton scene export'),
      restartCorePluginHost: unsupportedDesktopTool,
      onLibraryChanged: onSongListChanged,
    },
    projectBinding: {
      getCurrentProject: async () => {
        const pid = currentId();
        const { project } = ensureDefaultBrowserScene(pid, audioEngine.getState().bpm);
        return { success: true, project };
      },
      getTracks: async () => ({
        success: true,
        tracks: getBrowserPluginStateStore().listAllTracks(),
      }),
      switchActiveScene: selectScene,
      saveTempo: async (
        tempoOrProjectId: number | string,
        projectIdOrTempo?: string | number,
        _revision?: string,
        undoStep?: string,
      ) => {
        // Canonical preload signature: saveTempo(tempo: number, projectId?: string, revision?, undoStep?).
        const isSwapped = typeof tempoOrProjectId === 'string' && typeof projectIdOrTempo === 'number';
        const bpm = isSwapped ? projectIdOrTempo : Number(tempoOrProjectId);
        const pid =
          (isSwapped
            ? tempoOrProjectId
            : typeof projectIdOrTempo === 'string'
              ? projectIdOrTempo
              : '') ||
          currentId();
        if (!Number.isFinite(bpm)) {
          return { success: false, error: 'Invalid tempo value' };
        }
        const saved = await saveLocalTempo(pid, bpm, undoStep);
        if (!saved.success) return saved;
        const hdr = await getAuthHeader();
        const expectedGen = getLastSyncedGeneration(pid);
        if (!hdr.Authorization || isLocalOnlyProject(pid) || !expectedGen) {
          return { success: true, localOnly: true, bpm };
        }
        return storeInAccount(pid, `Set tempo to ${bpm} BPM`, bpm)
          .then((generation) => (generation === null ? { success: true, localOnly: true, bpm } : { success: true, bpm, generation }))
          .catch((err) => {
            console.warn('[studio-shim] commit tempo failed, keeping local state', {
              projectId: pid,
              error: toErrorMessage(err),
            });
            if (err instanceof StudioApiError && err.status === 409) warnMusician('Saved in this browser only', NOT_IN_ACCOUNT.newer);
            return { success: true, localOnly: true, bpm };
          });
      },
      saveSceneGenre: async (
        sceneIdOrProjectId: string,
        genreOrSceneId: string | null,
        maybeGenre?: string,
        maybeStep?: string,
      ) => edit('scenes', () => {
        // Canonical preload signature: saveSceneGenre(sceneId, genre, undoStep?). A third argument that is a page's
        // undo step is not the older (projectId, sceneId, genre) form.
        const isLegacy3 = maybeGenre !== undefined && !isPageUndoStep(maybeGenre);
        const pid = (isLegacy3 ? sceneIdOrProjectId : '') || currentId();
        if (pid !== currentId()) return superseded;
        const sid = isLegacy3 ? (genreOrSceneId ?? '') : sceneIdOrProjectId;
        const genre = (isLegacy3 ? maybeGenre : genreOrSceneId) ?? '';
        const beforeSnap = cloneSnap(loadBrowserProjectState(pid));
        const res = persistSceneGenre(pid, sid, genre);
        if (res.success && res.state) {
          recordBrowserUndo('Change genre', pid, beforeSnap, res.state, isLegacy3 ? maybeStep : maybeGenre);
        }
        return res;
      }),
      saveSceneChordProgression: async (params: {
        sceneId?: string;
        chordProgression?: {
          key?: { tonic?: string; mode?: string };
          chords?: unknown[];
          barsPerChord?: number;
          locked?: boolean;
          seed?: number;
        };
        genre?: string | null;
        undoStep?: string;
      }) => edit('scenes', () => {
        const pid = currentId();
        const sid =
          params?.sceneId || loadBrowserProjectState(pid).activeSceneId || 'scene-1';
        const beforeSnap = cloneSnap(loadBrowserProjectState(pid));
        // With a genre (a contract description's write) the genre is in the same save: one undo step.
        const res = persistSaveSceneChordProgression(pid, sid, params?.chordProgression ?? {}, undefined, params?.genre);
        if (res.success) {
          if (res.state) {
            recordBrowserUndo('Change chords', pid, beforeSnap, res.state, params?.undoStep);
          }
          // The engine plays the active scene's chords. The scene just edited may be another one.
          const seeded = ensureDefaultBrowserScene(pid, audioEngine.getState().bpm);
          syncActiveSceneChords({ audioEngine, scenes: seeded.scenes, activeSceneId: seeded.activeSceneId });
        }
        return res;
      }),
      saveSceneContractPrompt: async (
        sceneIdOrProjectId: string,
        promptOrSceneId: string | null,
        maybePrompt?: string,
        maybeStep?: string,
      ) => edit('scenes', () => {
        // Canonical preload signature: saveSceneContractPrompt(sceneId, prompt, undoStep?). A third argument that is
        // a page's undo step is not the older (projectId, sceneId, prompt) form.
        const isLegacy3 = maybePrompt !== undefined && !isPageUndoStep(maybePrompt);
        const pid = (isLegacy3 ? sceneIdOrProjectId : '') || currentId();
        if (pid !== currentId()) return superseded;
        const sid = isLegacy3 ? (promptOrSceneId ?? '') : sceneIdOrProjectId;
        const prompt = (isLegacy3 ? maybePrompt : promptOrSceneId) ?? '';
        const beforeSnap = cloneSnap(loadBrowserProjectState(pid));
        const res = persistSceneContractPrompt(pid, sid, prompt);
        if (res.success && res.state) {
          recordBrowserUndo('Edit chord description', pid, beforeSnap, res.state, isLegacy3 ? maybeStep : maybePrompt);
        }
        return res;
      }),
      saveSceneExtractionAudit: async (
        sceneIdOrProjectId: string,
        auditOrSceneId: Record<string, unknown> | string,
        maybeAudit?: Record<string, unknown> | string,
      ) => edit('scenes', () => {
        // Canonical preload signature: saveSceneExtractionAudit(sceneId, audit, undoStep?).
        const isLegacy3 = typeof auditOrSceneId === 'string';
        const pid = (isLegacy3 ? sceneIdOrProjectId : '') || currentId();
        if (pid !== currentId()) return superseded;
        const sid = isLegacy3 ? auditOrSceneId : sceneIdOrProjectId;
        const audit = isLegacy3 ? maybeAudit : auditOrSceneId;
        const beforeSnap = cloneSnap(loadBrowserProjectState(pid));
        const res = persistSceneExtractionAudit(pid, sid, (audit as Record<string, unknown>) ?? {});
        // The audit is recorded only as part of the action that wrote it (a contract description), never alone.
        const step = isLegacy3 ? undefined : maybeAudit;
        if (res.success && res.state && isPageUndoStep(step)) recordBrowserUndo('Describe scene', pid, beforeSnap, res.state, step);
        return res;
      }),
      createScene: async (name?: string, color?: string) => edit('scenes', () => {
        const pid = currentId();
        const shown = activeSceneOf(pid);
        const res = persistCreateScene(pid, name, color);
        if (res.success) {
          if (res.sceneId) recordScene('Add scene', pid, res.sceneId, true, null, shown);
          void arrangement.stop(true);
          audioEngine.syncTracks(getBrowserPluginStateStore().listAllTracks());
        }
        const created = res.sceneId ? res.state?.scenes[res.sceneId] : undefined;
        const finalName = created?.name ?? (name || 'Scene');
        return {
          ...res,
          id: res.sceneId,
          display_name: finalName,
          displayName: finalName,
          name: finalName,
          color: created?.color ?? color,
        };
      }),
      createTransitionScene: async (fromSceneId: string, toSceneId: string, barLength: number) => {
        if (!(ALLOWED_SCENE_BARS as readonly number[]).includes(barLength)) {
          return {
            success: false,
            error: `barLength must be one of ${ALLOWED_SCENE_BARS.join(', ')} — got ${barLength}`,
          };
        }
        const pid = currentId();
        const initialState = loadBrowserProjectState(pid);
        const initialFrom = initialState.scenes[fromSceneId];
        if (!initialFrom) {
          return { success: false, error: `Source scene not found in current project: ${fromSceneId}` };
        }
        const initialTo = toSceneId === fromSceneId ? initialFrom : initialState.scenes[toSceneId];
        if (!initialTo) {
          return { success: false, error: `Target scene not found in current project: ${toSceneId}` };
        }
        const fromKey = initialFrom.key ?? { tonic: 'C', mode: 'major' };
        const toKey = initialTo.key ?? { tonic: 'C', mode: 'major' };
        const meter = initialTo.timeSignature ?? '4/4';
        const hasAuth = Boolean((await getAuthHeader()).Authorization);
        const { chords, partial } = await generateBrowserTransitionChords(
          {
            fromKey,
            toKey,
            bars: barLength,
            timeSignature: meter,
            genre: initialTo.genre ?? null,
            bpm: audioEngine.getState().bpm,
          },
          callGatewayJson,
          hasAuth,
        );
        if (pid !== currentId()) {
          return { success: false, error: 'Transition creation was superseded by a project change.' };
        }
        return edit('scenes', () => {
          if (pid !== currentId()) {
            return { success: false, error: 'Transition creation was superseded by a project change.' };
          }
          const latest = loadBrowserProjectState(pid);
          const from = latest.scenes[fromSceneId];
          if (!from) {
            return { success: false, error: `Source scene not found in current project: ${fromSceneId}` };
          }
          const to = toSceneId === fromSceneId ? from : latest.scenes[toSceneId];
          if (!to) {
            return { success: false, error: `Target scene not found in current project: ${toSceneId}` };
          }
          const resolvedFromKey = from.key ?? { tonic: 'C', mode: 'major' };
          const resolvedToKey = to.key ?? { tonic: 'C', mode: 'major' };
          const fromKeyLabel = `${resolvedFromKey.tonic} ${resolvedFromKey.mode}`;
          const toKeyLabel = `${resolvedToKey.tonic} ${resolvedToKey.mode}`;
          const resolvedMeter = to.timeSignature ?? '4/4';
          const fromName = from.name?.trim() || 'Scene';
          const toName = to.name?.trim() || 'Scene';
          const contractPrompt = `Transition from ${fromName} (${fromKeyLabel}) to ${toName} (${toKeyLabel})`;
          const shown = activeSceneOf(pid);
          const res = persistCreateTransitionScene(pid, {
            fromSceneId: from.id,
            toSceneId: to.id,
            barLength,
            chords,
            contractPrompt,
            color: '#9333EA',
          });
          if (!res.success || !res.sceneId || !res.state) {
            return { success: false, error: res.error ?? 'Failed to create transition scene' };
          }
          recordScene('Add transition', pid, res.sceneId, true, null, shown);
          void arrangement.stop(true);
          const seeded = ensureDefaultBrowserScene(pid, audioEngine.getState().bpm);
          audioEngine.setSceneBars(barLength);
          const parsedMeter = tryParseTimeSignature(resolvedMeter);
          if (parsedMeter) audioEngine.setTimeSignature(parsedMeter.slotsPerBar);
          syncActiveSceneChords({ audioEngine, scenes: seeded.scenes, activeSceneId: res.sceneId });
          audioEngine.syncTracks(plugins.listAllTracks());
          const created = res.state.scenes[res.sceneId];
          const name = created?.name ?? `${fromName} → ${toName}`;
          return {
            success: true,
            partial,
            scene: {
              id: res.sceneId,
              engineSceneId: res.sceneId,
              name,
              displayName: name,
              sceneType: 'transition' as const,
              transitionFromSceneId: from.id,
              transitionToSceneId: to.id,
              barLength,
              timeSignature: resolvedMeter,
              key: toKeyLabel,
            },
          };
        });
      },
      deleteScene: async (projectIdOrSceneId: string, maybeSceneId?: string) => edit('scenes', () => {
        const hasExplicitProject = typeof maybeSceneId === 'string' && maybeSceneId.length > 0;
        const pid = hasExplicitProject ? projectIdOrSceneId : currentId();
        const sid = hasExplicitProject ? maybeSceneId! : projectIdOrSceneId;
        if (pid !== currentId()) return superseded;
        const state = loadBrowserProjectState(pid);
        const held = holdScene(state, sid);
        const res = plugins.transition([projectStateKey(pid)], () => {
          const deleted = persistDeleteScene(pid, sid);
          if (deleted.success) getBrowserPluginStateStore().removeSceneTracks(sid);
          return deleted;
        });
        if (res.success) {
          recordScene('Delete scene', pid, sid, false, held, state.activeSceneId);
          void arrangement.stop(true);
          if (audioEngine.getState().playing) {
            sceneQueue.onSceneDeleted(sid, res.state?.activeSceneId ?? null);
          } else {
            audioEngine.syncTracks(getBrowserPluginStateStore().listAllTracks());
            sceneQueue.emit();
          }
        }
        if (!res.success) return { ...res, newActiveSceneId: null };
        return { ...res, newActiveSceneId: res.state?.activeSceneId ?? null };
      }),
      // No third argument: the page API takes no id for the copy, as on Desktop. The store mints it.
      duplicateScene: async (projectIdOrSceneId: string, maybeSceneId?: string) => edit('scenes', () => {
        const hasExplicitProject = typeof maybeSceneId === 'string' && maybeSceneId.length > 0;
        const pid = hasExplicitProject ? projectIdOrSceneId : currentId();
        const sid = hasExplicitProject ? maybeSceneId! : projectIdOrSceneId;
        if (pid !== currentId()) return superseded;
        const shown = activeSceneOf(pid);
        const res = plugins.transition([projectStateKey(pid)], () => {
          // The scene itself is written last, with all it holds: a page that dies before that shows no copy without its tracks.
          const copyId = newBrowserEntityId();
          const ids = plugins.listAllTracks().filter((t) => t.sceneId === sid).map((t) => t.id);
          const copies = plugins.cloneSceneTracks(sid, copyId);
          const held = loadBrowserProjectState(pid).scenes[sid]?.animations;
          return persistDuplicateScene(pid, sid, copyId, undefined,
            held && animationsOnCopy(held, new Map(ids.map((id, i) => [id, copies[i]?.id ?? ''])), newBrowserEntityId));
        });
        if (!res.success) return res;
        let tracksCopied = 0;
        if (res.success && res.sceneId) {
          const store = getBrowserPluginStateStore();
          recordScene('Duplicate scene', pid, res.sceneId, true, null, shown);
          void arrangement.stop(true);
          const allTracks = store.listAllTracks();
          tracksCopied = allTracks.filter((t) => t.sceneId === res.sceneId).length;
          audioEngine.syncTracks(allTracks);
        }
        const dup = res.sceneId ? res.state?.scenes[res.sceneId] : undefined;
        const displayName = dup?.name ?? 'Scene (Copy)';
        const position =
          res.sceneId && res.state?.scenes
            ? Math.max(0, Object.keys(res.state.scenes).indexOf(res.sceneId))
            : 0;
        return {
          ...res,
          dbScene:
            res.success && res.sceneId
              ? { id: res.sceneId, name: displayName, displayName, position }
              : undefined,
          engineSceneId: res.success && res.sceneId ? res.sceneId : null,
          tracksCopied,
          sampleTracksCopied: 0,
          audioTracksCopied: 0,
        };
      }),
      freezeScene: async (
        sceneIdOrProjectId: string,
        unfreezeOrSceneId?: boolean | string,
        maybeFrozenOrOpId?: boolean | string,
      ) => {
        // Canonical preload signature: freezeScene(sceneId, unfreeze?, operationId?).
        const isLegacy3 = typeof unfreezeOrSceneId === 'string';
        const pid = (isLegacy3 ? sceneIdOrProjectId : '') || currentId();
        if (pid !== currentId()) return superseded;
        const sid = isLegacy3 ? unfreezeOrSceneId : sceneIdOrProjectId;
        const frozen = isLegacy3
          ? (typeof maybeFrozenOrOpId === 'boolean' ? maybeFrozenOrOpId : true)
          : unfreezeOrSceneId !== true;
        return freeze.scene(pid, sid, frozen, !isLegacy3 && typeof maybeFrozenOrOpId === 'string' ? maybeFrozenOrOpId : undefined);
      },
      beginFreezeOperation: async (params?: { label?: unknown; total?: unknown }) => {
        const total = typeof params?.total === 'number' && Number.isFinite(params.total) ? params.total : 0;
        const label = typeof params?.label === 'string' && params.label ? params.label : 'Freeze all';
        return { success: true, operationId: beginFreezeOperation({ label, total, heldBy: 'renderer' }).id };
      },
      endFreezeOperation: async (operationId?: unknown) => ({ success: typeof operationId === 'string' && endFreezeOperation(operationId) }),
      getFreezeOperation: async () => getFreezeOperationSnapshot(),
      onFreezeOperation: (listener: (snapshot: FreezeOperationSnapshot) => void): Unsub => {
        freezeOperationListeners.add(listener);
        return () => { freezeOperationListeners.delete(listener); };
      },
      getSceneFreezeStates: (projectId?: string) => freeze.states(projectId),
      anchorMixPlan: (request: AnchorMixRequest) => anchorMix.plan(request),
      anchorMixApply: (request: AnchorMixRequest) => anchorMix.apply(request),
      onFreezeTrackChanged: freeze.subscribe,
      onFreezeAutoUnfrozen: freeze.onAutoUnfrozen,
      onFreezePlaybackStopped: freeze.onPlaybackStopped,
    },
    pack: {
      getAvailable: async () => {
        const hdr = await getAuthHeader();
        const packs = await getBrowserSamplePackCache().listAvailable(
          (p) => studioFetch(p),
          Boolean(hdr.Authorization),
        );
        return { packs };
      },
      getInstalledInfo: async () => ({ installed: ['browser-web'], version: 'browser-web-1.0.0' }),
      // The musician's own packs are the only ones that change while the page is open.
      onProgress: ownSamples.onProgress.bind(ownSamples),
      startDownload: unsupportedOnWeb('Sample pack downloads'),
    },
    connection: {
      status: async () => getBrowserConnectionStatus(),
      onStatusChange: (cb?: (status: unknown) => void) =>
        subscribeBrowserConnectionStatus(cb as ((status: unknown) => void) | undefined, noopUnsub),
      onError: () => noopUnsub,
      reconnect: async () => {
        await audioEngine.resume();
      },
    },
    setup: {
      checkSurgeXt: async () => ({ installed: true, loadable: true }),
      checkAudioEngine: async () => getBrowserAudioEngineStatus(),
      checkAudioTool: async () => ({ installed: true }),
      checkPresets: async () => ({ installed: true, status: 'ready' }),
      installBundledDeps: unsupportedDesktopTool,
      reinstallAudioTool: unsupportedDesktopTool,
      restartAudioEngine: async () => startWebEngine(true),
      startAudioEngine: async () => startWebEngine(false),
      onPresetsStatusChanged: () => noopUnsub,
      linuxSurgeSetup: undefined,
      ...fallbacks.setupExtensions,
    },
    audioDevice: {
      list: async () => ({
        devices: [{ id: 'browser-default', name: 'Browser Audio Output', isDefault: true, isEnabled: true }],
      }),
      ...recording.inputSettings,
      getInputGain: async () => ({ db: 0 }),
      setBufferSize: unsupportedDesktopTool,
      setInputGain: unsupportedDesktopTool,
      autoSetInputGain: unsupportedDesktopTool,
    },
    audioRouting: {
      getConfig: async () => ({ mode: 'stereo', inputId: null, outputId: 'browser-default' }),
      getDeviceCapabilities: async () => ({ inputs: [], outputs: [], sampleRates: [48000] }),
      applyConfig: unsupportedDesktopTool,
      useSystemDefault: unsupportedDesktopTool,
      probeMicLatency: unsupportedDesktopTool,
    },
    audioTexture: {
      getStoragePath: async () => ({ path: '', success: true }),
    },
    audio: {
      getStoragePath: async () => ({ path: '', success: true }),
      exportScene: (params: { sceneId: string; defaultFilename?: string }) => exportSceneFile(sceneExport, params),
    },
    audioTrack: {
      loadToEngine: async () => ({ success: true, tracksLoaded: 0 }),
    },
    surge: {
      checkStatus: async () => getBrowserSurgeStatus(),
      checkInstall: async () => ({
        installed: false,
        supported: false,
        message: 'Native Surge XT plugins are available in the desktop app.',
      }),
      install: async () => ({
        success: false,
        unsupported: true,
        error: 'Native Surge XT installation is only available in the desktop app.',
      }),
      onInstallProgress: () => noopUnsub,
      onStatusUpdate: (cb?: (status: unknown) => void) =>
        subscribeBrowserSurgeStatus(cb as ((status: unknown) => void) | undefined, noopUnsub),
    },
    pluginHost: (() => {
      const lastContextTrackByPlugin = new Map<string, string>();
      return {
      stopGeneration: async (_pluginId: string, generationId: string) => {
        const request = asking.get(generationId);
        request?.abort();
        return request !== undefined;
      },
      invoke: async (
        pluginId?: string,
        method?: string,
        args?: unknown[],
        activeSceneId?: string | null,
        undoStep?: unknown,
      ) => {
        if (pluginId && method) {
          activeSceneId =
            activeSceneId ||
            activeSceneOf(currentId()) ||
            activeSceneId;
          if (method === 'getTrackFreezeState' || method === 'freezeTrack' || method === 'unfreezeTrack') {
            return freeze.track(pluginId, activeSceneId, method, args ?? []);
          }
          if (method === 'auditionNote') {
            const [trackId, pitch, velocity, durationMs] = args ?? [];
            if (typeof trackId !== 'string' || !plugins.getTrackInfo(pluginId, trackId, activeSceneId)) {
              throw new Error('Cannot audition a note of a track this panel does not have');
            }
            // Nothing waits for the sound, and a sound that cannot be made must not stop the drawing.
            void audioEngine.auditionNote(trackId, Number(pitch), Number(velocity), Number(durationMs))
              .catch((error: unknown) => console.warn('[audition]', error));
            return undefined;
          }
          if (method === 'getTrackInfo' && typeof args?.[0] === 'string') {
            const info = plugins.getTrackInfo(pluginId, args[0], activeSceneId);
            return info && { ...info, ...waitingOf(info), ...soundNoticeOf(info.id) };
          }
          if (songCalls.handles(method)) return songCalls.invoke(pluginId, method, args ?? []);
          if (animate.handles(method)) return animate.invoke(method, args ?? [], activeSceneId ?? null, undoStep);
          if (recording.handles(method)) return recording.invoke(pluginId, method, args ?? []);
          if (presets.handles(method)) return presets.invoke(pluginId, method, args ?? []);
          if (trackSound.handles(method)) return trackSound.invoke(pluginId, method, args ?? []);
          if (altGroups.handles(method)) {
            const answer = await altGroups.invoke(pluginId, method, args ?? [], activeSceneId);
            if (method === 'setAltGroupPinned') audioEngine.refreshTurns();
            return answer;
          }
          if (trackCopies.handles(method)) return trackCopies.invoke(pluginId, method, args ?? [], activeSceneId).catch(asPluginError);
          if (method === 'readTextFile') {
            const words = ownSamples.words(args?.[0]);
            if (words !== null) return words;
          }
          if (method === 'scanInstrumentLibrary' && isOwnSoundPath(args?.[0])) return ownSamples.library(args[0]);
          if (method === 'listSceneAudioTracks') {
            const sceneId = typeof args?.[0] === 'string' ? args[0] : activeSceneId;
            const audio = sceneId ? plugins.listSceneTracks(sceneId).filter(t => t.contentType === 'sample' || t.contentType === 'audio') : [];
            return audio.sort((a, b) => Number(a.contentType === 'audio') - Number(b.contentType === 'audio'))
              .map(({ id, name, contentType, pluginId: owner }) => ({ dbId: id, name, kind: contentType, pluginId: owner }));
          }
          if (method === 'listSceneTracks') {
            const st = loadBrowserProjectState(currentId());
            const sid = (typeof args?.[0] === 'string' && args[0]) ? args[0] : (activeSceneId || st.activeSceneId || '');
            return plugins.listAllTracks()
              .filter((t) => t.sceneId === sid)
              .map((t) => {
                const prompt = plugins.get(t.pluginId, `track:${t.id}:prompt`, t.sceneId);
                const savedMidi = plugins.get(t.pluginId, `track:${t.id}:midi`, t.sceneId);
                const hasMidi = readSasplayMidi(savedMidi) !== null;
                return {
                  dbId: t.dbId ?? t.id,
                  name: t.name,
                  ...(t.role ? { role: t.role } : {}),
                  ...(typeof prompt === 'string' && prompt.trim() ? { prompt } : {}),
                  hasMidi,
                };
              });
          }
          if (method === 'generateAudioTexture') {
            const rawReq = (args?.[0] ?? {}) as {
              prompt?: string;
              generation?: 'clip' | 'song';
              instrumental?: boolean;
              negativePrompt?: string;
              bpm?: number;
              barCount?: number;
              chordTimeline?: Array<{ symbol: string; start_qn: number; end_qn: number }>;
              sections?: Array<{ label: string; bars: number }>;
              fitToScene?: boolean;
            };
            const promptText = typeof rawReq.prompt === 'string' ? rawReq.prompt.trim() : '';
            if (!promptText) {
              return asPluginError(new SampleError('VALIDATION_ERROR', 'Please enter a prompt to generate audio.'));
            }
            const hdr = await getAuthHeader();
            if (!hdr.Authorization) {
              return asPluginError(new SampleError('AUTH_REQUIRED', 'Sign in to generate audio with Lyria 4.'));
            }
            const pid = currentId();
            const projState = loadBrowserProjectState(pid);
            const fallbackSceneId = activeSceneOf(pid);
            const scene = activeSceneId
              ? projState.scenes[activeSceneId]
              : (fallbackSceneId ? projState.scenes[fallbackSceneId] : undefined);
            const rawBpm = typeof rawReq.bpm === 'number' && Number.isFinite(rawReq.bpm) ? rawReq.bpm : (projState.bpm ?? audioEngine.getState().bpm ?? 120);
            const bpm = Math.max(60, Math.min(200, Math.round(rawBpm)));
            const timeSig = scene?.timeSignature ?? '4/4';
            const beatsPerBar = tryParseTimeSignature(timeSig)?.slotsPerBar ?? 4;
            const bars = typeof rawReq.barCount === 'number' && rawReq.barCount >= 1
              ? Math.min(256, Math.round(rawReq.barCount))
              : Math.max(1, scene?.bars ?? 4);
            const tonic = scene?.key?.tonic ?? 'C';
            const mode = scene?.key?.mode ?? 'major';
            const generation: 'clip' | 'song' = rawReq.generation === 'clip' ? 'clip' : 'song';
            const chordTimeline = generation === 'song'
              ? (rawReq.chordTimeline && rawReq.chordTimeline.length > 0
                  ? rawReq.chordTimeline
                  : buildLyriaChordTimeline(scene?.chords, bars, beatsPerBar))
              : undefined;
            const body: Record<string, unknown> = {
              bpm,
              key: `${tonic} ${mode}`,
              chords: [],
              description: promptText.slice(0, 1000),
              bar_count: generation === 'song' ? bars : Math.min(64, bars),
              time_sig: timeSig,
              generation,
              ...(rawReq.negativePrompt?.trim() ? { negative_prompt: rawReq.negativePrompt.trim().slice(0, 500) } : {}),
              ...(generation === 'song'
                ? {
                    instrumental: rawReq.instrumental !== false,
                    ...(chordTimeline && chordTimeline.length > 0 ? { chord_timeline: chordTimeline } : {}),
                    ...(rawReq.sections && rawReq.sections.length > 0 ? { sections: rawReq.sections } : {}),
                  }
                : {}),
            };

            try {
              const timeoutMs = generation === 'song' ? 340_000 : 190_000;
              const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
                ? AbortSignal.timeout(timeoutMs)
                : undefined;
              const res = await fetch('/v1/lyria/generate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...hdr },
                body: JSON.stringify(body),
                ...(signal ? { signal } : {}),
              });
              if (res.status === 401) {
                return asPluginError(new SampleError('AUTH_REQUIRED', 'Your sign-in expired. Sign in again to generate audio.'));
              }
              if (res.status === 422) {
                const errBody = await res.json().catch(() => ({})) as { detail?: string };
                const msg = typeof errBody.detail === 'string' && errBody.detail ? errBody.detail : 'Lyria declined this prompt (content filter).';
                return asPluginError(new SampleError('CONTENT_FILTER', msg));
              }
              if (res.status === 429) {
                const errBody = await res.json().catch(() => ({})) as { detail?: string | { message?: string } };
                const msg = typeof errBody.detail === 'string'
                  ? errBody.detail
                  : typeof errBody.detail?.message === 'string'
                    ? errBody.detail.message
                    : 'Audio generation limit reached. Try again later.';
                return asPluginError(new SampleError('RATE_LIMIT', msg));
              }
              if (!res.ok) {
                return asPluginError(new SampleError('ENGINE_ERROR', 'The audio could not be generated. Please try again.'));
              }

              const data = (await res.json()) as {
                audio_content?: string;
                mime_type?: string;
                duration_seconds?: number;
                measured_seconds?: number | null;
                requested_seconds?: number | null;
                generation?: 'clip' | 'song';
                model?: string | null;
                song_plan?: string | null;
                prompt_used?: string | null;
                audio_usage_info?: {
                  daily_used?: number;
                  daily_limit?: number;
                  daily_remaining?: number;
                  monthly_used?: number;
                  monthly_limit?: number;
                  monthly_remaining?: number;
                  daily_songs_used?: number | null;
                  daily_song_limit?: number | null;
                } | null;
              };
              if (!data.audio_content) {
                return asPluginError(new SampleError('ENGINE_ERROR', 'Lyria returned empty audio. Please try again.'));
              }
              const bin = atob(data.audio_content);
              const rawBytes = new Uint8Array(bin.length);
              for (let i = 0; i < bin.length; i += 1) rawBytes[i] = bin.charCodeAt(i);

              let wavBytes: Uint8Array = rawBytes;
              let durationSeconds = data.measured_seconds ?? data.requested_seconds ?? data.duration_seconds ?? 30;
              const isRiffWave =
                rawBytes.byteLength >= 44 &&
                rawBytes[0] === 0x52 && rawBytes[1] === 0x49 && rawBytes[2] === 0x46 && rawBytes[3] === 0x46 &&
                rawBytes[8] === 0x57 && rawBytes[9] === 0x41 && rawBytes[10] === 0x56 && rawBytes[11] === 0x45;
              if (isRiffWave) {
                try {
                  const parsed = parseWavHeader(rawBytes);
                  if (parsed.sampleRate > 0 && parsed.blockAlign > 0) {
                    durationSeconds = data.measured_seconds ?? parsed.dataSize / (parsed.sampleRate * parsed.blockAlign);
                  }
                } catch {
                  // Keep gateway-reported duration
                }
              } else if (typeof AudioContext !== 'undefined') {
                const decodeCtx = new AudioContext();
                try {
                  const decoded = await decodeCtx.decodeAudioData(
                    rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength) as ArrayBuffer,
                  );
                  const ch = decoded.numberOfChannels;
                  const frames = decoded.length;
                  const interleaved = new Float64Array(frames * ch);
                  for (let c = 0; c < ch; c += 1) {
                    const src = decoded.getChannelData(c);
                    for (let i = 0; i < frames; i += 1) interleaved[i * ch + c] = src[i];
                  }
                  const fmt: WavFmt = {
                    audioFormat: 1,
                    channels: ch,
                    sampleRate: decoded.sampleRate,
                    blockAlign: ch * 2,
                    byteRate: decoded.sampleRate * ch * 2,
                    bitsPerSample: 16,
                    dataStart: 44,
                    dataSize: frames * ch * 2,
                    fmtChunkSize: 16,
                  };
                  wavBytes = buildWav(fmt, encodeSamples(interleaved, fmt));
                  durationSeconds = decoded.duration;
                } finally {
                  await decodeCtx.close().catch(() => undefined);
                }
              }

              let fittedToScene = false;
              let fitWarning: string | null = null;
              const canFitBars = bars === 2 || bars === 4 || bars === 8 || bars === 16;
              if (rawReq.fitToScene === true && generation === 'clip' && beatsPerBar === 4 && canFitBars) {
                try {
                  const detectedBpm = await browserLoopEngine.bpm(wavBytes);
                  if (detectedBpm == null) {
                    fitWarning = 'Could not confirm tempo; placed unfitted.';
                  } else {
                    const fit = await fitLoop(
                      { wav: wavBytes, filename: 'lyria.wav', bpm: detectedBpm },
                      { bpm, bars },
                      browserLoopEngine.stretch,
                    );
                    if (fit.wav) {
                      wavBytes = fit.wav;
                      const fittedFmt = parseWavHeader(wavBytes);
                      if (fittedFmt.byteRate > 0) {
                        durationSeconds = fittedFmt.dataSize / fittedFmt.byteRate;
                      }
                      fittedToScene = true;
                    } else {
                      fitWarning = fit.warning ?? 'Placed unfitted.';
                    }
                  }
                } catch {
                  fitWarning = 'Could not fit clip to scene bars; placed unfitted.';
                }
              }

              const rawUsage = data.audio_usage_info;
              const audioUsageInfo =
                rawUsage && typeof rawUsage === 'object' &&
                typeof rawUsage.daily_used === 'number' &&
                typeof rawUsage.daily_limit === 'number' &&
                typeof rawUsage.daily_remaining === 'number' &&
                typeof rawUsage.monthly_used === 'number' &&
                typeof rawUsage.monthly_limit === 'number' &&
                typeof rawUsage.monthly_remaining === 'number'
                  ? {
                      dailyUsed: rawUsage.daily_used,
                      dailyLimit: rawUsage.daily_limit,
                      dailyRemaining: rawUsage.daily_remaining,
                      monthlyUsed: rawUsage.monthly_used,
                      monthlyLimit: rawUsage.monthly_limit,
                      monthlyRemaining: rawUsage.monthly_remaining,
                      dailySongsUsed: rawUsage.daily_songs_used ?? null,
                      dailySongLimit: rawUsage.daily_song_limit ?? null,
                    }
                  : null;

              const filePath = await keepAudio(wavBytes);
              return {
                filePath,
                durationSeconds,
                cuePoints: null,
                generation: data.generation ?? generation,
                model: data.model ?? null,
                songPlan: data.song_plan ?? null,
                promptUsed: data.prompt_used ?? null,
                audioUsageInfo,
                fittedToScene,
                fitWarning,
              };
            } catch (error) {
              return asPluginError(error);
            }
          }
          if (samples.methods.has(method)) {
            return await samples.call(method, args ?? [], pluginId, activeSceneId).catch(asPluginError);
          }
          // A sample track is a track of the project like any other once its audio is kept.
          if (method === 'createSampleTrack') {
            const projectId = currentId();
            try {
              args = [await samples.trackOptions(String(args?.[0] ?? ''), (args?.[1] as { name?: unknown } | undefined)?.name)];
            } catch (error) {
              return asPluginError(error);
            }
            if (projectId !== currentId()) return asPluginError(new SampleError('NO_ACTIVE_SCENE', 'The project changed; the loop was not added.'));
            method = 'createTrack';
          } else if (method === 'deleteSampleTrack') {
            method = 'deleteTrack';
          }
          // Audio on a track is a change of that track, and one Undo step.
          let audioLabel: string | null = null;
          const asked = method;
          const placedFile = method === 'writeAudioClip' ? args?.[1] : null;
          const takeOf = placedFile ? lostTakes.recordingOf(placedFile) : null;
          let clipEdit: ClipEdit | null = null;
          if (method === 'writeAudioClip' || method === 'setAudioOffsetSamples' || CLIP_EDITS.has(method)) {
            const projectId = currentId();
            const placing = method === 'writeAudioClip';
            try {
              if (CLIP_EDITS.has(method)) clipEdit = await samples.clipEdit(method, pluginId, activeSceneId, args ?? []);
              const change = clipEdit?.change
                ?? await (placing ? samples.clipChange(pluginId, activeSceneId, args ?? []) : samples.offsetChange(pluginId, activeSceneId, args ?? []));
              if (!change) return undefined;
              if (projectId !== currentId()) throw new SampleError('NO_ACTIVE_SCENE', 'The project changed; the audio was not placed.');
              args = [args?.[0], change];
            } catch (error) {
              refuseTake(takeOf, args?.[0]);
              return asPluginError(error);
            }
            audioLabel = clipEdit ? clipEdit.label ?? 'Audio details' : placing ? 'Place audio' : 'Move audio';
            method = 'updateTrack';
          }
          const renameLabel = audioLabel ?? trackRenameLabel(method, args);
          const adds = method === 'addTrack' || method === 'createTrack';
          const callArgs = adds ? withoutCallerIds(args ?? []) : args ?? [];
          const edit = method;
          const trackAsIs = () => (typeof callArgs[0] === 'string' ? plugins.captureTrack(pluginId, callArgs[0], activeSceneId) : null);
          /** What Undo puts back: read when the edit's turn has come, so it holds what the edits before it left. */
          const readBefore = () => ({
            removal: edit === 'deleteTrack' || edit === 'removeTrack' ? trackAsIs() : null,
            renaming: renameLabel ? trackAsIs() : null,
            sounding: edit === 'updateTrack' && isPageUndoStep(undoStep)
              ? undefined
              : trackSound.beforeChange(pluginId, edit, callArgs),
            mixing: beforeTrackMix(plugins, edit, callArgs[0]),
          });
          let before: ReturnType<typeof readBefore> | undefined;
          const invoke = () => {
            before = readBefore();
            const scene = adds ? sceneForNewTrack(activeSceneId) : activeSceneId;
            return getBrowserPluginStateStore().invoke(pluginId, edit, callArgs, scene);
          };
          const dragged = method === 'setTrackVolume' || method === 'setTrackPan';
          const handled = dragged ? await session.writeStep(() => plugins.step(invoke))
            : pluginEdits.has(method) ? await session.write(invoke) : invoke();
          const { removal, renaming, sounding, mixing } = before ?? readBefore();
          const missing = handled.handled ? missingTrackError(method, args?.[0], handled.result) : null;
          if (missing) return missing;
          if (removal && refusedTakes.delete(removal.track.id)) emitUndoChanged();
          else if (removal && handled.handled && !plugins.getTrackInfo(pluginId, removal.track.id, activeSceneId)) {
            const last = undoStack.at(-1);
            // A crossfade or a group is deleted track by track, in one step of the page.
            if (last && 'removed' in last && isPageUndoStep(undoStep) && last.step === undoStep && last.projectId === currentId()) {
              last.removed.push(removal);
              emitUndoChanged();
            } else pushUndo({ label: 'Delete track', projectId: currentId(), removed: [removal], ...(isPageUndoStep(undoStep) ? { step: undoStep } : {}) });
          }
          if (handled.handled && adds) {
            const added = handled.result as { id?: unknown; sceneId?: unknown } | null;
            if (added && typeof added.id === 'string' && typeof added.sceneId === 'string') {
              recordTrackStep('Add track', pluginId, added.sceneId, added.id, null);
            }
          }
          if (handled.handled && sounding) trackSound.recordChange(sounding);
          if (handled.handled && method === 'setSceneData') joinPanelData(pluginId, args?.[1], undoStep);
          const mixed = handled.handled && mixing ? afterTrackMix(plugins, method, mixing) : null;
          if (mixed) recordTrackMix(mixed.label, mixed.step, undoStep);
          if (handled.handled && placedFile) lostTakes.placed(placedFile);
          if (handled.handled && renameLabel && renaming) {
            if (clipEdit && !clipEdit.label) joinTrackStep(renaming);
            else recordTrackStep(renameLabel, pluginId, renaming.track.sceneId, renaming.track.id, renaming);
            if (takeOf) joinTake(takeOf, pluginId, renaming.track.sceneId, renaming.track.id);
          }
          if (handled.handled) settleTake(asked, args?.[0]);
          if (handled.handled) {
            const targetId = typeof args?.[0] === 'string' ? args[0] : '';
            if (
              method === 'addTrack' ||
              method === 'createTrack' ||
              method === 'duplicateTrack' ||
              method === 'removeTrack' ||
              method === 'deleteTrack' ||
              method === 'updateTrack' ||
              method === 'setTrackMix' ||
              method === 'shufflePreset' ||
              method === 'setTrackInstrumentSampler' ||
              method === 'setTrackDrumKit' ||
              method === 'setTrackRole'
            ) {
              notifyTracks(pluginId, activeSceneId);
            } else if (targetId) {
              if (method === 'setTrackMute') {
                audioEngine.setTrackMute(targetId, Boolean(args?.[1]));
              } else if (method === 'setTrackSolo') {
                audioEngine.setTrackSolo(targetId, Boolean(args?.[1]));
              } else if (method === 'setTrackVolume' && typeof args?.[1] === 'number') {
                audioEngine.setTrackVolume(targetId, args[1]);
              } else if (method === 'setTrackPan' && typeof args?.[1] === 'number') {
                audioEngine.setTrackPan(targetId, args[1]);
              }
            }
            // #683 3f: the renderer hears of the edit as it does on Desktop.
            if (succeeded(handled.result)) {
              if (trackListEdits.has(method)) {
                changes.documentChanged(currentId(), ['tracks']);
                changes.toolExecuted(`pluginHost.${method}`, handled.result);
              } else if (method === 'setTrackMute' || method === 'setTrackSolo') {
                changes.documentChanged(currentId(), ['tracks']);
                if (targetId) tellTrackState(targetId);
              }
            }
            return audioLabel ? clipEdit?.answer : handled.result;
          }
        }
        if (method === 'getUserSampleRoots') {
          return [...getBrowserUserSampleRoots(args?.[0], {
            getCachedPackIds: () => getBrowserSamplePackCache().listCachedPackIds(),
          }), ...ownSamples.roots(args?.[0])];
        }
        if (method === 'listAudioFiles') {
          if (isOwnSoundPath(args?.[0])) return ownSamples.audioFiles(args[0]);
          if (pluginId?.includes('drum-generator') && args?.[0] === 'opfs://browser-packs') {
            const files = drumFiles();
            if (files.length) return files;
            // The desktop kit resolver discovers roles by parent folder.
            return ['kick', 'snare', 'hat', 'tom'].flatMap(role =>
              ['', '-deep', '-bright'].map(tone => 'web-synth://drums/' + role + '/' + role + tone + '.wav'));
          }
          return listBrowserAudioFiles(args?.[0], args?.[1], {
            getCachedPackIds: () => getBrowserSamplePackCache().listCachedPackIds(),
          });
        }
        if (method === 'getMusicalContext') return sceneMusic(activeSceneId);
        if (method === 'getGenerationContext') {
          if (pluginId && typeof args?.[0] === 'string') {
            lastContextTrackByPlugin.set(pluginId, args[0]);
          }
          // The scene's other parts, chosen and cut into chords as on Desktop. Another panel's prompt is that panel's own.
          const { sceneId, key, mode, genre, chordProgression } = sceneMusic(activeSceneId);
          const parts = plugins.listSceneTracks(sceneId).flatMap((track) => {
            const notes = track.id === args?.[0] ? [] : normalizeMidiNotes(plugins.get(track.pluginId, `track:${track.id}:midi`, sceneId))
              .map((n) => ({ ...n, velocity: Math.max(1, Math.round(n.velocity * 127)) }));
            return notes.length === 0 ? [] : [{
              trackId: track.id, dbId: track.dbId ?? track.id, name: track.name, role: track.role ?? null, pluginId: track.pluginId,
              prompt: null, noteCount: notes.length, notes,
            }];
          });
          const pins = (args?.[1] as { pinTrackDbIds?: unknown } | undefined)?.pinTrackDbIds;
          return assembleGenerationContext(parts, { key, mode, genre: genre || null, chordProgression }, {
            ...(Array.isArray(pins) ? { pinTrackDbIds: pins.filter((id): id is string => typeof id === 'string') } : {}), logTag: pluginId ?? 'Web',
          });
        }
        if (method === 'isLLMAvailable') {
          return true;
        }
        if (method === 'generateWithLLM') {
          const req = (args?.[0] && typeof args[0] === 'object' ? args[0] : {}) as Record<string, unknown>;
          const systemText = typeof req.system === 'string' ? req.system : '';
          const userText = typeof req.user === 'string' ? req.user.toLowerCase() : '';
          const pid = currentId();
          const st = loadBrowserProjectState(pid);
          const sid =
            (activeSceneId && Object.hasOwn(st.scenes, activeSceneId) ? activeSceneId : null) ||
            st.activeSceneId ||
            Object.keys(st.scenes)[0] ||
            'scene-1';
          const sc = st.scenes[sid];
          const ctxTrackId = pluginId ? lastContextTrackByPlugin.get(pluginId) : undefined;
          const existingTrackNotes =
            pluginId && ctxTrackId
              ? normalizeMidiNotes(plugins.get(pluginId, `track:${ctxTrackId}:midi`, sid))
              : [];
          const systemRoles =
            systemText
              .match(/role:\s*MUST be one of:\s*([^.\n]+)\./i)?.[1]
              ?.split(',')
              .map((r) => r.trim())
              .filter((r) => r.length > 0 && !r.startsWith('(')) ?? undefined;
          if ((await getAuthHeader()).Authorization) {
            // Match Electron's host-services.generateWithLLM context and LLMService request.
            const { bars, meter, timing } = browserHarmony(sc);
            const prompt = typeof req.user === 'string' ? req.user : '';
            const takeVariation = Math.floor(Math.random() * 900000) + 100000;
            const prevSummary =
              existingTrackNotes.length > 0
                ? (() => {
                    const sampleOnsets = existingTrackNotes
                      .slice(0, 16)
                      .map((n) => `${Number(n.startBeat.toFixed(2))}b`)
                      .join(', ');
                    const distinctPitches = Array.from(new Set(existingTrackNotes.map((n) => n.pitch))).slice(0, 8);
                    const pitchHint =
                      distinctPitches.length > 1 ? `, pitches [${distinctPitches.join(', ')}]` : '';
                    return `- Regeneration Anti-Repeat Requirement: This track ALREADY had ${existingTrackNotes.length} notes starting at [${sampleOnsets}]${pitchHint}. You MUST compose a noticeably DIFFERENT rhythmic groove/melodic phrasing — do NOT repeat the same note onset grid.`;
                  })()
                : null;
            const prefix = [
              'Musical Context:',
              `- Key: ${sc?.key?.tonic ?? 'C'} ${sc?.key?.mode ?? 'major'}`,
              `- BPM: ${audioEngine.getState().bpm}`,
              `- Time Signature: ${formatMeter(meter)}`,
              `- Bars: ${bars}`,
              `- Genre: ${sc?.genre || 'unspecified'}`,
              '- Chord Progression: ' + timing.map(c => `${c.symbol} (beat ${c.startQn}-${c.endQn})`).join(', '),
              `- Total clip length: ${bars * meter.quarterNotesPerBar} quarter-note beats (${bars} bars of ${formatMeter(meter)})`,
              ...(sc?.contractPrompt ? ['- Scene Contract: ' + sc.contractPrompt] : []),
              `- Take Variation Seed: ${takeVariation}`,
              ...(prevSummary ? [prevSummary] : []),
            ];
            const effectiveTemp =
              typeof req.temperature === 'number'
                ? req.temperature
                : existingTrackNotes.length > 0
                  ? 0.95
                  : 0.85;
            const model = resolveModelId();
            const result = await stoppable(args?.[1], (signal) => callGatewayJson('/v1/gemini/chat/completions', {
              model,
              messages: [
                { role: 'system', content: req.system },
                { role: 'user', content: req.skipContextPrefix ? prompt : [...prefix, prompt].join('\n') },
              ],
              temperature: effectiveTemp,
              ...(req.maxTokens ? { max_tokens: req.maxTokens } : {}),
              thinking_level: typeof req.thinkingLevel === 'string'
                ? req.thinkingLevel.toLowerCase() : GEMINI_THINKING.GENERATION_DEFAULT,
            }, 'POST', signal));
            const content = (result.data as {choices?: {message?: {content?: string}}[]} | undefined)?.choices?.[0]?.message?.content;
            if (!result.success || !content) throw new Error(result.error || 'The AI service sent no notes. Try again, or describe the part in other words.');
            return { content, model, tokensUsed: 0 };
          }
          tellPreview();
          return {
            content: JSON.stringify(
              browserFill(systemText, String(req.user ?? ''), sc) ??
                browserPattern(pluginId ?? '', typeof req.user === 'string' ? req.user : userText, sc, {
                  availableRoles: systemRoles,
                  previousNotes: existingTrackNotes,
                }),
            ),
            model: 'browser-offline-pattern',
            usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          };
        }
        if (method === 'generateWithLLMTools') {
          if (!args?.[0]) return { candidates: [] };
          if ((await getAuthHeader()).Authorization) {
            const { model, body } = browserToolBody(args[0] as Parameters<typeof browserToolBody>[0]);
            const result = await stoppable(args[1], (signal) => callGatewayJson(geminiNativeGenerateContentPath(resolveModelId(model)), body, 'POST', signal));
            if (!result.success) throw new Error(result.error || 'The AI service sent no answer. Try again.');
            return result.data;
          }
          const state = loadBrowserProjectState(currentId());
          const resolvedSceneId =
            (activeSceneId && Object.hasOwn(state.scenes, activeSceneId) ? activeSceneId : null) ||
            state.activeSceneId ||
            Object.keys(state.scenes)[0] ||
            'scene-1';
          const scene = state.scenes[resolvedSceneId];
          return browserToolPattern(args[0] as Parameters<typeof browserToolPattern>[0], scene);
        }
        if (method === 'postProcessMidi') {
          return postProcessNotes(args?.[0] as PluginMidiNote[], (args?.[1] ?? {}) as PostProcessOptions, async () => sceneMusic(activeSceneId));
        }
        if (method === 'writeMidiClip') {
          const trackId = typeof args?.[0] === 'string' ? args[0] : '';
          const clip = readSasplayMidi(args?.[1]);
          if (!pluginId || !trackId || !clip) throw Error('These notes could not be written. Try again.');
          const stateStore = getBrowserPluginStateStore();
          const existingTrack = stateStore.listAllTracks().find(t => t.id === trackId && t.pluginId === pluginId);
          const sid = activeSceneId ?? existingTrack?.sceneId;
          if (!existingTrack || !sid || existingTrack.sceneId !== sid) throw Error('Track is not in the selected scene');
          const existingPresetId = typeof existingTrack.meta?.presetId === 'string' ? existingTrack.meta.presetId : null;
          const defaultInst = resolveDefaultBrowserSynthInstrumentId();
          const presetId = pluginId.includes('drum')
            ? 'web-drum-kit'
            : (existingPresetId && getAnySynthPresetById(existingPresetId)?.id)
              ?? resolveDefaultPresetForInstrument(defaultInst, pluginId, existingTrack.role)?.id
              ?? (isSurgeAvailable() ? resolveDefaultSurgePreset(pluginId, existingTrack.role)?.id : null)
              ?? resolveDefaultWebSynthPreset(pluginId, existingTrack.role).id;
          await session.write(() => {
            const beforeNotes = stateStore.captureTrack(pluginId, trackId, sid);
            stateStore.writeClip(pluginId, sid, trackId, clip, presetId);
            recordTrackStep('Write notes', pluginId, sid, trackId, beforeNotes);
          });
          audioEngine.syncTracks(stateStore.listAllTracks());
          window.dispatchEvent(new CustomEvent('sas:freeze-changed'));
          changes.documentChanged(currentId(), ['notes']);
          changes.toolExecuted('pluginHost.writeMidiClip', { trackId });
          return { success: true, trackId, noteCount: clip.notes.length, notesInserted: clip.notes.length };
        }
        if (method === 'getSamplePackRoot') return 'opfs://browser-packs';
        if (method === 'getSamplePackInstalledVersion') return 'browser-web-1.0.0';
        if (method === 'getSamplePackInfo') return null;
        if (method === 'isSamplePackCurrent') return true;
        if (method && pluginId && BUS_CALLS.has(method)) {
          return panelBusCall(pluginId, method, args ?? [], activeSceneId ?? null, undoStep);
        }
        if (method && pluginId && TRACK_FX.has(method)) {
          return trackFxCall(pluginId, method, args ?? [], activeSceneId ?? null, undoStep);
        }
        if (method === 'getAvailableFx' || method === 'rescanAvailableFx') return availableWebFx();
        if (method === 'getTrackLevels') return pluginId ? audioEngine.getTrackLevels(pluginId) : [];
        if (method === 'settings.getAll') return {};
        if (method === 'getPresetCategories') {
          const requestedInst = typeof args?.[0] === 'string' ? normalizeInstrumentAlias(args[0]) : null;
          if (requestedInst) {
            return getOrderedCategoriesForInstrument(requestedInst, pluginId);
          }
          if (isSimulacrumAvailable()) {
            return getOrderedCategoriesForInstrument(SIMULACRUM_INSTRUMENT_ID, pluginId);
          }
          return isSurgeAvailable() ? getSurgeCategories() : getWebSynthPresetCategories();
        }
        if (method === 'getPluginPresets') {
          const category = typeof args?.[0] === 'string' ? args[0] : typeof args?.[1] === 'string' ? args[1] : null;
          const requestedInst =
            (typeof args?.[2] === 'string' ? normalizeInstrumentAlias(args[2]) : null)
            ?? (isSimulacrumAvailable() ? SIMULACRUM_INSTRUMENT_ID : null);
          const saved = presets.list(String(pluginId), category ?? undefined);
          if (requestedInst && requestedInst !== SURGE_INSTRUMENT_ID && requestedInst !== 'web-synth') {
            return [
              ...listPresetsForInstrument({ instrumentId: requestedInst, category, pluginId }).map((p) => ({
                id: p.id,
                name: p.name,
                category: p.category,
                description: p.description,
                pluginId: p.instrumentId,
                format: 'wasm',
                isUserPreset: p.isUserPreset,
                isFavorite: p.isFavorite,
              })),
              ...saved,
            ];
          }
          if (requestedInst !== 'web-synth' && isSurgeAvailable()) {
            return [...getSurgePresets(category).map((p) => ({
              id: p.id,
              name: p.name,
              category: p.displayCategory,
              description: p.description,
              pluginId: SURGE_INSTRUMENT_ID,
              format: 'wasm',
            })), ...saved];
          }
          return [...getWebSynthPresets(category).map((p) => ({
            id: p.id,
            name: p.name,
            category: p.category,
            description: p.description,
            pluginId: 'web-synth',
            format: usesGrimoire() ? 'wasm' : 'web-audio',
          })), ...saved];
        }
        if (method === 'getAvailableInstruments') {
          if (pluginId && soundFamily(pluginId) !== 'synth') {
            return [];
          }
          const loadedWasm = getLoadedWasmInstrumentSpecs();
          const simulacrumSpec = loadedWasm.find((s) => s.id === SIMULACRUM_INSTRUMENT_ID);
          const list = [];
          if (simulacrumSpec) {
            const def = resolveDefaultPresetForInstrument(simulacrumSpec.id, pluginId);
            list.push({
              id: simulacrumSpec.id,
              pluginId: simulacrumSpec.id,
              name: simulacrumSpec.name,
              manufacturer: simulacrumSpec.manufacturer,
              type: 'synth',
              format: 'wasm',
              isDefault: true,
              defaultPresetId: def?.id ?? null,
              presetCount: listPresetsForInstrument({ instrumentId: simulacrumSpec.id, pluginId }).filter((p) => !p.isUserPreset).length,
            });
          }
          if (isSurgeAvailable()) {
            const defaultSurge = resolveDefaultSurgePreset(pluginId);
            list.push({
              id: SURGE_INSTRUMENT_ID,
              pluginId: SURGE_INSTRUMENT_ID,
              name: 'Surge XT',
              manufacturer: 'Surge Synth Team',
              type: 'synth',
              format: 'wasm',
              isDefault: list.length === 0,
              defaultPresetId: defaultSurge?.id ?? null,
              presetCount: getSurgePresets().length,
            });
          }
          for (const spec of loadedWasm) {
            if (spec.id === SIMULACRUM_INSTRUMENT_ID) continue;
            const def = resolveDefaultPresetForInstrument(spec.id, pluginId);
            list.push({
              id: spec.id,
              pluginId: spec.id,
              name: spec.name,
              manufacturer: spec.manufacturer,
              type: 'synth',
              format: 'wasm',
              isDefault: list.length === 0,
              defaultPresetId: def?.id ?? null,
              presetCount: listPresetsForInstrument({ instrumentId: spec.id, pluginId }).filter((p) => !p.isUserPreset).length,
            });
          }
          if (list.length === 0 || loadedWasm.length > 0) {
            const defaultPreset = resolveDefaultWebSynthPreset(pluginId);
            list.push({
              id: 'web-synth',
              pluginId: 'web-synth',
              name: 'Web Poly Synth',
              manufacturer: 'Signals & Sorcery',
              type: 'synth',
              format: usesGrimoire() ? 'wasm' : 'web-audio',
              isDefault: list.length === 0,
              defaultPresetId: defaultPreset.id,
              presetCount: getWebSynthPresets().length,
            });
          }
          return list;
        }
        if (method === 'getBrowserSynthEngines') {
          return listBrowserSynthEngines(pluginId);
        }
        if (method === 'getSynthCategories') {
          const instId = typeof args?.[0] === 'string' && args[0]
            ? (normalizeInstrumentAlias(args[0]) ?? args[0])
            : resolveDefaultBrowserSynthInstrumentId();
          const role = typeof args?.[1] === 'string' ? args[1] : null;
          return getOrderedCategoriesForInstrument(instId, pluginId, role);
        }
        if (method === 'listSynthPresets') {
          const opts = (args?.[0] && typeof args[0] === 'object' ? args[0] : {}) as {
            instrumentId?: string;
            category?: string | null;
            query?: string | null;
            favoritesOnly?: boolean;
            userOnly?: boolean;
            role?: string | null;
          };
          const instId = opts.instrumentId
            ? (normalizeInstrumentAlias(opts.instrumentId) ?? opts.instrumentId)
            : resolveDefaultBrowserSynthInstrumentId();
          return listPresetsForInstrument({
            instrumentId: instId,
            category: opts.category ?? null,
            query: opts.query ?? null,
            favoritesOnly: opts.favoritesOnly === true,
            userOnly: opts.userOnly === true,
            pluginId,
            role: opts.role ?? null,
          });
        }
        if (method === 'saveUserSynthPreset') {
          const input = (args?.[0] && typeof args[0] === 'object' ? args[0] : {}) as {
            name: string;
            sourcePresetId: string;
            category?: string;
            role?: string;
            instrumentId?: string;
          };
          return saveUserSynthPreset(input);
        }
        if (method === 'renameUserSynthPreset') {
          const id = typeof args?.[0] === 'string' ? args[0] : '';
          const updates = (args?.[1] && typeof args[1] === 'object' ? args[1] : {}) as { name?: string; category?: string };
          return renameUserSynthPreset(id, updates);
        }
        if (method === 'deleteUserSynthPreset') {
          const id = typeof args?.[0] === 'string' ? args[0] : '';
          return { deleted: deleteUserSynthPreset(id) };
        }
        if (method === 'toggleFavoriteSynthPreset') {
          const id = typeof args?.[0] === 'string' ? args[0] : '';
          return { favorite: toggleFavoriteSynthPreset(id) };
        }
        if (method === 'previewPreset' || method === 'auditionPreset') {
          const rawPresetId = typeof args?.[0] === 'string' ? args[0] : undefined;
          const presetId = unwrapPlayablePresetId(rawPresetId) ?? rawPresetId;
          const ctx = audioEngine.ensureContext();
          const out = ctx?.destination ?? null;
          if (usesGrimoire() && ctx) {
            if (presetId && isWasmInstrumentPresetId(presetId)) {
              const resolvedId = await auditionWasmInstrumentPreset(ctx, presetId);
              return { success: true, presetId: rawPresetId ?? resolvedId };
            }
            if (isSurgePresetId(presetId) || (isSurgeAvailable() && !getWebSynthPresetById(presetId))) {
              const resolvedId = await auditionSurgePreset(ctx, presetId);
              return { success: true, presetId: rawPresetId ?? resolvedId };
            }
            await auditionGrimoire(ctx, presetId);
            return { success: true, presetId: rawPresetId ?? getWebSynthPresetById(presetId)?.id ?? null };
          }
          const scheduled = auditionWebSynthPreset(ctx, out, presetId);
          return {
            success: scheduled > 0,
            presetId: rawPresetId ?? getWebSynthPresetById(presetId)?.id ?? getSurgePresetById(presetId)?.id ?? null,
          };
        }
        if (method === 'getHostCapabilities') return { projectKind: 'core', unsupported: [...WEB_UNSUPPORTED_CALLS], revision: 1 };
        return answerUnbuiltPanelCall(String(method));
      },
      subscribe: changes.subscribeHost,
      };
    })(),
    pluginManager: {
      list: panels.list,
      reorder: panels.reorder,
      setEnabled: panels.setEnabled,
      refresh: unsupportedOnWeb('Looking for new panels'),
      install: unsupportedOnWeb('Installing panel plugins'),
      remove: unsupportedOnWeb('Removing panel plugins'),
      scan: async () => ({
        success: false,
        unsupported: true,
        plugins: [],
        message: 'Native VST3/AU plugin scanning is available in the desktop app.',
      }),
      openFolder: unsupportedOnWeb('Opening the plugins folder'),
      relaunchApp: unsupportedOnWeb('Relaunching the app'),
    },
    logging: {
      enable: unsupportedOnWeb('Log files'),
      disable: unsupportedOnWeb('Log files'),
      isEnabled: async () => ({ enabled: false }),
      getPath: async () => ({ path: '' }),
      openFolder: unsupportedOnWeb('Log files'),
      tag: async () => {},
    },
    shell: {
      openExternal: async (url: string) => {
        if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
          window.open(url, '_blank', 'noopener,noreferrer');
          return { success: true };
        }
        return { success: false, error: 'Only http/https URLs can be opened in browser mode.' };
      },
    },
    window: {
      minimize: () => {},
      maximize: () => {},
      close: () => {},
    },
    appPaths: {
      getPaths: async () => [],
      reveal: unsupportedOnWeb('Opening a folder'),
      clearAbletonExports: unsupportedDesktopTool,
    },
    cli: {
      getStatus: async () => ({ installed: false }),
    },
    contractPrompt: {
      generate: async (params: BrowserContractPromptParams) => {
        const pid = currentId();
        const st = loadBrowserProjectState(pid);
        const targetSid =
          (params.sceneId && Object.hasOwn(st.scenes, params.sceneId) ? params.sceneId : null) ||
          st.activeSceneId ||
          Object.keys(st.scenes)[0] ||
          'scene-1';
        const currentScene = st.scenes[targetSid];
        const result = await generateContractPromptViaGateway(
          {
            ...params,
            projectId: params.projectId ?? pid,
            timeSignature: params.timeSignature ?? currentScene?.timeSignature,
            meterAuthority: params.meterAuthority ?? (params.shuffle ? 'caller' : undefined),
            allowOfflineFallback: true,
            avoidKey: params.avoidKey ?? currentScene?.key ?? null,
            avoidChords: params.avoidChords ?? currentScene?.chords ?? undefined,
          },
          callGatewayJson,
        );
        syncGeneratedContractChords({ audioEngine, result });
        if ((result as { offlineFallback?: boolean }).offlineFallback === true) {
          try {
            if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
              window.dispatchEvent(
                new CustomEvent('sas:plugin-toast', {
                  detail: {
                    pluginId: 'studio',
                    type: 'info',
                    title: 'Offline preview',
                    message: 'Offline preview — sign in for AI generation',
                  },
                }),
              );
            }
          } catch {
            // Ignore event dispatch errors in headless/non-DOM environments
          }
        }
        return result;
      },
    },
    audioEngine: {
      getStatus: async () => ({
        status: audioEngine.getState().contextState === 'running' ? 'running' : 'stopped',
        version: 'browser-web-1.0.0',
      }),
    },
    engine: {
      start: async () => audioEngine.resume(),
      stop: async () => deck.stopAll(),
      play: async () => deck.play(),
      pause: async () => deck.pause(),
      seek: async (beats: number) => audioEngine.seek(beats),
      setTempo: setLocalTempo,
      setMasterVolume: async (volume: number) => audioEngine.setMasterVolume(volume),
      setMasterMute: async (muted: boolean) => audioEngine.setMuted(muted),
      getHealthMetrics: async () => ({
        ok: true,
        // Not measured in the browser: null, never a clean zero.
        cpu: null,
        xruns: null,
        audioContextState: audioEngine.getState().contextState,
      }),
      onDeckBoundary,
      onAllDecksStopped: (cb: () => void): Unsub => onDeckPlaying(({ value }) => { if (value === false) cb(); }),
      onAudioDevicesChanged: () => noopUnsub,
      onDeckStateChanged: onDeckPlaying,
      onGraphReady: () => noopUnsub,
      onPerformanceDeckStateChanged: () => noopUnsub,
      // The Web engine stopping itself (a scene that can no longer be armed) reaches the deck as Electron's stall
      // does: the deck stops showing "playing" and the reason is shown.
      onPlaybackStalled: onStalled,
      onProjectLoaded: onBrowserProjectLoaded,
      onSystemDefaultDeviceChanged: () => noopUnsub,
      onTrackStateChanged: () => noopUnsub,
      onTransportStateChanged: (cb?: (st: unknown) => void) =>
        typeof cb === 'function' ? onTransportTurn(cb) : noopUnsub,
      ...fallbacks.engineExtensions,
    },
    engineState: {
      getState: async () => {
        const st = audioEngine.getState();
        const pid = currentId();
        const seeded = ensureDefaultBrowserScene(pid, st.bpm);
        syncActiveSceneChords({
          audioEngine,
          scenes: seeded.scenes,
          activeSceneId: seeded.activeSceneId,
        });
        return {
          ready: true,
          project: seeded.project,
          scenes: seeded.scenes,
          activeSceneId: seeded.activeSceneId,
          tracks: seeded.project.tracks,
          decks: [],
          transport: { playing: st.playing, bpm: st.bpm, positionBeats: st.positionBeats },
        };
      },
      refreshState: async () => ({ success: true }),
      // Tells a whole engine state (tracks, decks), which only Electron's engine holds. The transport is told above.
      onStateChanged: () => noopUnsub,
      onDeckStateChanged: onDeckPlaying,
      onGraphReady: () => noopUnsub,
      onPerformanceDeckStateChanged: () => noopUnsub,
      onPlaybackStalled: onStalled,
      onProjectLoaded: onBrowserProjectLoaded,
      onProjectLoadingState: () => noopUnsub,
      onTrackStateChanged: () => noopUnsub,
    },
    events: {
      onDomainEvent: changes.onDomainEvent,
    },
    mutations: {
      onToolExecuted: changes.onToolExecuted,
    },
    loopProject: {
      updateSceneDisplayName: async (sceneId: string, displayName: string | null, undoStep?: string) =>
        edit('scenes', () => {
          const pid = currentId();
          const beforeSnap = cloneSnap(loadBrowserProjectState(pid));
          const res = persistSceneName(pid, sceneId, displayName ?? '');
          // A rename is one Undo step, as in every DAW; the scene's first name, written by a contract
          // description, is part of that description's step.
          if (res.success && res.state) recordBrowserUndo('Rename scene', pid, beforeSnap, res.state, undoStep);
          return { ...res, displayName: res.state?.scenes[sceneId]?.name };
        }),
    },
    transition: {
      onRenderLockEvent: (listener: (event: FreezeRenderEvent) => void): Unsub => {
        renderListeners.add(listener);
        return () => { renderListeners.delete(listener); };
      },
    },
    masterMonitor: {
      applyPersisted: async (snapshot?: unknown) => masterFx.applyPersisted(snapshot),
      captureState: async () => masterFx.captureState(),
      getLevels: async () => audioEngine.getLevels(),
      getStatus: async () => masterFx.getStatus(),
      listAvailableFx: async () => masterFx.listAvailableFx(),
      listFx: async () => masterFx.listFx(),
      loadFx: async (id: string, index?: number) => masterFx.loadFx(id, index),
      moveFx: async (from: number | string, toIndex: number) => masterFx.moveFx(from, toIndex),
      removeFx: async (idOrIndex: string | number) => masterFx.removeFx(idOrIndex),
      rescanAvailableFx: async () => masterFx.listAvailableFx(),
      setFxEnabled: async (idOrIndex: string | number, enabled: boolean) =>
        masterFx.setFxEnabled(idOrIndex, enabled),
      showFxEditor: async (index: number) => {
        const target = masterFx.editorOf(index, () => audioEngine.getState().bpm);
        if (!target) return { success: false, error: 'This effect is not there any more.' };
        showFxEditor(target);
        return { success: true };
      },
      onChanged: (cb: (fx: unknown) => void) => masterFx.onChanged(cb),
    },
    mcp: {
      initialize: unsupportedDesktopTool,
      getStatus: async () => ({ connected: false }),
      callTool: unsupportedDesktopTool,
      execute: unsupportedDesktopTool,
      getTools: async () => ({ tools: [] }),
      start: async () => {},
      stop: async () => {},
      setProvider: unsupportedDesktopTool,
      onStatusChange: () => noopUnsub,
      onError: () => noopUnsub,
    },
    samplePack: {
      cancelDownload: async () => ({ success: true }),
      checkInstallation: async (packId?: string) => {
        const bytes = typeof packId === 'string' && packId ? await getBrowserSamplePackCache().get(packId) : null;
        const installed = bytes !== null;
        return {
          flagInstalled: installed,
          dbSampleCount: installed ? 1 : 0,
          installed,
        };
      },
      getAvailablePacks: async () => {
        const hdr = await getAuthHeader();
        return getBrowserSamplePackCache().listAvailable(
          (p) => studioFetch(p),
          Boolean(hdr.Authorization),
        );
      },
      getPackInstallInfo: async (packId?: string) => {
        const bytes = typeof packId === 'string' && packId ? await getBrowserSamplePackCache().get(packId) : null;
        return bytes !== null
          ? { installed: true, sampleCount: 1, version: 'browser-web-1.0.0' }
          : null;
      },
      getStatus: async () => ({ status: 'idle', progress: 0, message: '' }),
      isPackInstalled: async (packId?: string) => {
        if (typeof packId !== 'string' || !packId) return false;
        return (await getBrowserSamplePackCache().get(packId)) !== null;
      },
      onProgress: () => noopUnsub,
      startDownload: unsupportedOnWeb('Sample pack downloads'),
    },
    scanner: {
      onScanComplete: () => noopUnsub,
      onStructureValid: () => noopUnsub,
      onStructureViolation: () => noopUnsub,
    },
    scene: {
      getLevels: async () => ({
        success: true,
        supported: 'yes' as const,
        levels: Object.fromEntries(Object.entries(loadBrowserProjectState(currentId()).scenes)
          .flatMap(([id, scene]) => (scene.levelDb ? [[id, scene.levelDb]] : []))),
      }),
      setLevel: setSceneLevel,
      setLoopRange,
      getLoopRanges: async (sceneIds: string[]) => ({
        success: true, ranges: Object.fromEntries(sceneIds.map((id) => [id, loopRangeOf(id)])),
      }),
      acquireLevelStream: async () => {
        sceneMeters.wanted += 1;
        if (!sceneMeters.timer) sceneMeters.timer = window.setInterval(pushSceneMeter, 66);
        return { success: true };
      },
      releaseLevelStream: async () => {
        sceneMeters.wanted = Math.max(0, sceneMeters.wanted - 1);
        if (sceneMeters.wanted === 0) {
          window.clearInterval(sceneMeters.timer);
          sceneMeters.timer = 0;
        }
        return { success: true };
      },
      onLevels: (listener: (push: { levels: Record<string, StereoDb> }) => void) => {
        sceneMeters.listeners.add(listener);
        sceneMeters.last = '';
        return () => { sceneMeters.listeners.delete(listener); };
      },
      getBars: async (sceneId: string) => {
        const scene = sceneCalled(sceneId);
        return scene ? { success: true, bars: clampSceneBars(scene.bars) } : { success: false, error: 'Scene not found' };
      },
      getTimeSignature: async (sceneId: string) => {
        const scene = sceneCalled(sceneId);
        const meter = tryParseTimeSignature(scene?.timeSignature);
        return scene ? { success: true, timeSignature: meter ? formatMeter(meter) : DEFAULT_TIME_SIGNATURE } : { success: false, error: 'Scene not found' };
      },
      setBars: setSceneLength,
      setTimeSignature: async (sceneId: string, timeSignature: string, undoStep?: string) => edit('scenes', () => {
        const pid = currentId();
        const res = saveTiming('Change time signature', pid, undoStep, () => persistSceneTimeSignature(pid, sceneId, timeSignature));
        if ('state' in res && res.success && res.state) {
          if (res.state.activeSceneId === sceneId) audioEngine.syncTracks(getBrowserPluginStateStore().listAllTracks());
        }
        return res;
      }),
    },
    toast: {
      show: async (payload: unknown) => {
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
          const detail = payload && typeof payload === 'object' ? payload : { message: String(payload ?? ''), type: 'info' };
          window.dispatchEvent(new CustomEvent('sas:plugin-toast', { detail }));
        }
        return { success: true };
      },
      // BrowserToastHost shows these on Web. Desktop's own toasts would show each one a second time.
      onShow: () => noopUnsub,
    },
    tools: {
      execute: async (name: string, params?: unknown) => tools.has(name) ? tools.run(name, params) : unsupportedDesktopTool(),
      list: async () => ({ tools: [] }),
    },
    trackControl: {
      setMute: async (
        arg1: string | { trackId: string; muted: boolean },
        muted?: boolean,
      ) => edit('tracks', () => {
        const trackId = typeof arg1 === 'string' ? arg1 : arg1.trackId;
        const val = typeof arg1 === 'string' ? muted : arg1.muted;
        if (typeof val !== 'boolean') return { success: false, error: 'Invalid muted value' };
        if (!plugins.updateTrackById(trackId, { muted: val })) return { success: false, error: 'Track not found' };
        return audioEngine.setTrackMute(trackId, val);
      }, () => tellTrackState(typeof arg1 === 'string' ? arg1 : arg1.trackId)),
      setPan: async (
        arg1: string | { trackId: string; pan: number },
        pan?: number,
      ) => edit('tracks', () => {
        const trackId = typeof arg1 === 'string' ? arg1 : arg1.trackId;
        const val = typeof arg1 === 'string' ? pan : arg1.pan;
        if (typeof val !== 'number' || !Number.isFinite(val)) return { success: false, error: 'Invalid pan value' };
        if (!plugins.updateTrackById(trackId, { pan: val })) return { success: false, error: 'Track not found' };
        return audioEngine.setTrackPan(trackId, val);
      }),
      setSolo: async (
        arg1: string | { trackId: string; solo: boolean },
        solo?: boolean,
      ) => edit('tracks', () => {
        const trackId = typeof arg1 === 'string' ? arg1 : arg1.trackId;
        const val = typeof arg1 === 'string' ? solo : arg1.solo;
        if (typeof val !== 'boolean') return { success: false, error: 'Invalid solo value' };
        if (!plugins.updateTrackById(trackId, { soloed: val })) return { success: false, error: 'Track not found' };
        return audioEngine.setTrackSolo(trackId, val);
      }, () => tellTrackState(typeof arg1 === 'string' ? arg1 : arg1.trackId)),
      setVolume: async (
        arg1: string | { trackId: string; volume: number },
        volume?: number,
      ) => edit('tracks', () => {
        const trackId = typeof arg1 === 'string' ? arg1 : arg1.trackId;
        const val = typeof arg1 === 'string' ? volume : arg1.volume;
        if (typeof val !== 'number' || !Number.isFinite(val)) return { success: false, error: 'Invalid volume value' };
        if (!plugins.updateTrackById(trackId, { volume: val })) return { success: false, error: 'Track not found' };
        return audioEngine.setTrackVolume(trackId, val);
      }),
    },
    versionUpdate: {
      onUpdateAvailable: () => noopUnsub,
    },
    onMCPStatus: () => noopUnsub,
    onMCPTracking: () => noopUnsub,
    removeAllListeners: () => {},
  };
}

if (typeof window !== 'undefined' && !(window as unknown as { electronAPI?: unknown }).electronAPI) {
  watchPageLeaving();
  const electronAPI = createBrowserElectronAPI();
  refuseMissingCalls(electronAPI);
  const { pluginHost } = electronAPI;
  pluginHost.invoke = clipEditsInTurn(pluginHost.invoke, () => loadBrowserProjectState(readActiveProjectId() ?? 'browser-default').activeSceneId);
  keepLateEdits(electronAPI, { projectId: openProjectId, state: () => loadBrowserProjectState(openProjectId()), plugins: getBrowserPluginStateStore() },
    { isBehind: changedInAnotherTab, startAgain: () => window.location.reload() });
  (window as unknown as { electronAPI: unknown }).electronAPI = electronAPI;
  const packCache = getBrowserSamplePackCache();
  (window as unknown as { __SAS_PHASE3__?: unknown }).__SAS_PHASE3__ = {
    importAudioBytes: async (fileName: string, byteArray: number[]) =>
      importAudioBytes(fileName, new Uint8Array(byteArray), {
        projectId: readActiveProjectId(),
        gatewayBase: getGatewayBase(),
        authHeader: await getAuthHeader(),
      }),
    getLocalImportedBlobs,
    buildSasplayZip: (projectName?: string) => {
      const activeId = readActiveProjectId() ?? 'browser-preview';
      const active = readLocalProjects().find((p) => p.id === activeId);
      const st = getBrowserAudioEngine().getState();
      const persisted = loadBrowserProjectState(activeId);
      const pluginStore = getBrowserPluginStateStore();
      const sceneIds = Object.keys(persisted.scenes);
      const seenTrackIds = new Set<string>();
      const tracks: Record<string, unknown>[] = [];
      for (const sid of sceneIds.length > 0 ? sceneIds : [persisted.activeSceneId ?? 'scene-1']) {
        for (const trk of pluginStore.listSceneTracks(sid)) {
          if (!seenTrackIds.has(trk.id)) {
            seenTrackIds.add(trk.id);
            tracks.push(exportSasplayTrack(trk, pluginStore));
          }
        }
      }
      const zip = buildSasplayZip({
        projectId: activeId,
        projectName: projectName ?? active?.name ?? 'Untitled Lab Project',
        bpm: st.bpm,
        beatsPerBar: st.beatsPerBar,
        activeSceneId: persisted.activeSceneId,
        arrangement: persisted.arrangement,
        scenes: Object.values(persisted.scenes).map((s) => ({ ...s })),
        tracks,
      });
      return {
        fileName: zip.fileName,
        byteLen: zip.bytes.length,
        magicHex: Array.from(zip.bytes.subarray(0, 4))
          .map((b) => b.toString(16).padStart(2, '0'))
          .join(''),
        hasBlobUrl: Boolean(zip.blobUrl),
      };
    },
    buildSasseed: (projectName?: string) => {
      const activeId = readActiveProjectId() ?? 'browser-preview';
      const active = readLocalProjects().find((p) => p.id === activeId);
      const st = getBrowserAudioEngine().getState();
      const seed = buildSasseedContainer({
        projectId: activeId,
        projectName: projectName ?? active?.name ?? 'Untitled Lab Seed',
        bpm: st.bpm,
        beatsPerBar: st.beatsPerBar,
      });
      return {
        fileName: seed.fileName,
        byteLen: seed.bytes.length,
        magicHex: seed.magicHex,
        ppq: seed.manifest.ppq,
        verify: seed.verify,
      };
    },
    testPackCacheRoundtrip: async (packId: string, byteArray: number[]) => {
      const putRes = await packCache.put(packId, new Uint8Array(byteArray));
      const got = await packCache.get(packId);
      return { stored: putRes.stored, byteLen: got?.length ?? 0 };
    },
  };
}

export {};
