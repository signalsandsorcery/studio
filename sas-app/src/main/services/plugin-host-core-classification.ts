/**
 * S-497 (L5 slice S5, doc 12 §2.4, §2.6, §5.2 S5, §8/§8.1): every PluginHost method, classified for projects of the
 * engine core. The panel-side sibling of `tools/tool-core-classification.ts`.
 *
 *   - `route`: on a core project `pluginHost:invoke` runs the method's CORE handler (`core-host-methods.ts`) instead
 *     of the host's legacy body: reads from the S3 document store, writes as intents through the registry's core
 *     tools (actor `plugin:<id>`, D26 groups), panel data through the S6 panel-data port (`entity.putData`, never a
 *     batch member, refused during a close barrier). The legacy body never runs there, so it never reads or writes
 *     project rows in the music DB or sends a project-state RPC (the registry's IntentLog rows in `session_intents`
 *     are the tool-level trace, doc 12 §2.4). Host methods that the as-is bodies call internally
 *     (`getMusicalContext`, the meter gate) are core-aware in their implementation.
 *   - `as-is`: the legacy body runs unchanged because it touches no project truth:
 *       `host-state`    — the host's own in-memory state (the active scene id the renderer passes);
 *       `machine`       — the plugin's files, secrets, credentials, presets, settings, the sample library, LLM and
 *                         HTTP calls, installers;
 *       `ui`            — toasts, progress, dialogs;
 *       `events`        — listener registration (`on…`);
 *       `agent-surface` — `executeAppTool` & co: the registry classifies the tool itself (S4).
 *   - `unsupported`: refused before any body runs (a PluginError `NOT_IMPLEMENTED` with
 *     `details.reason = 'UNSUPPORTED_IN_CORE_PROJECT'`). `family` says what the core (or a later slice) must serve
 *     first; `deferred` names the blocking piece where one is known (`S6`: the app-only fields' homes; `S7`: the
 *     families the core serves later; `core-gap`: the core does not serve the call; `app-route`: the app's route is
 *     not built; `B4`, the core's plugin hosting, is served since S-530 and blocks nothing now), and `note` the
 *     precise reason where the family's words are not enough.
 *
 * With no core project open this ledger is never read: every method runs exactly as before (the legacy pin).
 *
 * Guard: `__tests__/plugin-host-core-classification.test.ts` fails on a host method of the coverage ledger this file
 * does not name, on a name the coverage ledger does not know, on a `route` with no core handler (or the reverse), and
 * on a project-writing method classified `as-is`. Fail-closed besides: a name missing here is `unsupported`.
 */

import { PluginError } from '../../shared/types/plugin-sdk.types';
import type { CoreUnsupportedFamily } from '../tools/tool-core-classification';
import { CORE_FAMILY_REASON } from '../tools/tool-core-classification';
import { recordingRefusalMessage, STORE_RECORDING_HOST_METHODS, storeRecordingLab } from './store-recording-lab';

export type CoreHostDeferral = 'B4' | 'S6' | 'S7' | 'core-gap' | 'app-route';

/**
 * The tool families, plus the host's own: `audio-replace` (r2, mgmt ruling on red team B1/B2): replacing a track's
 * audio must be ONE undo step and atomic, and the core cannot do that yet (the `audio.addClip` façade carries no D26
 * group and there is no import that returns the blob for one `audioClip.remove` + `audioClip.insert` batch: S-499).
 */
export type CoreHostFamily = CoreUnsupportedFamily | 'audio-replace';

export type CoreHostClass =
  | { core: 'route' }
  | { core: 'as-is'; why: 'host-state' | 'machine' | 'ui' | 'events' | 'agent-surface' }
  | { core: 'unsupported'; family: CoreHostFamily; deferred?: CoreHostDeferral; note?: string };

const HOST_FAMILY_REASON: Readonly<Record<CoreHostFamily, string>> = {
  ...CORE_FAMILY_REASON,
  'audio-replace': 'replacing a track\'s audio in one step is not served by the new engine yet',
};

