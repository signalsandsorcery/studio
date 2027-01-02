/**
 * S-242 (10-04, mgmt's ruling) — no project write lands in a half-switched state.
 *
 * While a project open / create / bind is in flight (`project-transition-guard.ts`), every project-WRITING entry
 * point waits for it to finish (bounded, `PROJECT_WRITE_WAIT_MS`), then runs against the project the transition left
 * bound — or is refused with `PROJECT_STILL_LOADING`. Reads never wait. Three chokepoints:
 *
 *  - agent tools: `ToolRegistry.execute` (non-`readOnly` tools; `shouldGateToolDuringTransition`);
 *  - panel plugins: `pluginHost:invoke` / `invokePluginHostMethod` (`shouldGateHostMethod`);
 *  - renderer IPC: `installIpcProjectWriteGate` wraps the handler of every channel `shouldGateIpcChannel` names, at
 *    registration — one place instead of 355 `ipcMain.handle` sites.
 *
 * The classification comes from the coverage ledgers the guard tests already force every channel / host method
 * into (`kind: 'mutating' | 'read'`), plus the explicit writer list below for the host methods the ledger excludes.
 * `project-write-gate.test.ts` fails when an excluded host method is in neither list.
 */
import { captureDenied } from './consent-ledger';
import { IMPORT_ON_HOLD } from './plugin-host-core-classification';
import type { IpcMainInvokeEvent } from 'electron';
import { CHANNEL_TOOL_MAP, EXCLUDED_CHANNELS } from '../tools/tool-coverage-ledger';
import { isPreviewRecordingTool } from '../tools/tool-core-classification';
import { HOST_METHOD_TOOL_MAP } from '../tools/plugin-host-coverage-ledger';
import { gateProjectWrite, isProjectTransitionInProgress } from './project-transition-guard';
import { coreOperationBindingKey } from './core-operation-guard';
import { getCurrentCoreProject, isCoreProjectOpening } from './core-project-state';
import { PluginError } from '../../shared/types/plugin-sdk.types';
import { classifyHostMethodForCore, coreHostUnsupportedError } from './plugin-host-core-classification';
import { BUFFER_SIZE_NOT_YET } from '../../shared/constants/audio-buffer';
import { PREVIEW_SAMPLE_LIBRARY_HOST_METHODS } from '../../shared/preview/preview-limitations';
import { recordingRefusalMessage, STORE_RECORDING_IPC_CHANNELS, storeRecordingLab } from './store-recording-lab';

/** S-522: the core-aware channels that never write the document: they run on a read-only core document too. */
const CORE_TRANSPORT_IPC_CHANNELS: readonly string[] = [
  'arrangement:play',
  'arrangement:stop',
  'arrangement:seek',
  'arrangement:setLoop',
  'audio:testTone',
];

/** Trial 1 r3: the deck channels a core project serves (session and clock only; never a document write). */
const CORE_DECK_IPC_CHANNELS: readonly string[] = [
  'deck:play',
  'deck:stop',
  'deck:stopAll',
  'deck:setActiveScene',
  'deck:mute',
  'deck:unmute',
];

/**
 * S-661: the pane's doors that change no document (the session clipboard, leaving arrange mode, the ruler loop);
 * S-593: "Hear without" (the core's arrangement.setHearWithout session switch).
 */
const CORE_ARRANGEMENT_SESSION_IPC_CHANNELS: readonly string[] = ['arrangement:clipboardSet', 'arrangement:leaveMode', 'arrangement:setLoopRange', 'arrangement:setSceneGainsBypassed'];

/**
 * S-658: gated channels that never write the project: the app's settings store, the plugin manager (its tool twins
 * plugin_enable / plugin_disable / plugin_install / plugin_remove / panel_reorder run as-is on core projects), the pack
 * download's cancel (pack_cancel, as-is), and the Scenes list's Export (a file outside the package; export_audio's core
 * path). They run on a read-only core document too.
 */
const CORE_NO_DOCUMENT_IPC_CHANNELS: readonly string[] = [
  'store:set',
  'store:delete',
  'plugin:setEnabled',
  'plugin:install',
  'plugin:installMissing',
  'plugin:remove',
  'plugin:reorder',
  // The Video tab: a song's film and its ready files stand in the app's data folder, beside the project, never in it
  'songVisuals:takeFilm',
  'songVisuals:layAlong',
  'songVisuals:change',
  'songVisuals:forget',
  'pack:start-download', // #608: a stock folder pack's install (files under the app's sample-packs root)
  'pack:cancel-download',
  'sample-pack:cancel-download',
  // A user's own drum and instrument packs: files under the app's data folder, no database row and no project
  'user-samples:commit',
  'user-samples:restore',
  'user-samples:remove-pack',
  'user-samples:put-back',
  'user-samples:purge-removed',
  'user-samples:disable-factory-pack',
  'user-samples:enable-factory-pack',
  'audio:exportScene',
  // The bundle for Ableton Live: files in Live's folder for its extension, made from the open document
  'ableton:exportScene',
  'ableton:exportProject',
  'ableton:clearExports',
];

