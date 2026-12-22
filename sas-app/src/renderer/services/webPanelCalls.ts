/**
 * What Web Studio answers when a panel calls something it has not built. Every such call is either refused by name or is
 * a read listed below that may truthfully answer "nothing", with the reason. There is no third answer, so a control can
 * never look as if it worked. When a call is built, take it out of this file.
 */
import { PLUGIN_ERROR_IPC_KEY, type PluginErrorIpcEnvelope } from '../../shared/plugin-error-ipc';
import { UNSUPPORTED_ON_WEB, unsupportedOnWebResult, type UnsupportedOnWeb } from './unsupportedOnWeb';

/** The words a musician sees, and the calls behind them. */
const NOT_BUILT: Record<string, string> = {
  'Bus effects':
    'loadPanelBusFx removePanelBusFx movePanelBusFx setPanelBusFxEnabled showPanelBusFxEditor',
  'Bus ducking': 'getPanelBusSidechain setPanelBusSidechain',
  'Bus motion': 'getPanelBusMotion setPanelBusMotion',
  'Track effects':
    'loadTrackExternalFx removeTrackExternalFx moveTrackExternalFx setTrackExternalFxEnabled showTrackExternalFxEditor copyTrackFxFrom applyManagedFxPreset rescanAvailableFx',
  'Volume automation': 'setTrackVolumeAutomation',
  'Sample preview': 'previewSample',
  'Sample tracks':
    'createSampleTrack deleteSampleTrack importSamples getSampleById fitSampleToScene timeStretchSample replaceTrackAudio',
  'Importing a track or file': 'listImportableTracks importTrack importFile showOpenDialog',
  'Audio clips':
    'writeAudioClip setTrimWindow commitTrimWindow setCuePoints setRawCuePoints setRawAudioFilePath setAudioOffsetSamples getAudioFileInfo getAudioFileBytes readTrackOnsets getCuePoints getRawCuePoints getRawAudioFilePath getAudioOffsetSamples getTrimWindow listSceneAudioTracks',
  'Exporting tracks': 'exportTrackAudio exportTracksAsMidiBundle showSaveDialog',
  'Track order': 'reorderTracks',
  'Track alternatives': 'groupTrackAlternatives setAltGroupPinned',
  'Sounds and presets':
    'setPluginState setRawPluginState loadSynthPlugin removePlugin setSynthParameters savePluginPreset deletePluginPreset getPresetByName getRandomPreset prewarmPresetDescriptions getPluginState getRawPluginState isPluginAvailable',
  'Song lyrics and description': 'setSongDescription setSectionLyrics getSongLyrics getArrangementOutline',
  'Composing a scene': 'composeScene',
  'Scene details': 'getSceneKey getSceneName getSceneList getTransportState',
  'Saving panel data': 'setProjectData getProjectData',
  Animation: 'setAnimation removeAnimation refreshAnimations getAnimateState',
  'App tools': 'executeAppTool listAppTools',
  Recording:
    'startTrackRecording stopTrackRecording getRecordingInputLevel clearRecordingInputClipIndicator getRecordingLatencyOffsetSamples getRecordingTargetInfo markRecordingChunkBoundary getAudioInputDevices getCurrentInputDevice',
  'Controlling other apps': 'automateExternalApp',
  'Saved passwords':
    'credentialDeleteProfile credentialGetProfile credentialGetStatus credentialSetProfile storeSecret getSecret deleteSecret',
  'Surge XT': 'installSurgeXt getSurgeXtStatus applySurgeFxpPreset',
  'Plug-in windows': 'showInstrumentEditor hideInstrumentEditor',
  'Files on this computer':
    'getBundledResourcePath openExternalPath writePluginFile listPluginFiles readTextFile downloadFile',
  'Requests to other sites': 'httpRequest fetchUrlText',
  'Singing voices': 'installVocalModel uninstallVocalModel renderVocalLine listVocalModels listSystemVoices',
  'Audio textures': 'generateAudioTexture',
  'Stem splitting': 'splitStems isStemSplitterAvailable',
  'Audio processing': 'processAudio',
  'Signing in to other services': 'oauth2Authorize oauth2CompleteWithCode oauth2GetAccessToken oauth2Disconnect',
  'Drum sounds from your own files': 'setTrackDrumKit',
  'This confirmation': 'confirmAction',
};