/**
 * S-577 AMEND (Steve, D-488: the v1 tracks and their database stay as they are until the migration is complete): the
 * words of the sample-LIBRARY writers' refusal on a core project (the library import and sync, the pack download). A file itself is imported into the project (the host's importSamples and
 * the import_samples tool, through the core's `audio.import`: core-project-samples.ts).
 */
export const IMPORT_ON_HOLD =
  'a folder of loops joins the Loop & Sample library through Import Loops (Settings, Sample Library) or user_sample_scan with kind=loops; a single file goes straight onto a track (drag it there, or use the import button)';

const ROUTE: CoreHostClass = { core: 'route' };
const HOST_STATE: CoreHostClass = { core: 'as-is', why: 'host-state' };
const MACHINE: CoreHostClass = { core: 'as-is', why: 'machine' };
const UI: CoreHostClass = { core: 'as-is', why: 'ui' };
const EVENTS: CoreHostClass = { core: 'as-is', why: 'events' };
const AGENT: CoreHostClass = { core: 'as-is', why: 'agent-surface' };
/** `note`: the precise reason, when the family's words are not enough (it replaces the deferral's). */
const no = (family: CoreHostFamily, deferred?: CoreHostDeferral, note?: string): CoreHostClass =>
  deferred !== undefined
    ? { core: 'unsupported', family, deferred, ...(note !== undefined ? { note } : {}) }
    : { core: 'unsupported', family };

function each(names: readonly string[], cls: CoreHostClass): Array<[string, CoreHostClass]> {
  return names.map((n) => [n, cls]);
}