/**
 * J17 (S-871): the gated channels whose handlers fork to their tool's core body (core-ipc-tool-fork.ts and the
 * handlers' own forks) and that change no document: the engine's session and the machine (the output pair, the input
 * meter, the recording latency, the clip latch, the scene loop markers, the master monitor chain, the app's settings
 * store). They run on a read-only core document too.
 */
const CORE_SESSION_TOOL_IPC_CHANNELS: readonly string[] = [
  'deck:setOutputDevice', // audio_set_output_device (the one output pair; Deck B refused, D-674)
  'audioDevice:setRecordingLatencyOffset', // input_set_latency (machine-global)
  'audioRouting:probeMicLatency', // the same tool, measuring
  // S-903 (review MED-1): audioDevice:start/stopInputMonitoring are PREVIEW_RECORDING_IPC_CHANNELS (refused)
  'audioDevice:clearInputClipIndicator', // recording_clear_input_clip_indicator
  'scene:setLoopRange', // scene_set_loop_range (core run state, S-651; the handler forks to core-scene-loops.ts)
  // master_monitor_set_fx (as-is, S-653: the engine's run state in C++'s masterMonitor.* shapes, kept in the app store)
  'masterMonitor:loadFx',
  'masterMonitor:removeFx',
  'masterMonitor:moveFx',
  'masterMonitor:setFxEnabled',
  'settings:set', // settings_set (as-is: the app's settings store; SetupWizard residue)
  // The Transitions tab: kept beside the project, not in its document
  'arrangement:transitions:choose', // select_transition
  'arrangement:transitions:remove', // remove_transition_option
  'arrangement:publish:takeDown', // take_down_song (the list of published songs is kept beside the projects)
  'arrangement:publish:updateGlyphs', // update_song_glyphs (only the music site changes)
];

/**
 * J17 (S-871): the gated channels whose handlers fork to their tool's core body and DO write the document (one
 * intent batch each, one undo step): the legacy track rows' Mute / Solo / fader / pan, the Anchor Mix apply.
 */
const CORE_DOCUMENT_TOOL_IPC_CHANNELS: readonly string[] = [
  'track:setMute', // dsl_track_mute
  'track:setSolo', // dsl_track_solo
  'track:setVolume', // dsl_track_volume
  'track:setPan', // dsl_track_pan
  'anchorMix:apply', // anchor_mix (its core body; the measure, anchorMix:plan, is a read and forks too)
  'arrangement:transitions:make', // generate_transition_options (it may render the layers' stems into the package)
  'arrangement:publish:start', // publish_song (the same)
];

/**
 * J17 (S-871): gated channels whose tool twin runs on a core project but that are refused there anyway, each with
 * the reason it is refused (the refusal's words). The drift guard (`core-ipc-parity.j17.test.ts`) fails on a gated
 * channel with a core-routed twin that is neither core-aware nor named here. Since J17 every other such channel
 * either forks to its twin's core body or was dead and is gone.
 */
export const CORE_REFUSED_IPC_CHANNELS: Readonly<Record<string, string>> = {};

/**
 * S-487 (L5 S4, doc 12 §4 "Writes outside the registry"): the gated (project-writing) IPC channels that ARE core-aware
 * on a core project. Every other gated channel is refused there with `unsupported_in_core_project` before its
 * handler runs, because its handler writes the music DB or a project-state RPC (the renderer's flows reach the core
 * through the registry's core handlers instead). The project lifecycle channels fork on the kind (S2); undo/redo are
 * the core's `intent.undo` / `intent.redo` (undo-service.ts).
 */
