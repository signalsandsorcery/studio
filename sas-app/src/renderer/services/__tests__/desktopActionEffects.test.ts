/**
 * Every action the page or a panel can ask of Desktop names the Desktop test that sees what it changes: the sound, the
 * saved project, a file, or the page. The call's own answer does not count, and for a sound neither does the stored
 * number. A press of the page's own button counts for the action that button calls. What an agent's tool does is not
 * listed: it does not go through these calls. (webActionEffects.test.ts is the same list for Web.)
 *
 * These tests start the real app, so they run only on a disposable native runner (tests/e2e-electron/isolated-profile.ts).
 */
import fs from 'node:fs';
import path from 'node:path';
import { declaredMethods, isAction } from './appInterface';

const exposed: Record<string, unknown> = {};
jest.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (name: string, api: unknown) => { exposed[name] = api; } },
  ipcRenderer: { on: () => undefined, send: () => undefined, invoke: () => Promise.resolve(), removeListener: () => undefined },
  webUtils: {},
}));

const TESTS = path.resolve(__dirname, '../../../../tests');

/** A spec in tests/e2e-electron, words of the title of its test, and the actions whose effect that test sees. */
const SEEN: readonly (readonly [spec: string, title: string, actions: readonly string[]])[] = [
  ['arranger-edits', 'sections moved, resized, split, duplicated, deleted and looped by hand sound where they are, also after reopening', [
    'arrangement.seek', 'arrangement.setLoopRange',
  ]],
  ['authoring-flow', 'arrange two scenes and undo and redo a compound edit', [
    'arrangement.applyOps', 'arrangement.enterMode', 'arrangement.redo', 'arrangement.undo',
  ]],
  ['authoring-flow', 'rename a project via Save As and verify the new binding after reload', [
    'binding.saveProjectAs',
  ]],
  ['authoring-flow', 'export the project as one file from the menu; it stays open where it was', [
    'binding.exportProjectFile',
  ]],
  ['cli-ui-parity/orchestration', 'one description is one Undo: it restores key, chords, genre, prompt, length, meter and tempo', [
    'projectBinding.saveSceneContractPrompt', 'projectBinding.saveSceneGenre', 'projectBinding.saveTempo',
    'scene.setTimeSignature',
  ]],
  ['cli-ui-parity/sample-track', 'a loop from disk is fitted, heard, saved, and undone', [
    'deck.play', 'deck.stop', 'pluginHost:createSampleTrack', 'pluginHost:deleteSampleTrack',
    'pluginHost:fitSampleToScene', 'pluginHost:importSamples', 'pluginHost:setTrackMute',
    'pluginHost:showOpenDialog',
  ]],
  ['cli-ui-parity/track-order', 'a row dragged to the top stays there after a reload', [
    'pluginHost:reorderTracks',
  ]],
  ['cli-ui-parity/transport-tools', 'runs lists the scene and leaves what is heard', [
    'projectBinding.createScene',
  ]],
  ['cli-ui-parity/unsaved-prompt', 'the words a musician types win over a panel load and are saved', [
    'pluginHost:clearMidi', 'pluginHost:setSceneData',
  ]],
  ['drawn-note', 'the transport still, and not while muted', [
    'pluginHost:auditionNote',
  ]],
  ['duck-follows-kicks', 'the duck follows the kicks when their part changes, and through Undo and Redo', [
    'pluginHost:setPanelBusSidechain', 'pluginHost:setTrackInstrumentSampler', 'pluginHost:writeMidiClip',
    'undo.redo', 'undo.undo',
  ]],
  ['edit-history', 'a new scene length keeps the tracks, clears the chords and says so', [
    'projectBinding.saveSceneChordProgression', 'scene.setBars',
  ]],
  ['edit-history', 'adding a track, naming it and writing its notes are one undo step each', [
    'pluginHost:setTrackName',
  ]],
  ['edit-history', 'removing the open project takes it off the list only: it stays open, on disk, and opens again', [
    'binding.removeProject',
  ]],
  ['ableton-export', 'a scene, the whole project and the arrangement; what is muted is named and not sent', [
    'binding.exportProjectToAbleton', 'binding.exportSceneToAbleton',
  ]],
  ['edit-history', 'reopen shows the saved second scene, never another one on the way, and reads its own notes', [
    'binding.openProject', 'pluginHost:createTrack', 'projectBinding.switchActiveScene',
  ]],
  ['edit-history', 'undo restores the deleted track before undoing scene length', [
    'pluginHost:deleteTrack',
  ]],
  ['freeze-stale', 'a tempo change marks the stem stale, undo and the old tempo clear the mark', [
    'pluginHost:freezeTrack',
  ]],
  ['mixer', 'a track slider, a panel strip and the scene fader change the sound, and Undo gives it back', [
    'pluginHost:setPanelBusMute', 'pluginHost:setPanelBusSolo', 'pluginHost:setPanelBusVolume',
    'pluginHost:setTrackVolume', 'scene.setLevel',
  ]],
  ['new-project-name', 'newProject uses the name it is given, also after reload', [
    'binding.newProject',
  ]],
  ['playing', 'a track panned by hand to one side is silent on the other, and even again after Undo', [
    'pluginHost:setTrackPan',
  ]],
  ['playing', 'an Autopan added by hand swings the sound from side to side, and Undo takes it away', [
    'pluginHost:setAnimation',
  ]],
  ['playing', 'loop brackets dragged on the bar track loop only those bars, and a double-click clears them', [
    'scene.setLoopRange',
  ]],
  ['playing', 'Solo on a track silences the track beside it, and Solo off brings it back', [
    'pluginHost:setTrackSolo',
  ]],
  ['playing', 'the Arranger plays the arranged track: its playhead moves, the master hears it, and Stop is silence', [
    'arrangement.play', 'arrangement.stop',
  ]],
  ['scene-copy', 'a double click on Duplicate makes one copy with its tracks in the source order', [
    'projectBinding.duplicateScene',
  ]],
  ['stop-generating', 'by the row, by the sas command, and by deleting the track', [
    'pluginHost.stopGeneration',
  ]],
  ['two-studios', 'it works beside the first, says that it has no tool port, and an assistant reaches the first alone', [
    'setup.toolPortStatus',
  ]],
  ['user-presets', 'saved, listed after a restart and applied, it is the saved sound; deleted, it stays gone', [
    'pluginHost:deletePluginPreset', 'pluginHost:savePluginPreset',
  ]],
  ['user-presets', 'found by the search, put on another track, renamed and deleted', [
    'pluginHost:renamePluginPreset',
  ]],
  ['user-presets', 'sound by name and put it on a track of another project', [
    'pluginHost:setTrackDrumKit',
  ]],
  ['undo-limit', 'after a reopen at least the last thousand edits can be taken back, one by one, and the Undo button says where the others are', [
    'undo.olderStepsGone',
  ]],
  ['arranger-follows', 'an edit made while composing is heard from the first bar when the arrangement plays again', [
    'arrangement.leaveMode',
  ]],
  ['arranger-levels', 'Match scene levels makes two scenes equally loud; heard without it, given back', [
    'arrangement.normalizeKickLevels', 'arrangement.setSceneGainsBypassed',
  ]],
  ['cli-ui-parity/audio-clip', 'a file placed on a track is heard, moved, saved and undone', [
    'pluginHost:setAudioOffsetSamples', 'pluginHost:writeAudioClip',
  ]],
  ['cli-ui-parity/audio-clip', 'a trim is heard where it starts and ends, saved and undone', [
    'pluginHost:commitTrimWindow', 'pluginHost:setCuePoints', 'pluginHost:setRawAudioFilePath', 'pluginHost:setRawCuePoints', 'pluginHost:setTrimWindow',
  ]],
  ['cli-ui-parity/scene-export', 'scene-export: nine mixes of one scene, in numbers', [
    'deck.setGlobalBPM', 'pluginHost:setTrackVolumeAutomation',
  ]],
  ['diagnostics', 'the bundle holds each call of a verbose hour and no name or folder', [
    'diagnostics.saveBundle', 'diagnostics.setMode',
  ]],
  ['take-place', 'a short take from an input that opens late has its clicks on the beats', [
    'pluginHost:prepareTrackRecording',
  ]],
  ['recorder-clicks', 'every take of a recording lies on the song it was played to', [
    'audioDevice.setInput', 'audioDevice.setRecordingLatencyOffset',
  ]],
  ['render-warnings', 'the page says it after a track freeze, a scene freeze and a scene export', [
    'audio.exportScene', 'pluginHost:unfreezeTrack', 'projectBinding.freezeScene',
  ]],
  ['scene-tools', 'Play the marked scene, the panel', [
    'pluginHost:deckPlay',
  ]],
  ['by-hand', 'a scene named and deleted, a track copied, a transition scene made: heard, or there after a reopen', [
    'loopProject.updateSceneDisplayName', 'pluginHost:duplicateTrack',
    'projectBinding.createTransitionScene', 'projectBinding.deleteScene',
  ]],
  ['cli-ui-parity/track-import', 'a part of another scene is imported, repeated, saved and exported as MIDI', [
    'pluginHost:exportTracksAsMidiBundle', 'pluginHost:importTrack',
  ]],
  ['edit-history', 'one press of a fade, a crossfade or an Animate slider is one Undo and one Redo', [
    'pluginHost:asOneUndoStep',
  ]],
  ['stop-generating', 'a part goes to the scene it was made for, also when the musician goes to another one meanwhile', [
    'pluginHost:inThisScene',
  ]],
  ['export-dialog', 'every kind of file, then at once another export', [
    'arrangement.export',
  ]],
  ['by-hand', 'a loop of the library on this computer is listened to and stopped, and stays out of the scene',
    ['pluginHost:previewSample', 'pluginHost:stopPreview']],
  ['sound-by-hand', 'alternatives, an anchored mix, an animation taken away, a section pasted after a reload, an export stopped', [
    'arrangement.clipboardGet', 'arrangement.clipboardSet', 'arrangement.exportCancel', 'pluginHost:groupTrackAlternatives',
    'pluginHost:removeAnimation', 'pluginHost:removeTrackAlternative', 'pluginHost:setAltGroupPinned',
    'projectBinding.anchorMixApply', 'projectBinding.anchorMixPlan',
  ]],
  ['without-play', 'words, a note, levels, mute and tempo changed by hand are saved', [
    'pluginHost:setPanelBusMotion',
  ]],
  ['metronome', 'off by default, switched by the tools and by the button, kept across a reload', [
    'pluginHost:setMetronome',
  ]],
  ['save-as-progress', 'says how far it is, is ended by Cancel with nothing left, and goes to its end the next time', [
    'binding.cancelSaveAs',
  ]],
];