/** The host methods with a core handler (`core-host-methods.ts` `CORE_HOST_HANDLERS` has exactly these). */
export const CORE_ROUTED_HOST_METHODS: readonly string[] = [
  // Session clip-latch acknowledgment only; no capture or persistence.
  'clearRecordingInputClipIndicator',
  // Read-only recording routes; mutation/storage parity remains pending.
  'getAudioInputDevices',
  'getCurrentInputDevice',
  'getRecordingLatencyOffsetSamples',
  'getRecordingTargetInfo',
  // Engine metronome / click-track read & switch (machine preference, no project truth).
  'getMetronome',
  'setMetronome',

  // project / scene reads (the S3 store)
  'getProjectId',
  'getSceneList',
  'getSceneName',
  'getSceneKey',
  'getMusicalContext',
  // the plugin's tracks (ownership = the track's `app.owner` meta; reads from the store)
  'getPluginTracks',
  // S-649 (ADR 0006 D34(d)): the panel's own row order, the scene's `<pluginId>/panelTrackOrder` (undo: false)
  'reorderTracks',
  'adoptSceneTracks',
  'getTrackInfo',
  'getTrackPlugins',
  'isAnySoloActive',
  // S-600: the alt groups' pins, read by every generator panel on mount; S-639 B7: pinning a group the document holds
  // (core-alt-group-host.ts; S-733: the core's altGroups.setPinned / getState). S-740 (Q6 on #73, after S-726): a panel's
  // grouping and removal too (the drum fills): the core rotates a group and every render bakes one unit of it.
  'getAltGroupPinStates',
  'setAltGroupPinned',
  'groupTrackAlternatives',
  'removeTrackAlternative',
  // mix + rename + delete (the registry's S4 core tools; faders as D26 gestures)
  'setTrackMute',
  'setTrackSolo',
  'setTrackVolume',
  'setTrackPan',
  'setTrackName',
  'deleteTrack',
  // MIDI (midi_read_notes / midi_write_notes)
  'readMidiNotes',
  'writeMidiClip',
  'clearMidi',
  // meters (r2, red team S2): quiet reads, never a refusal (a panel polls them every 33 ms)
  'getTrackLevels',
  'getPanelBusLevels',
  // panel data (the S6 port: entity.putData; the close barrier refuses writes)
  'getSceneData',
  'setSceneData',
  'deleteSceneData',
  'getAllSceneData',
  'getProjectData',
  'setProjectData',
  // S-502 (S7): the song order (the arrangement from the core), the panel's bus (read), the song lyrics
  'getArrangementOutline',
  'getPanelBusState',
  // S-573: the bus's sidechain and motion reads, from the core's Ducker and Motion (core-plugin-hosting.ts (6))
  'getPanelBusSidechain',
  'getPanelBusMotion',
  'getSongLyrics',
  'setSectionLyrics',
  'setSongDescription',
  // S-536: the plugin editor windows (core-plugin-editors.ts: the core serves the C++ editor wire on the document's
  // chains; the windows open in its plugin host)
  'showInstrumentEditor',
  'hideInstrumentEditor',
  'showTrackExternalFxEditor',
  'showPanelBusFxEditor',
  // Plugin hosting (core-plugin-hosting.ts: the core's plugin wire, sas-engine-core B4 / S-530 / S-538): a panel's
  // track with its instrument, sampler sounds, plugin state, presets, track effects, and the generation context.
  'createTrack',
  'getTrackInstrument',
  'setTrackInstrument',
  'setTrackInstrumentSampler',
  'setTrackDrumKit',
  'getTrackSound',
  'getPluginState',
  'setPluginState',
  'getRawPluginState',
  'setRawPluginState',
  'persistTrackPresetState',
  // S-639 B3: the legacy .fxp read, applied with the core's plugin.setState (no new core method)
  'applySurgeFxpPreset',
  'awaitStateApplied',
  'loadSynthPlugin',
  'removePlugin',
  'shufflePreset',
  'getGenerationContext',
  'getTrackExternalFx',
  'loadTrackExternalFx',
  'removeTrackExternalFx',
  'setTrackExternalFxEnabled',
  'moveTrackExternalFx',
  // Another track's effects copied as ONE track.copyFxFrom; and a drawn note played with the track's own sound
  // (track.auditionNote)
  'copyTrackFxFrom',
  'auditionNote',
  // the panels' Copy button: the core's track.copyToScene, placed and renamed as v1, one undo step (core-plugin-hosting.ts)
  'duplicateTrack',
  // J2 (S-871): the generator panels' Import button and the Transition Designer's pickers, from the document
  // (core-track-import.ts: v1's family and gate; importTrack runs import_track_from_scene, the core's track.copyToScene
  // in one undo step), and composeScene (the bulk add's plan, then dsl_track_create + dsl_generate_midi per track)
  'listImportableTracks',
  'listSceneFamilyTracks',
  'readImportableTrackMidi',
  'importTrack',
  'composeScene',
  // S-639 B4: the safety limiter, a legacy-engine built-in compressor, session-only (D22) as the legacy (core-plugin-hosting.ts)
  'applyManagedFxPreset',
  // S-572 (S-557): the panel bus's effects (core-plugin-hosting.ts: the bus is engaged on the first load through the
  // core's panelBus.create / routeTrack, the effects are its chain's slots)
  'loadPanelBusFx',
  'removePanelBusFx',
  'setPanelBusFxEnabled',
  'movePanelBusFx',
  // S-573 (D-475): the bus strip on the core's panelBus.* wire (core-plugin-hosting.ts (6)): the fader, M, S, disengage
  // (panelBus.destroy: tracks back, bus and its effects out, one batch), Duck and Motion (find-or-create on the bus)
  'setPanelBusVolume',
  'setPanelBusMute',
  'setPanelBusSolo',
  'disengagePanelBus',
  'setPanelBusSidechain',
  // the Duck follows the scene's kicks (core-bus-duck-refresh.ts); called by the refresh service only
  'refreshPanelBusSidechain',
  'setPanelBusMotion',
  // S-565 G6: the role as track meta (`app.role` + `app.layerFamily`)
  'setTrackRole',
  // S-577: sample (loop) tracks, a track's audio and the preview player (core-sample-tracks.ts: one track.insert +
  // the core's audio.addClip import in one undo step; the document's tracks and `app.sample`; preview.* on the core)
  'getPluginSampleTracks',
  'getSampleTrackInfo',
  'listSceneAudioTracks',
  // S-577 AMEND (D-452): the fit runs in a scratch scope (sample-fit-scratch.ts): no library row, no file in
  // <userData>/samples; createSampleTrack hands the scratch file to the core's import and deletes it
  'fitSampleToScene',
  'createSampleTrack',
  'deleteSampleTrack',
  'writeAudioClip',
  'previewSample',
  'stopPreview',
  // S-578 (ADR 0006 amendment FZ1-FZ3): track freeze, the render then ONE track.freezeSwap / track.unfreezeSwap, the
  // freeze record as the track's `app.freeze` meta (core-track-freeze.ts; never a music-DB row)
  'getTrackFreezeState',
  'freezeTrack',
  'unfreezeTrack',
  // S-592: the Animate panel (core-animate.ts). Animate never automates an external plugin's parameters: it drives the
  // core's plugin.setMotion, plugin.setSidechain and track.setVolumeAutomation on its target tracks, and keeps its specs
  // and push record as its scene data in the document (never plugin_data in the music DB). listSceneTracks is its
  // target picker (and every panel's reference list): the active scene's MIDI tracks from the document.
  'getAnimateState',
  'setAnimation',
  'removeAnimation',
  'refreshAnimations',
  'listSceneTracks',
  // S-638 (D-499 headless parity): a track's bounce (the core's scene.renderOnly, track-bounce.ts's recipe), the panel's
  // MIDI bundle (the document's notes) and a track's volume lane (track.setVolumeAutomation, one undo step):
  // core-export-host.ts
  'exportTrackAudio',
  'exportTracksAsMidiBundle',
  'setTrackVolumeAutomation',
  // S-637 (D-499): the audio-clip edits (core-audio-clip-edit.ts): the offset is the clip's placement
  // (audioClip.setPlacement), the cue points its meta (app.cuePoints), the raw file a package blob (audio.import) named
  // by the track's data, the trim window its data, a committed trim ONE batch onto a window of the raw blob (no file
  // written), replaceTrackAudio ONE batch after the import
  'getAudioOffsetSamples',
  'setAudioOffsetSamples',
  'getCuePoints',
  'setCuePoints',
  'getRawCuePoints',
  'setRawCuePoints',
  'getTrimWindow',
  // S-871 P3a (D-488, D-499): a file imported INTO THE PROJECT through the core's audio.import (core-project-samples.ts),
  // kept by the project's index; a sample by id answers those imports (and reads the library for any other id)
  'importSamples',
  'getSampleById',
  // J9 (S-871): text2voice's vocal line, rendered by the same audio-tool service into the machine-level vocal_renders
  // folder (no music-DB project row, never the package); the panel places it with writeAudioClip (core-vocal-render.ts)
  'renderVocalLine',
  // J8 (S-871): the loops panel's audio transitions (stutter / chopped / filter / tape-stop / delay): the same audio-tool
  // render in a scratch scope (core-sample-tracks.ts, no library row), placed by createSampleTrack; and a track's onsets
  // measured over the core's bounce (core-track-onsets.ts, the S-638 recipe; never stops playback)
  'renderSampleEffect',
  'readTrackOnsets',
  // J7 (S-871): the stems panel (core-stems.ts): a texture is the gateway's Lyria generation saved machine-level and
  // placed with writeAudioClip (the core's import); a split runs the bundled splitter on the track's package audio and
  // places each stem as a muted panel track, one undo step
  'generateAudioTexture',
  'splitStems',
  'setTrimWindow',
  'commitTrimWindow',
  'getRawAudioFilePath',
  'setRawAudioFilePath',
  'replaceTrackAudio',
  // S-642 (D-499): a panel's deck Play / Stop and the transport read (core-deck-host.ts)
  'deckPlay',
  'deckStop',
  'getTransportState',
  // S-631 (D-497): a synth's parameters by name over the core's parameter wire (core-plugin-params.ts)
  'setSynthParameters',
];