export const CORE_AWARE_IPC_CHANNELS: ReadonlySet<string> = new Set([
  'binding:launchProject',
  'binding:newProject',
  'binding:removeProject',
  'project:open',
  'project:save',
  'project:saveAs',
  'project:exportFile', // writes a file beside the project, never the project
  'undo:undo',
  'undo:redo',
  // S-496 (S6): the scene musical context; the handlers fork to core-scene-ipc.ts on a core project.
  'project-binding:save-scene-chord-progression',
  'project-binding:save-scene-genre',
  // Trial 1 r3: the scene length and meter; the handlers fork to core-scene-ipc.ts on a core project (they were
  // refused here before their core branch ran: Steve still could not set bars from the UI).
  'scene:setBars',
  'scene:setTimeSignature',
  // Trial 1 r4: the rest of the contract apply (tempo, the scene's name); the handlers fork to core-scene-ipc.ts.
  'project-binding:save-tempo',
  'deck:setGlobalBPM',
  'loop-project:update-scene-display-name',
  // Trial 1 r3: Play, Stop, Stop all, the deck's scene (the handlers fork to core-deck-play.ts) and the pure deck
  // RPCs the core serves in C++'s shapes (deck.mute / deck.unmute, deck.setLoopBars).
  ...CORE_DECK_IPC_CHANNELS,
  // S-578 (mgmt review): a loop length other than the scene's is a scene-length write on a core project (scene:setBars'
  // path), so it is core-aware but NOT read-only safe.
  'deck:setLoopBars',
  // S-600: a deck's BPM is the project tempo on a core project (deck:setGlobalBPM's path; the project's own tempo is a
  // no-op), so it is core-aware but NOT read-only safe.
  'deck:setBPM',
  // S-642: the Load button (deck-load-service.ts forks to core-perf-deck.ts: deck B bounces and loads, deck A selects)
  'deck-assignment:load-scene-to-deck',
  // S-656: the scene ❄ (freeze and unfreeze); the handler's batch forks to the core (track-freeze-service.ts), the
  // scene_freeze tool's path. It writes the document (freeze swaps), so it is NOT read-only safe.
  'freeze:scene',
  // S-658: the Scenes list's create / delete / duplicate / select (the handlers fork to core-scene-ipc.ts, the core
  // handlers of scene_create / scene_delete / scene_duplicate / scene_activate). Create, delete and duplicate write the document (not read-only safe).
  'project-binding:create-scene',
  'project-binding:delete-scene',
  'project-binding:duplicate-scene',
  'project-binding:switch-active-scene', // a session change (deck:setActiveScene's), read-only safe below
  // J3 (S-871): the +Transition button (the handler forks to core-transitions.ts: create_transition_scene's core body).
  // A document write, NOT read-only safe.
  'project-binding:create-transition-scene',
  // J7 (S-871): the stems panel's texture generation (the handler forks to core-stems.ts: the Lyria files saved
  // machine-level, never the music DB or the package). Writes no document.
  'audio-texture:generate',
  ...CORE_NO_DOCUMENT_IPC_CHANNELS,
  // J17 (S-871): the channels that fork to their agent twin's core body (core-ipc-tool-fork.ts)
  ...CORE_SESSION_TOOL_IPC_CHANNELS,
  ...CORE_DOCUMENT_TOOL_IPC_CHANNELS,
  // S-661: the arrangement pane's edit doors (the handlers fork to core-arrangement-pane.ts: the S-636 edit store, the
  // core handlers of arrangement_start / _undo / _redo / _set_loop / _set_scene_gain). Document writes, except the
  // read-only-safe ones below.
  'arrangement:applyOps',
  'arrangement:undo',
  'arrangement:redo',
  'arrangement:undoRemote',
  'arrangement:enterMode',
  'arrangement:renderStale',
  'arrangement:setSceneGain',
  'arrangement:assignTakes',
  'arrangement:normalizeKickLevels', // "Match scene levels" (core-scene-match.ts)
  // S-729: the scene card's level fader (the handler forks to core-scene-level-ipc.ts: coalesced scene_set_level, one
  // mix.setLevel per send). A document write, NOT read-only safe. It was refused here, so the card sent nothing.
  'scene:setLevel',
  ...CORE_ARRANGEMENT_SESSION_IPC_CHANNELS,
  // S-527: the trash remover (core-only; a read-only document is the gate's refusal, the rest are the handler's words).
  'coreProject:emptyTrash',
  // S-533: restart the engine core's plugin host (core-only: it calls the core's plugin.restartHost, never the legacy engine).
  'coreProject:restartPluginHost',
  // S-522: the arrangement transport (the handlers fork to core-arrangement-ipc.ts), the test tone and the output
  // pair (their handlers send only the RPC the core serves in C++'s shape).
  ...CORE_TRANSPORT_IPC_CHANNELS,
]);

/** The lifecycle channels that still run on a READ-ONLY core document (they leave it, save a copy, or say why not). */
const READ_ONLY_SAFE_IPC_CHANNELS: ReadonlySet<string> = new Set([
  'binding:launchProject',
  'binding:newProject',
  'binding:removeProject',
  'project:open',
  'project:saveAs',
  'project:exportFile', // writes a file beside the project, never the project
  // S-572: Save runs on a read-only document too: its core handler writes nothing there and answers WHY in words
  // (the gate's refusal reached the renderer as the bare code "read_only_project").
  'project:save',
  ...CORE_TRANSPORT_IPC_CHANNELS,
  // Trial 1 r3: the decks' clock and session (they never write the document): a read-only project still plays.
  ...CORE_DECK_IPC_CHANNELS,
  // S-658: the channels that write no document (settings, plugins, pack cancel, a scene's export file), and the
  // scene selection (loop-a's active scene is session state, as deck:setActiveScene's)
  'project-binding:switch-active-scene',
  ...CORE_NO_DOCUMENT_IPC_CHANNELS,
  ...CORE_ARRANGEMENT_SESSION_IPC_CHANNELS,
  // J17: the session and machine channels that fork to their tool's core body
  ...CORE_SESSION_TOOL_IPC_CHANNELS,
]);

/** `legacy`, or the open core project's `core:<path>` id: what a waiting write re-checks (red team B1). */
export function projectKindKey(): string {
  return getCurrentCoreProject()?.id ?? 'legacy';
}