/** The actions no Desktop test sees. This only gets shorter: see UNSEEN_COUNT. */
const UNSEEN: Readonly<Record<string, readonly string[]>> = {
  'sound and mixing, and no test listens': [
    'arrangement.acknowledgeNewLayer',
    'arrangement.renderStale', 'arrangement.setLevelStreaming',
    'arrangement.setLoop', 'arrangement.setSceneGain',
    'audio.testTone', 'audioTrack.loadToEngine',
    'deck.addTrack', 'deck.mute', 'deck.setActiveScene', 'deck.setBPM', 'deck.setLoopBars',
    'deck.setOutputDevice', 'deck.stopAll', 'deck.unmute', 'deckAssignment.loadSceneToDeck',
    'deckAssignment.markLoaded', 'loopProject.selectPresetByCategory', 'loopProject.shuffleTracktionPreset',
    'masterMonitor.applyPersisted', 'masterMonitor.captureState', 'masterMonitor.loadFx', 'masterMonitor.moveFx',
    'masterMonitor.removeFx', 'masterMonitor.rescanAvailableFx', 'masterMonitor.setFxEnabled',
    'masterMonitor.showFxEditor', 'masterMonitor.syncChannels', 'pluginHost:applyManagedFxPreset',
    'pluginHost:applySurgeFxpPreset', 'pluginHost:awaitStateApplied',
    'pluginHost:copyTrackFxFrom', 'pluginHost:deckStop',
    'pluginHost:disengagePanelBus',
    'pluginHost:loadPanelBusFx', 'pluginHost:loadSynthPlugin', 'pluginHost:loadTrackExternalFx',
    'pluginHost:movePanelBusFx', 'pluginHost:moveTrackExternalFx', 'pluginHost:persistTrackPresetState',
    'pluginHost:refreshAnimations', 'pluginHost:refreshPanelBusSidechain',
    'pluginHost:removePanelBusFx', 'pluginHost:removePlugin',
    'pluginHost:removeTrackExternalFx', 'pluginHost:renderSampleEffect',
    'pluginHost:setPanelBusFxEnabled',
    'pluginHost:setPluginState',
    'pluginHost:setRawPluginState', 'pluginHost:setSynthParameters', 'pluginHost:setTrackExternalFxEnabled',
    'pluginHost:setTrackInstrument',
    'pluginHost:showPanelBusFxEditor', 'pluginHost:showTrackExternalFxEditor', 'pluginHost:shufflePreset',
    'pluginHost:timeStretchSample',
    'projectBinding.beginFreezeOperation',
    'projectBinding.endFreezeOperation', 'scene.acquireLevelStream',
    'scene.releaseLevelStream', 'synthTrack.invalidateEngineMap',
    'synthTrack.loadToEngine', 'synthTrack.syncBulkTracks', 'trackControl.setMute', 'trackControl.setPan',
    'trackControl.setSolo', 'trackControl.setVolume',
  ],
  'recording and the audio device': [
    'audioDevice.autoSetInputGain', 'audioDevice.clearInputClipIndicator', 'audioDevice.setBufferSize',
    'audioDevice.setInputGain',
    'audioDevice.startInputMonitoring', 'audioDevice.stopInputMonitoring', 'audioRouting.applyConfig',
    'audioRouting.probeMicLatency', 'audioRouting.useSystemDefault', 'pluginHost:clearRecordingInputClipIndicator',
    'pluginHost:markRecordingChunkBoundary', 'pluginHost:startTrackRecording', 'pluginHost:stopTrackRecording',
  ],
  'a file, an import or an export, and no test opens it': [
    'appPaths.clearAbletonExports', 'appPaths.reveal', 'arrangement.chooseExportFolder',
    'arrangement.exportContext', 'binding.emptyCoreProjectTrash',
    'binding.launchProject', 'binding.openProjectFile', 'binding.saveProject', 'bridge.install',
    'bridge.openScriptsFolder', 'bridge.uninstall', 'convertCopy.cancel', 'convertCopy.dryRun', 'convertCopy.make',
    'pluginHost:downloadFile', 'pluginHost:exportTrackAudio',
    'pluginHost:importFile',
    'pluginHost:openSampleImportWizard', 'pluginHost:processAudio', 'pluginHost:replaceTrackAudio',
    'pluginHost:showSaveDialog', 'pluginHost:splitStems', 'pluginHost:writePluginFile',
  ],
  'the saved project, and no test opens it again': [
    'arrangement.assignTakes', 'arrangement.undoRemote',
    'connection.syncProject', 'pluginHost:adoptSceneTracks',
    'pluginHost:composeScene', 'pluginHost:deleteSceneData',
    'pluginHost:postProcessMidi', 'pluginHost:setProjectData', 'pluginHost:setSectionLyrics',
    'pluginHost:setSongDescription', 'pluginHost:setTrackRole', 'pluginHost:settings.set',
    'projectBinding.saveSceneExtractionAudit',
    'projectBinding.saveTargetScene', 'projectBinding.updateSceneGenerationStatus', 'reconcile.scan',
    'reconcile.setAutoHeal', 'reconcile.surface', 'store.clear', 'store.delete', 'store.set',
  ],
  'needs an account, the network or a paid service': [
    'audioTexture.generate', 'auth.clerkCancelLogin', 'auth.clerkLogin', 'auth.clerkLogout',
    'auth.copyPendingAuthUrl', 'chatPlugin.sendClarificationResponse', 'chatPlugin.sendMessage', 'chatPlugin.stop',
    'contractPrompt.generate', 'gateway.geminiChatCompletion', 'mcp.execute', 'mcp.exportToolMappings',
    'mcp.setProvider', 'mcp.updateApiKey', 'pluginHost:classifyPresetCategory', 'pluginHost:credentialDeleteProfile',
    'pluginHost:credentialGetProfile', 'pluginHost:credentialGetStatus', 'pluginHost:credentialSetProfile',
    'pluginHost:deleteSecret', 'pluginHost:executeAppTool', 'pluginHost:fetchUrlText',
    'pluginHost:generateAudioTexture', 'pluginHost:generateWithLLM', 'pluginHost:generateWithLLMTools',
    'pluginHost:httpRequest', 'pluginHost:oauth2Authorize', 'pluginHost:oauth2CompleteWithCode',
    'pluginHost:oauth2Disconnect', 'pluginHost:oauth2GetAccessToken', 'pluginHost:prewarmPresetDescriptions',
    'pluginHost:renderVocalLine', 'pluginHost:storeSecret',
  ],
  'installs, downloads or restarts something': [
    'binding.restartCorePluginHost', 'pack.cancelDownload', 'pack.startDownload', 'pluginHost:installSurgeXt',
    'pluginHost:installVocalModel',
    'pluginHost:rescanAvailableFx', 'pluginHost:scanInstrumentLibrary', 'pluginHost:startSamplePackDownload',
    'pluginHost:uninstallVocalModel', 'pluginManager.install', 'pluginManager.installMissing',
    'pluginManager.openFolder', 'pluginManager.refresh', 'pluginManager.relaunchApp', 'pluginManager.remove',
    'pluginManager.reorder', 'pluginManager.setEnabled', 'pluginScan.cancel', 'samplePack.cancelDownload',
    'samplePack.startDownload', 'setup.cancelStemModelInstall', 'setup.installAudioTool', 'setup.installBundledDeps',
    'setup.installStemModel', 'setup.openSoundSettings', 'setup.reinstallAudioTool', 'setup.rescanSurgeXt',
    'setup.restartAudioEngine', 'setup.startAudioEngine', 'setup.stopAudioEngine', 'surge.install',
    'versionUpdate.dismissVersion',
  ],
  'a window, a page, a message or a log, and no test looks': [
    'analytics.signupBrowserAbandoned', 'analytics.signupGateShown', 'analytics.wizardCompleted',
    'analytics.wizardStarted', 'analytics.wizardStep', 'connection.reconnect', 'editMenu.native', 'engineState.refreshState',
    'logging.clear', 'logging.disable', 'logging.enable', 'logging.openFolder', 'logging.tag', 'openLogFolder',
    'pluginHost:automateExternalApp', 'pluginHost:confirmAction', 'pluginHost:hideInstrumentEditor',
    'pluginHost:openExternalPath', 'pluginHost:reportProgress', 'pluginHost:setProgress',
    'pluginHost:setStatusMessage', 'pluginHost:showInstrumentEditor', 'pluginHost:showToast', 'shell.openExternal',
    'toast.show',
    'uiCommands.postCatalogue', 'uiCommands.reply', 'window.close', 'window.maximize',
    'window.minimize',
  ],
  'does nothing on Desktop, whose page does not vanish under the musician; Web has the test': ['pluginHost:noteEdit'],
};
/** Lower it with every name that leaves UNSEEN. Raising it needs a reason that a reviewer accepts. */
const UNSEEN_COUNT = 220;