const ENTRIES: Array<[string, CoreHostClass]> = [
  ...each(CORE_ROUTED_HOST_METHODS, ROUTE),
  ...each(['getActiveSceneId'], HOST_STATE),
  ...each(['listAppTools', 'executeAppTool', 'getMutationSeq', 'getCliPaths', 'isLLMAvailable', 'listAgentSkills', 'readAgentSkill'], AGENT),
  // S-522 (SDK 3.26.0): the capability snapshot is the host's own state; its listener is an event registration.
  ...each(['isSupported', 'getHostCapabilities'], HOST_STATE),
  ...each(['onHostCapabilitiesChanged'], EVENTS),
  ...each(
    [
      'settings',
      'getDataDirectory',
      'getBundledResourcePath',
      'getSecret',
      'storeSecret',
      'deleteSecret',
      'httpRequest',
      'downloadFile',
      'importFile',
      'writePluginFile',
      'listPluginFiles',
      'openExternalPath',
      'automateExternalApp',
      'fetchUrlText',
      'credentialSetProfile',
      'credentialGetProfile',
      'credentialDeleteProfile',
      'credentialGetStatus',
      'oauth2Authorize',
      'oauth2CompleteWithCode',
      'oauth2GetAccessToken',
      'oauth2Disconnect',
      'generateWithLLM',
      'generateWithLLMTools',
      'getValidRoles',
      'logMetric',
      'startTimer',
      'getPluginPresets',
      'savePluginPreset',
      'deletePluginPreset',
      'renamePluginPreset',
      'classifyPresetCategory',
      'prewarmPresetDescriptions',
      'getPresetByName',
      'getRandomPreset',
      // D-686: retired; its body only throws the named RETIRED refusal (no library or project read or write)
      'timeStretchSample',
      'postProcessMidi',
      'processAudio',
      'getSamplePackRoot',
      'getSamplePackInstalledVersion',
      'isSamplePackCurrent',
      'listSystemVoices',
      'listVocalModels',
      'installVocalModel',
      'uninstallVocalModel',
      'getSurgeXtStatus',
      'installSurgeXt',
      'getAvailableFx',
      'rescanAvailableFx',
      // the sample library and the user's files (machine tables and folders, never a project)
      'getSamples',
      'getSamplePackInfo',
      'listAudioFiles',
      'getUserSampleRoots',
      'getAudioFileInfo',
      'getAudioFileBytes',
      'isStemSplitterAvailable',
      'readTextFile',
      'scanInstrumentLibrary',
      'getAvailableInstruments',
      'getPresetCategories',
      'isPluginAvailable',
    ],
    MACHINE
  ),
  ...each(['asOneUndoStep', 'inThisScene', 'oneCreationAtATime', 'alsoImports', 'tellsMutedPart', 'noteEdit', 'showToast', 'setProgress', 'setStatusMessage', 'reportProgress', 'confirmAction', 'showOpenDialog', 'showSaveDialog'], UI),
  ...each(
    [
      'onAfterAgentMutation',
      'onRevealRequest',
      'onAllDecksStopped',
      'onComposeProgress',
      'onDeckBoundary',
      'onDeckStateChanged',
      'onEngineReady',
      'onSongLyricsChanged',
      'onInputDeviceChange',
      'onMetronomeChange',
      'onPanelBusLevels',
      'onRecordingChunkFinalized',
      'onRecordingEnded',
      'onSamplePackProgress',
      'onSceneChange',
      'onSurgeXtStatus',
      'onTrackStateChange',
      'onTransportEvent',
    ],
    EVENTS
  ),
  // Plugin hosting the app does not route yet, each with what it waits for (`note`; mgmt reads the core gaps here).
  // copyTrackFxFrom (the core's track.copyFxFrom) and auditionNote (track.auditionNote) are routed above.
  // (S-573: the bus strip's writes are routed above; S-649: reorderTracks too.) J7/J8 (S-871): the freeze-render family
  // left (readTrackOnsets, renderSampleEffect, generateAudioTexture, splitStems are routed above).
  // S-577 AMEND (D-452, D-488): the sample LIBRARY writers stay refused on core (the v1 library stays untouched until the
  // migration). A user's own drum and instrument packs are files, not rows, so the import wizard opens. importSamples imports into the project (routed above).
  // #608: the stock folder packs (drums, instruments, the patch index) install on core: files under the app's
  // sample-packs root, no database (PackDownloadService refuses a library pack in words).
  ...each(['startSamplePackDownload'], MACHINE),
  ...each(['openSampleImportWizard'], UI),
  ...each(
    [
      'prepareTrackRecording',
      'startTrackRecording',
      'stopTrackRecording',
      'markRecordingChunkBoundary',
      // S-903 (review MED-1): the input level meter reads the microphone; refused in the preview's words
      'getRecordingInputLevel',
    ],
    no('recording', 'S7')
  ),
];