/**
 * S-577 AMEND (D-452, D-488: the v1 music database and its sample library stay as they are until the migration): the
 * renderer's sample-library writes (the library import and sync, the pack downloads). On a core project they are refused, as every
 * unlisted gated channel is, but in the words the agent tools and panels use (reads of the library stay allowed).
 */
export const CORE_LIBRARY_WRITE_CHANNELS: ReadonlySet<string> = new Set([
  'sample-library:import-directory',
  'sample-library:sync',
  // #608: pack:start-download left this list: the folder packs write no library (the service refuses a library pack)
  'sample-pack:start-download',
]);

/**
 * S-871 P12 (D-714): the input channels refused in the preview whether or not a project is open. The engine is the
 * core, which records nothing yet; with no project open these handlers would otherwise run their legacy bodies
 * (Auto-set captures the microphone for a gain probe).
 */
export const PREVIEW_RECORDING_IPC_CHANNELS: ReadonlySet<string> = new Set([
  'audioDevice:autoSetInputGain',
  'audioRouting:probeMicLatency',
  'audioDevice:setInput',
  'audioDevice:setInputGain',
  // S-903 (review MED-1): input metering would open the microphone once a core gains an input HAL. The read twin,
  // audioDevice:getInputLevel, is not gated (a read): its handler answers the quiet inactive level with these words.
  'audioDevice:startInputMonitoring',
  'audioDevice:stopInputMonitoring',
]);

/**
 * S-903 (review MED-1): the input level while the preview refuses recording: a silent, inactive meter, with the
 * refusal's words in `error` and the code in `errorCode` (the meter's poll ignores a reply with `error`).
 */
export function previewInputLevelRefusal(): { peakDb: number; peakLinear: number; clipped: false; active: false; error: string; errorCode: string } {
  return { peakDb: -120, peakLinear: 0, clipped: false, active: false, error: recordingRefusalMessage('audioDevice:getInputLevel'), errorCode: 'unsupported_in_core_project' };
}

/** S-871 P12: a gated channel whose tool twin is refused as recording (its refusal says the preview's words). */
function isRecordingChannel(channel: string): boolean {
  return (CHANNEL_TOOL_MAP[channel]?.tools ?? []).some((tool: string): boolean => isPreviewRecordingTool(tool));
}

/**
 * S-871 P12 (D-673): Settings > Audio In / Out's routing doors refused on core projects, in words a person reads
 * (the channel's name and the engine's are left out: the panel shows the message as it is).
 */
export const CORE_AUDIO_SETTINGS_REFUSAL_WORDS: Readonly<Record<string, string>> = {
  'audioDevice:setBufferSize': BUFFER_SIZE_NOT_YET,
  'audioRouting:applyConfig':
    'Changing the output setup here is not available in this preview yet: it plays on outputs 1-2 of the current output device.',
  'audioRouting:useSystemDefault':
    'This switch is not available in this preview yet. To follow the system default, choose System default in the output device list.',
};

/** The window's own doors to an audio input (recording itself is a panel's: startTrackRecording). */
const INPUT_OPENING_IPC_CHANNELS: ReadonlySet<string> = new Set([
  'audioDevice:startInputMonitoring', 'audioDevice:autoSetInputGain', 'audioRouting:probeMicLatency',
]);

/** The refusal a gated IPC channel answers on a core project, or null when it may run. */
export function coreIpcRefusal(channel: string): CoreIpcRefusal | null {
  const noInput = INPUT_OPENING_IPC_CHANNELS.has(channel) ? captureDenied() : null;
  if (noInput !== null) return refusalOf('consent_denied', noInput);
  // #575: the store-recording lab switch serves the input choice (machine state, not a project write), so Settings →
  // Audio can give the Recorder its input; with the switch off it stays refused in the preview's words.
  if (storeRecordingLab() && STORE_RECORDING_IPC_CHANNELS.includes(channel)) return null;
  if (PREVIEW_RECORDING_IPC_CHANNELS.has(channel)) return refusalOf('unsupported_in_core_project', recordingRefusalMessage(channel));
  // S-903 AMEND 2: the sample-library writers refuse with or without a project (no project open = the welcome
  // screen, where the legacy bodies would write the retired database)
  if (CORE_LIBRARY_WRITE_CHANNELS.has(channel)) {
    const w = IMPORT_ON_HOLD.charAt(0).toUpperCase() + IMPORT_ON_HOLD.slice(1);
    return refusalOf('library_import_not_on_new_engine', `${w}.`);
  }
  const core = getCurrentCoreProject();
  if (!core) return null;
  if (!CORE_AWARE_IPC_CHANNELS.has(channel)) {
    if (isRecordingChannel(channel)) return refusalOf('unsupported_in_core_project', recordingRefusalMessage(channel));
    const audioWords = CORE_AUDIO_SETTINGS_REFUSAL_WORDS[channel];
    if (audioWords !== undefined) return refusalOf('unsupported_in_core_project', audioWords);
    return refusalOf('unsupported_in_core_project', coreIpcRefusalWords(channel));
  }
  if (core.readOnly && !READ_ONLY_SAFE_IPC_CHANNELS.has(channel)) {
    return refusalOf('read_only_project', `The project is read-only: ${core.readOnlyWhy ?? core.mode}`);
  }
  return null;
}