describe('every action on Desktop has a test that sees its effect, or is listed as unseen', () => {
  const seen = SEEN.flatMap(([, , actions]) => actions);
  const unseen = Object.values(UNSEEN).flat();
  const listed = [...seen, ...unseen];
  const actions = [
    ...declaredMethods(),
    ...declaredMethods('PluginHost', 'shared/types/plugin-sdk.types.ts').map((name) => `pluginHost:${name}`),
  ].filter((name) => !name.includes('(type ') && isAction(name));

  /** Declared for the page, which asks whether they are there; Desktop does not offer them. Web has their tests. */
  const WEB_ONLY = ['binding.renameProject', 'binding.exportSasplayFile', 'deck.releaseAudioFocus'];

  it('has no action that is in no list, and lists none that is gone', () => {
    expect(actions.length).toBeGreaterThan(300);
    expect(actions.filter((name) => !listed.includes(name) && !WEB_ONLY.includes(name))).toEqual([]);
    expect(listed.filter((name) => !actions.includes(name))).toEqual([]);
  });

  it('leaves out only what Desktop really does not offer', () => {
    jest.requireActual('../../../preload/index');
    const offers = (name: string): boolean => typeof name.split('.')
      .reduce<unknown>((at, key) => (at as Record<string, unknown> | undefined)?.[key], exposed.electronAPI) === 'function';
    expect(actions.filter((name) => !name.startsWith('pluginHost:') && !offers(name)).sort()).toEqual([...WEB_ONLY].sort());
  });

  it('lists nothing twice', () => expect(listed.filter((name, i) => listed.indexOf(name) !== i)).toEqual([]));

  it('never gets longer', () => expect(unseen).toHaveLength(UNSEEN_COUNT));

  it.each(SEEN.map(([spec, title]) => [spec, title]))('%s still has the test "%s"', (spec, title) => {
    const file = path.join(TESTS, 'e2e-electron', `${spec}.spec.ts`);
    const text = fs.readFileSync(file, 'utf8');
    // A spec that runs the shared flows takes its titles from them.
    const flows = [...text.matchAll(/from '(?:\.\.\/)+(flows\/[\w-]+)'/g)].map((m) => fs.readFileSync(path.join(TESTS, `${m[1]}.ts`), 'utf8'));
    const own = [text, ...flows].find((source) => source.includes(title));
    expect(own).toBeDefined();
    const start = own!.lastIndexOf('\n', own!.indexOf(title));
    expect(own!.slice(start, own!.indexOf(title))).not.toMatch(/\.(skip|fixme|only)\(/);
  });
});