/** The ledger (method → class). Built once; a duplicate name throws at load (the guard test loads it). */
export const HOST_CORE_CLASSIFICATION: ReadonlyMap<string, CoreHostClass> = ((): Map<string, CoreHostClass> => {
  const m = new Map<string, CoreHostClass>();
  for (const [name, cls] of ENTRIES) {
    if (m.has(name)) throw new Error(`[plugin-host-core-classification] ${name} is classified twice`);
    m.set(name, cls);
  }
  return m;
})();

const UNCLASSIFIED: CoreHostClass = no('later');

/** The IPC's dotted sub-methods (`settings.get`) take their root's class. */
function rootOf(method: string): string {
  const dot = method.indexOf('.');
  return dot > 0 ? method.slice(0, dot) : method;
}

/** A host method's class on core projects; fail-closed: a name the ledger does not hold is unsupported. */
export function classifyHostMethodForCore(method: string): CoreHostClass {
  const root = rootOf(method);
  // S-866 A1+A2: the lab switch routes the recorder's methods to the core's recording store (store-recording-lab.ts).
  if (storeRecordingLab() && STORE_RECORDING_HOST_METHODS.includes(root)) return ROUTE;
  return HOST_CORE_CLASSIFICATION.get(root) ?? UNCLASSIFIED;
}