/** What a refused button says: what is not there, and what to do instead. */
const NOT_YET_WORDS: Readonly<Record<string, string>> = {
  'reconcile:surface': 'There is nothing to repair: the tracks of this project cannot get out of step.',
};

/** The words of a gated channel's refusal: its own, else that it is not there yet. The channel's name is for the log. */
export function coreIpcRefusalWords(channel: string): string {
  return CORE_REFUSED_IPC_CHANNELS[channel] ?? NOT_YET_WORDS[channel] ?? 'This is not available yet. Nothing was changed.';
}

/**
 * S-522: the refusal in both reply shapes the renderer reads: `{success, error, message}` and the arranger's
 * `ArrangementIpcReply` (`{ok: false, errorCode, userMessage}`), so the pane shows the words, not the code.
 * S-871 P12: `error` carries the words too (Settings > Audio In / Out and other panels show `result.error` as it is);
 * the typed code is `errorCode`, never `error`.
 * S-903 (review LOW-3): on every IPC reply `errorCode` is the ONLY code field a consumer may compare; `error` may be
 * words (a gate refusal) or, on older and forked replies, a code. Guard: src/renderer/__tests__/ipc-error-code-guard.s903.test.ts.
 */
export interface CoreIpcRefusal {
  success: false;
  ok: false;
  error: string;
  errorCode: string;
  message: string;
  userMessage: string;
}

function refusalOf(code: string, message: string): CoreIpcRefusal {
  return { success: false, ok: false, error: message, errorCode: code, message, userMessage: message };
}

/** Channels that START a transition — `runExclusiveProjectTransition` refuses them with `busy` instead. */
export const TRANSITION_STARTER_CHANNELS: ReadonlySet<string> = new Set([
  'binding:openProject',
  'binding:newProject',
  'project:open',
]);

/** Host methods the ledger EXCLUDES (no agent tool) that write project state: they wait too. */
export const PROJECT_WRITING_EXCLUDED_HOST_METHODS: ReadonlySet<string> = new Set([
  'adoptSceneTracks', // ownership of the active scene's tracks — must adopt the TARGET project's
  'applyManagedFxPreset',
  'applySurgeFxpPreset',
  'deleteSceneData',
  'loadSynthPlugin',
  'persistTrackPresetState',
  'refreshAnimations', // re-applies a panel's animations to its tracks
  'refreshPanelBusSidechain', // re-derives a panel bus's Duck from the scene's kicks
  'renderVocalLine', // renders into the panel's track
  'replaceTrackAudio',
  'setCuePoints',
  'setPluginState',
  'setProjectData',
  'setRawAudioFilePath',
  'setRawCuePoints',
  'setRawPluginState',
  'setSceneData',
  'setSynthParameters',
  'setTrimWindow',
  'writeAudioClip',
]);

/**
 * Host methods the ledger excludes that never write project state: reads, the plugin's own files / secrets /
 * credentials, LLM and HTTP calls, UI, timers. `executeAppTool` runs a registered tool — gated in
 * `ToolRegistry.execute`, not twice.
 */