/** Reads, and undoing calls, whose truthful answer on Web is "nothing". */
export const WEB_CALLS_THAT_MAY_BE_EMPTY: Readonly<Record<string, { answer: () => unknown; because: string }>> = {
  getSamples: { answer: () => [], because: 'Web has no sample library, so it holds no samples.' },
  getPluginSampleTracks: { answer: () => [], because: 'Web cannot create a sample track, so a scene has none.' },
  getAltGroupPinStates: { answer: () => ({}), because: 'Web cannot group alternatives, so nothing is pinned.' },
  removeTrackAlternative: { answer: () => null, because: 'Web cannot group alternatives, so the track is in no group.' },
  stopPreview: { answer: () => null, because: 'Web cannot preview a sample, so none is playing.' },
  getAvailableFx: { answer: () => [], because: 'No installed effect can run in a browser.' },
  getTrackExternalFx: { answer: () => [], because: 'No installed effect can run in a browser, so a track has none.' },
  getTrackPlugins: { answer: () => [], because: 'No installed plug-in can run in a browser, so a track has none.' },
  getTrackInstrument: { answer: () => null, because: 'Nothing means the built-in instrument, the only one on Web.' },
  getTrackSound: { answer: () => null, because: 'Web stores no copy of a sound, and nothing means none is stored.' },
};

/** Refused without a message: the panel says so itself, or it asks on its own while doing something else. */
const PANEL_SPEAKS = new Set([
  'exportTracksAsMidiBundle',
  'groupTrackAlternatives',
  'showInstrumentEditor',
  'showOpenDialog',
  'copyTrackFxFrom',
  'prewarmPresetDescriptions',
  'readTextFile',
]);
const READS = /^(get|list|is|read)[A-Z]/;

const FEATURE_OF = new Map(
  Object.entries(NOT_BUILT).flatMap(([feature, calls]) => calls.split(' ').map((call): [string, string] => [call, feature])),
);

/** Calls that change one track. The store answers nothing when the track does not exist; the panel must hear that. */
const CHANGES_A_TRACK = new Set([
  'setTrackVolume',
  'setTrackPan',
  'setTrackMute',
  'setTrackSolo',
  'setTrackName',
  'setTrackRole',
  'duplicateTrack',
]);

/** The error for a change to a track that is not there, or null when `answer` is an ordinary one. */
export function missingTrackError(method: string, trackId: unknown, answer: unknown): PluginErrorIpcEnvelope | null {
  if (!CHANGES_A_TRACK.has(method) || (answer !== null && answer !== undefined)) return null;
  return { [PLUGIN_ERROR_IPC_KEY]: { code: 'TRACK_NOT_FOUND', message: `Track not found: ${String(trackId)}`, details: { method } } };
}

/** Every call Web refuses. */
export const WEB_REFUSED_CALLS: readonly string[] = [...FEATURE_OF.keys()].sort();

/** The host's list of what it does not support: the refused calls, less the one that works for the built-in kits. */
export const WEB_UNSUPPORTED_CALLS: readonly string[] = WEB_REFUSED_CALLS.filter((call) => call !== 'setTrackDrumKit');

/** The answer to a panel call Web has not built: a truthful "nothing", or a refusal the host throws to the panel. */
export function answerUnbuiltPanelCall(method: string): unknown {
  const empty = Object.hasOwn(WEB_CALLS_THAT_MAY_BE_EMPTY, method) ? WEB_CALLS_THAT_MAY_BE_EMPTY[method] : undefined;
  if (empty) return empty.answer();
  // One answer for both kinds of caller: the panels' host throws it, and the page's own code can read it as a result.
  const plain = unsupportedOnWebResult(FEATURE_OF.get(method) ?? `"${method}"`);
  const refusal: PluginErrorIpcEnvelope & UnsupportedOnWeb = {
    ...plain,
    [PLUGIN_ERROR_IPC_KEY]: {
      code: UNSUPPORTED_ON_WEB,
      message: plain.error,
      details: { method, tellMusician: !READS.test(method) && !PANEL_SPEAKS.has(method) },
    },
  };
  return refusal;
}