const DEFERRAL_NOTE: Readonly<Record<CoreHostDeferral, string>> = {
  B4: 'it waits for plugin hosting in the new engine',
  'core-gap': 'the new engine does not serve it yet',
  'app-route': 'its route to the new engine is not built in the app yet',
  S6: 'it waits for this data to get a home in the new project format',
  S7: 'it waits for the new engine to serve this family',
};

/** Why a host method is unavailable on a core project, or null when it runs there. */
export function coreHostUnavailableReason(method: string): string | null {
  const cls = classifyHostMethodForCore(method);
  if (cls.core !== 'unsupported') return null;
  if (cls.note !== undefined) return cls.note;
  const base = HOST_FAMILY_REASON[cls.family];
  return cls.deferred !== undefined ? `${base} (${DEFERRAL_NOTE[cls.deferred]})` : base;
}

/**
 * The refusal of a host method on a core project: the SDK's PluginError `NOT_IMPLEMENTED` (S-349 carries its code and
 * details to the panel), `details.reason = 'UNSUPPORTED_IN_CORE_PROJECT'`, with the family and the deferral.
 */
export function coreHostUnsupportedError(pluginId: string, method: string, why?: string): PluginError {
  const cls = classifyHostMethodForCore(method);
  // S-871 P12 (D-714): the recording methods answer in the preview's words (the panel shows the message as it is).
  if (why === undefined && cls.core === 'unsupported' && cls.family === 'recording') {
    return new PluginError('NOT_IMPLEMENTED', recordingRefusalMessage(rootOf(method)), {
      reason: 'UNSUPPORTED_IN_CORE_PROJECT',
      pluginId,
      method,
      family: cls.family,
      previewLimitation: 'recording',
    });
  }
  const reason = why ?? coreHostUnavailableReason(method) ?? 'not available on projects made with the new engine yet';
  return new PluginError('NOT_IMPLEMENTED', `${method} is not available on projects made with the new engine yet: ${reason}`, {
    reason: 'UNSUPPORTED_IN_CORE_PROJECT',
    pluginId,
    method,
    ...(cls.core === 'unsupported' ? { family: cls.family, ...(cls.deferred !== undefined ? { deferred: cls.deferred } : {}) } : {}),
  });
}