export const NON_PROJECT_EXCLUDED_HOST_METHODS: ReadonlySet<string> = new Set([
  'awaitStateApplied', // S-277: reads the engine's verdict on a write that already happened
  // S-522 (SDK 3.26.0): the host capability snapshot and its listener
  'isSupported',
  'getHostCapabilities',
  'onHostCapabilitiesChanged',
  'executeAppTool',
  'getCliPaths',
  'getMutationSeq',
  'isLLMAvailable',
  'listAgentSkills',
  'listAppTools',
  'readAgentSkill',
  'showToast',
  'automateExternalApp',
  'fetchUrlText', // S-395: a GET of a user-linked page; writes nothing
  'timeStretchSample', // D-686: retired; answers a named RETIRED refusal and writes nothing (fitSampleToScene fits)
  'classifyPresetCategory',
  'credentialDeleteProfile',
  'credentialGetProfile',
  'credentialGetStatus',
  'credentialSetProfile',
  'deletePluginPreset',
  'renamePluginPreset',
  'deleteSecret',
  'downloadFile',
  'generateWithLLM',
  'generateWithLLMTools',
  'getAllSceneData',
  'getBundledResourcePath',
  'getDataDirectory',
  'getGenerationContext',
  'getPluginPresets',
  'getPluginState',
  'getProjectData',
  'getRawAudioFilePath',
  'getRawPluginState',
  'getRecordingTargetInfo',
  'getSamplePackInstalledVersion',
  'getSamplePackRoot',
  'getSceneData',
  'getSecret',
  'getValidRoles',
  'httpRequest',
  'importFile',
  'isSamplePackCurrent',
  'listPluginFiles',
  'logMetric',
  'markRecordingChunkBoundary',
  'oauth2Authorize',
  'oauth2CompleteWithCode',
  'oauth2Disconnect',
  'oauth2GetAccessToken',
  'openExternalPath',
  'postProcessMidi',
  'prewarmPresetDescriptions',
  'processAudio',
  'savePluginPreset',
  'settings',
  'startSamplePackDownload',
  'startTimer',
  'storeSecret',
  'writePluginFile',
  // previews, dialogs, installers, status / progress, editor windows, event subscriptions
  'noteEdit', // writes nothing itself: the call it is about passes the gate
  'oneCreationAtATime', // a fact about the page
  'alsoImports', // and one about its import window
  'tellsMutedPart', // a fact about the page
  'inThisScene', // writes nothing itself: the writes through its result pass the gate
  'asOneUndoStep', // writes nothing itself: the writes through its result pass the gate as they are
  'auditionNote',
  // clearRecordingInputClipIndicator is covered by the recording_clear_input_clip_indicator tool (no longer excluded)
  'confirmAction',
  'getAudioFileBytes',
  // getAvailableFx is covered by the list_effects tool (no longer excluded)
  'getPanelBusLevels',
  'getPresetByName',
  'getRandomPreset',
  'getSurgeXtStatus',
  'getTrackLevels',
  'installSurgeXt',
  'installVocalModel',
  'listSystemVoices',
  'listVocalModels',
  'onAfterAgentMutation',
  'onAllDecksStopped',
  'onComposeProgress',
  'onDeckBoundary',
  'onDeckStateChanged',
  'onEngineReady',
  'onSongLyricsChanged', // S-406: a listener; the writers are ledger-mapped (lyrics_set_*), so the gate covers them
  'onInputDeviceChange',
  'onMetronomeChange',
  'onPanelBusLevels',
  'onRecordingChunkFinalized',
  'onRecordingEnded',
  'onRevealRequest',
  'onSamplePackProgress',
  'onSceneChange',
  'onSurgeXtStatus',
  'onTrackStateChange',
  'onTransportEvent',
  'openSampleImportWizard',
  'reportProgress',
  'rescanAvailableFx',
  'setProgress',
  'setStatusMessage',
  'showOpenDialog',
  'showPanelBusFxEditor',
  'showSaveDialog',
  'uninstallVocalModel',
]);

/**
 * Channels that change something, but nothing of a project: the log, the fault report, the engine process and its first
 * plug-in scan. The gate never holds them: their buttons have to work with any project open, and while one opens (the
 * scan runs just then, and an engine that hangs is restarted just then). Their agent tools do the same.
 */
export const NO_PROJECT_IPC_CHANNELS: ReadonlySet<string> = new Set([
  'logging:enable',
  'logging:disable',
  'logging:clear',
  'diagnostics:save-bundle',
  'pluginScan:cancel',
  'setup:restart-audio-engine',
]);

/** Whether a renderer IPC channel's handler waits out an in-flight transition. */
export function shouldGateIpcChannel(channel: string): boolean {
  if (TRANSITION_STARTER_CHANNELS.has(channel) || NO_PROJECT_IPC_CHANNELS.has(channel)) return false;
  const mapped = CHANNEL_TOOL_MAP[channel];
  if (mapped) return mapped.kind === 'mutating';
  // The per-item repairs the user approves in the app (S-037) write project state too.
  return EXCLUDED_CHANNELS[channel]?.reason === 'user-approval';
}

/** Whether a panel plugin's host method waits out an in-flight transition. */
export function shouldGateHostMethod(method: string): boolean {
  const mapped = HOST_METHOD_TOOL_MAP[method];
  if (mapped) return mapped.kind === 'mutating';
  return PROJECT_WRITING_EXCLUDED_HOST_METHODS.has(method);
}

/** The still-loading refusal, thrown to a plugin (the SDK surfaces host errors as PluginError). */
export class ProjectStillLoadingError extends Error {
  readonly code = 'PROJECT_STILL_LOADING';
}

/** A write that waited out a switch but names a scene of the project that was closed. */
export class StaleProjectWriteError extends Error {
  readonly code = 'PROJECT_CHANGED_WHILE_WAITING';
}

/**
 * Wait out an in-flight transition before a gated host method; throws when it outlives the bound. Returns whether
 * it WAITED — the caller then checks the scene the call names (`assertSceneInCurrentProject`).
 */
export async function gateHostMethod(pluginId: string, method: string): Promise<boolean> {
  // S-497 (L5 S5): on a core project a method the host-method ledger classifies `unsupported` is refused before its
  // body runs (reads too: their bodies read the music DB); `route` methods run their core handlers, `as-is` ones
  // their bodies (plugin-host-core-classification.ts). Read-only documents are refused by the core write path.
  // S-903 (review LOW-2): the recording family is refused with or without a project open, as its tools and IPC are
  // (the engine is the core, which records nothing in the preview).
  const hostClass = classifyHostMethodForCore(method);
  // S-903 AMEND 2: so is the sample library (its two host methods), whose legacy bodies write the v1 library.
  if (
    hostClass.core === 'unsupported' &&
    (hostClass.family === 'recording' || PREVIEW_SAMPLE_LIBRARY_HOST_METHODS.has(method) || getCurrentCoreProject() !== null)
  ) {
    throw coreHostUnsupportedError(pluginId, method);
  }
  // r2 (red team N5): while a core project is being opened (none adopted yet) a read that is not `as-is` would run
  // its legacy body against the engine that is opening; it is refused, as S-483's resolveBoundProject guard does.
  // Writes wait out the transition below (S-242) and are re-checked for a change of kind.
  if (
    getCurrentCoreProject() === null &&
    isCoreProjectOpening() &&
    !shouldGateHostMethod(method) &&
    classifyHostMethodForCore(method).core !== 'as-is'
  ) {
    throw new PluginError('NO_PROJECT', `${method}: the project is still opening`, { reason: 'PROJECT_STILL_LOADING', retryable: true });
  }
  if (!shouldGateHostMethod(method) || !isProjectTransitionInProgress()) return false;
  const before = projectKindKey();
  const refusal = await gateProjectWrite(`pluginHost ${pluginId}.${method}`);
  if (refusal) throw new ProjectStillLoadingError(refusal.error);
  // Red team B1: the switch it waited out may have opened a core project (or left one): the method was chosen for the
  // project it started on, so it never runs on the other kind.
  if (projectKindKey() !== before) {
    throw new StaleProjectWriteError(`The project changed while ${pluginId}.${method} waited; nothing was written`);
  }
  return true;
}

/**
 * After a wait: the renderer named its scene BEFORE the switch. A scene of the project that was closed must not
 * receive the write under the newly open project (a track row with project A and B's scene), nor the closed project
 * itself — refuse it; nothing is written.
 */
export async function assertSceneInCurrentProject(sceneId: string, what: string): Promise<void> {
  // S-497: on a core project the scenes are the document's (the music DB holds none of them).
  let scenes: Array<{ id: string }>;
  if (getCurrentCoreProject() !== null) {
    const { activeCoreDocument } = await import('./core-document-runtime');
    const { coreScenes } = await import('./core-document');
    const doc = activeCoreDocument()?.doc;
    scenes = doc ? coreScenes(doc.project).map(({ scene }: { scene: { id: string } }) => ({ id: scene.id })) : [];
  } else {
    // S-591C: no legacy project is ever bound (the legacy binding store is retired, D-672): getProjectScenes() answered []
    // without a read, so a scene named after a wait is refused when no core project is open.
    scenes = [];
  }
  if (scenes.some((scene: { id: string }) => scene.id === sceneId)) return;
  console.warn(
    `[ProjectTransitionGuard] ${what} REFUSED — it waited out a project switch and names scene ${sceneId}, which is not in the project now open`
  );
  throw new StaleProjectWriteError(
    `The project changed while this ${what} waited — it named a scene of the project that was closed, so nothing was written`
  );
}

/**
 * #614: the gated host methods that write nothing on a core project. `adoptSceneTracks` waits out a transition (so it
 * reads the TARGET project's ownership), but on a core project its handler only reads the document
 * (core-host-methods.ts: `ownedInScene`). A panel reloads on the open's synthetic `projectLoaded` with the scene it
 * still holds, the outgoing project's; when the open outlived that reload (Linux), the adopt waited, its scene was
 * refused here, and every generator panel logged "Failed to load tracks" while its load for the new project's scene
 * (sent a moment later) filled it. Without the wait (macOS, fast opens) the same call answers the stale scene's
 * nothing quietly. The read now answers the same either way; writes keep the check.
 */
const CORE_READ_ONLY_GATED_HOST_METHODS: ReadonlySet<string> = new Set(['adoptSceneTracks', 'setMetronome']);

/** After a gated host method waited out a transition: refuse a scene of the closed project, unless the call writes nothing. */
export async function assertHostSceneAfterWait(method: string, sceneId: string, what: string): Promise<void> {
  if (getCurrentCoreProject() !== null && CORE_READ_ONLY_GATED_HOST_METHODS.has(method)) return;
  await assertSceneInCurrentProject(sceneId, what);
}

type IpcInvokeListener = (event: IpcMainInvokeEvent, ...args: any[]) => unknown;

/** `ipcMain`'s registration surface (an interface so the test passes a fake). */
export interface IpcHandleRegistrar {
  handle(channel: string, listener: IpcInvokeListener): void;
}

/** `listener`, preceded by the write gate: a refusal is returned as the handler's result. */
export function gateIpcListener(channel: string, listener: IpcInvokeListener): IpcInvokeListener {
  return (event: IpcMainInvokeEvent, ...args: unknown[]): unknown => {
    // S-487: on a core project only the core-aware channels run (a sync check; with no core project open it is null).
    const coreRefusal = coreIpcRefusal(channel);
    if (coreRefusal) {
      logCoreIpcRefusal(channel, coreRefusal);
      return Promise.resolve(coreRefusal);
    }
    // Idle (the normal case): the handler runs exactly as registered — no extra tick.
    if (!isProjectTransitionInProgress()) return listener(event, ...args);
    const before = projectKindKey();
    // Reopening the same path may recycle both project and scene identifiers.
    const sceneBinding = channel === 'scene:setBars' || channel === 'scene:setTimeSignature'
      ? coreOperationBindingKey() : undefined;
    return gateProjectWrite(`IPC ${channel}`).then((refusal: unknown) => {
      if (refusal) return refusal;
      // Red team B1: re-decided after the wait; a switch of kind (or of core project) refuses the call.
      if (projectKindKey() !== before || (sceneBinding !== undefined && sceneBinding !== coreOperationBindingKey())) {
        return projectChangedRefusal(channel);
      }
      const late = coreIpcRefusal(channel);
      if (late) {
        logCoreIpcRefusal(channel, late);
        return late;
      }
      return listener(event, ...args);
    });
  };
}

/** Trial 1 r4: how often one channel's refusal is logged (a polling renderer would flood the log). */
export const CORE_IPC_REFUSAL_LOG_INTERVAL_MS = 10_000;
const lastRefusalLog = new Map<string, number>();

/**
 * Trial 1 r4 (Steve: "I wasn't even able to generate a contract"): a refused channel used to answer the renderer
 * and say nothing in output.log, so a refused save looked like nothing happened. Logged once per channel per 10 s.
 */
export function logCoreIpcRefusal(channel: string, refusal: CoreIpcRefusal, now: number = Date.now()): boolean {
  const last = lastRefusalLog.get(channel);
  if (last !== undefined && now - last < CORE_IPC_REFUSAL_LOG_INTERVAL_MS) return false;
  if (lastRefusalLog.size > 500) lastRefusalLog.clear();
  lastRefusalLog.set(channel, now);
  // S-903 (review NIT): the preview's recording channels are refused with no project open too
  const where = PREVIEW_RECORDING_IPC_CHANNELS.has(channel) ? 'in this preview' : 'on a core project';
  console.warn(`[ProjectWriteGate] ${channel} refused ${where}: ${refusal.errorCode}: ${refusal.message}`);
  return true;
}

/** The refusal of a call that waited out a switch to another kind of project (or another core project). */
export function projectChangedRefusal(what: string): { success: false; error: string; message: string } {
  return {
    success: false,
    error: 'PROJECT_CHANGED_WHILE_WAITING',
    message: `The project changed while ${what} waited for it to open; nothing was written`,
  };
}

/**
 * Trial 1 r4 (mgmt review, D-452 belt-and-braces): the ungated "plugin-internal" WRITERS (the coverage ledger's
 * EXCLUDED_CHANNELS) whose bodies write the music DB and that have no core fork. While a core project is open none of
 * them runs: each answers a no-op with a log line, so a renderer's bookkeeping during a core session can never put a
 * row (a track, a deck mark) into the music DB.
 */
export const CORE_GUARDED_WRITER_CHANNELS: ReadonlySet<string> = new Set([
  'project-binding:create-track-with-preset',
  'project-binding:save-target-scene',
  'deck-assignment:mark-loaded',
  'synth-track:sync-bulk-tracks',
  'sample-track:load-to-engine',
]);

/** The plugin-internal writers that fork to the core themselves (they never reach the music DB on a core project). */
export const CORE_FORKED_PLUGIN_INTERNAL_CHANNELS: ReadonlySet<string> = new Set([
  'project-binding:save-scene-contract-prompt',
  'project-binding:save-scene-extraction-audit',
  'project-binding:update-scene-generation-status',
  'synth-track:load-to-engine',
  'audio-track:load-to-engine',
]);

/** What a guarded writer answers on a core project (a no-op, never an error toast). */
export function coreGuardedWriterAnswer(channel: string): { success: true; skipped: true; coreProject: true; message: string } {
  const message = `${channel} is not used on projects made with the new engine; nothing was written`;
  const now = Date.now();
  const last = lastRefusalLog.get(channel);
  if (last === undefined || now - last >= CORE_IPC_REFUSAL_LOG_INTERVAL_MS) {
    lastRefusalLog.set(channel, now);
    console.log(`[ProjectWriteGate] ${message}`);
  }
  return { success: true, skipped: true, coreProject: true, message };
}

const installedOn = new WeakSet<object>();

/**
 * Wrap every later `handle()` registration of a gated channel. Call once, before any handler registers (main
 * `index.ts`, right after its imports). Idempotent per registrar.
 */
export function installIpcProjectWriteGate(registrar: IpcHandleRegistrar): void {
  if (installedOn.has(registrar)) return;
  installedOn.add(registrar);
  const register = registrar.handle.bind(registrar);
  registrar.handle = (channel: string, listener: IpcInvokeListener): void => {
    if (CORE_GUARDED_WRITER_CHANNELS.has(channel)) {
      register(channel, (event: IpcMainInvokeEvent, ...args: unknown[]): unknown =>
        getCurrentCoreProject() !== null ? Promise.resolve(coreGuardedWriterAnswer(channel)) : listener(event, ...args)
      );
      return;
    }
    register(channel, shouldGateIpcChannel(channel) ? gateIpcListener(channel, listener) : listener);
  };
}
